import { existsSync, readFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { vestingScriptAddress } from "@contracts-library/meshjs";
import {
  core,
  deserializeAddress,
  type MeshWallet,
  resolveTxHash,
  type TxInput,
  type UTxO,
} from "@meshsdk/core";

import {
  type AccountDeployment,
  buildClaim,
  buildDeposit,
  buildPay,
  configWarnings,
  createAccountTxs,
  payrollPayment,
  planAccount,
} from "./account.js";
import type { Payment } from "./accounting.js";
import { chainTime, isNotFound, type TxContext } from "./chain.js";
import { depositProblems, quorumProblems } from "./checks.js";
import { type AssetAmount, checkedHash } from "./data.js";
import { accountToJson } from "./deployment.js";
import { describeError, redactSecrets } from "./http.js";
import { createInputFromJson } from "./inputs.js";
import { addressOf } from "./json.js";
import {
  type ChainProvider,
  createProvider,
  loadDeployment,
  loadEnv,
  type ReadEnv,
  resolveNetwork,
  saveDeployment,
  walletFromFile,
  writeSigningKeyFile,
} from "./node.js";
import { readAccount } from "./status.js";
import { submitChain } from "./submit.js";

const LOVELACE_PER_ADA = 1_000_000n;
const MIN_COLLATERAL_LOVELACE = 5_000_000n;
// The validator needs the start at or after the range's lower bound, which buildPay reads
// again from the last block; a minute covers a block that lands in between.
const PAYROLL_START_DELAY_MS = 60_000;

const ADA_AMOUNT = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/;
const WHOLE = /^(0|[1-9][0-9]*)$/;
const AMOUNT = /^(ada|lovelace|[0-9a-f]{56}(?:[0-9a-f]{2}){0,32})=(.+)$/;
const DURATION = /^([0-9]+)(ms|s|m|h|d)$/;
const OUT_REF = /^([0-9a-f]{64})#(0|[1-9][0-9]*)$/;

const DURATION_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export const redacted = (text: string): string =>
  redactSecrets(text, [process.env.DEMETER_API_KEY ?? ""]);

const warn = (text: string) => console.error(redacted(text));

export function parseAmount(text: string): AssetAmount {
  const refused = () =>
    new Error(
      `"${text}" is not an amount: give ada=<ADA>, lovelace=<n> or <policy id><asset name>=<n>`,
    );
  const match = AMOUNT.exec(text);
  if (match === null) throw refused();
  const [, unit, value] = match as unknown as [string, string, string];
  if (unit === "ada") {
    const ada = ADA_AMOUNT.exec(value);
    if (ada === null) throw refused();
    const fraction = BigInt((ada[2] ?? "").padEnd(6, "0"));
    return {
      asset: { policyId: "", assetName: "" },
      amount: BigInt(ada[1]!) * LOVELACE_PER_ADA + fraction,
    };
  }
  if (!WHOLE.test(value)) throw refused();
  const asset =
    unit === "lovelace"
      ? { policyId: "", assetName: "" }
      : { policyId: unit.slice(0, 56), assetName: unit.slice(56) };
  return { asset, amount: BigInt(value) };
}

export function parseDuration(text: string): number {
  const match = DURATION.exec(text);
  const unit = match?.[2] as keyof typeof DURATION_MS | undefined;
  const ms = match === null || unit === undefined ? NaN : Number(match[1]) * DURATION_MS[unit];
  if (!Number.isSafeInteger(ms)) {
    throw new Error(
      `"${text}" is not a duration: give a whole number with ms, s, m, h or d, such as 30d`,
    );
  }
  return ms;
}

export function parseOutRef(text: string): TxInput {
  const match = OUT_REF.exec(text);
  const outputIndex = Number(match?.[2]);
  if (match === null || !Number.isSafeInteger(outputIndex)) {
    throw new Error(`"${text}" is not an output reference: give <tx hash>#<index>`);
  }
  return { txHash: match[1]!, outputIndex };
}

export function parsePayee(text: string): { address: string; assets: AssetAmount[] } {
  const [address = "", ...amounts] = text.trim().split(/\s+/);
  try {
    core.Address.fromBech32(address);
  } catch {
    throw new Error(`"${address}" is not a bech32 address`);
  }
  if (amounts.length === 0) {
    throw new Error(`"${address}" names no amount: give it as "<address> <amount>..."`);
  }
  return { address, assets: amounts.map(parseAmount) };
}

function parsePosixMs(text: string): number {
  const ms = Number(text);
  if (!WHOLE.test(text) || !Number.isSafeInteger(ms)) {
    throw new Error(`"${text}" is not a POSIX time in milliseconds`);
  }
  return ms;
}

type Session = { env: ReadEnv; provider: ChainProvider; network: TxContext["network"] };

async function session(): Promise<Session> {
  const loaded = loadEnv({ signing: false });
  if (!loaded.ok) {
    throw new Error(`Set ${loaded.missing.join(" and ")} to reach the chain (see .env.example)`);
  }
  const { env } = loaded;
  const provider = createProvider(env.provider);
  return { env, provider, network: await resolveNetwork(env, provider) };
}

function accountAt(path: string, env: ReadEnv): AccountDeployment {
  const d = loadDeployment(path);
  if (d === null) throw new Error(`No account file at ${path}`);
  if (d.networkId !== env.networkId) {
    throw new Error(
      `The account is on network ${d.networkId}, but CARDANO_NETWORK ${env.network} is on ` +
        `network ${env.networkId}`,
    );
  }
  return d;
}

const walletAt = (s: Session, path: string) => walletFromFile(path, s.env.networkId, s.provider);

async function keyOf(wallet: MeshWallet): Promise<string> {
  return deserializeAddress(await wallet.getChangeAddress()).pubKeyHash;
}

const incompletePath = (out: string) => `${out.replace(/\.json$/, "")}.incomplete.json`;

function unsaved(d: AccountDeployment, path: string): string | undefined {
  try {
    saveDeployment(d, path, { exclusive: true });
    return undefined;
  } catch (error) {
    return (
      `${path} could not be written (${describeError(error)}), so here is the account:\n` +
      accountToJson(d)
    );
  }
}

async function collateralOf(wallet: MeshWallet): Promise<UTxO> {
  const lovelace = (utxo: UTxO) =>
    BigInt(utxo.output.amount.find(({ unit }) => unit === "lovelace")?.quantity ?? "0");
  const [smallest] = (await wallet.getUtxos())
    .filter((utxo) => utxo.output.amount.length === 1 && lovelace(utxo) >= MIN_COLLATERAL_LOVELACE)
    .sort((a, b) => (lovelace(a) < lovelace(b) ? -1 : lovelace(a) > lovelace(b) ? 1 : 0));
  if (smallest === undefined) {
    throw new Error(
      `${await wallet.getChangeAddress()} has no output of ADA alone holding at least ` +
        `${MIN_COLLATERAL_LOVELACE / LOVELACE_PER_ADA} ADA to put up as collateral: send it one`,
    );
  }
  return smallest;
}

type Values = Record<string, string | string[] | boolean | undefined>;

type Spec = {
  summary: string;
  usage: string;
  options: NonNullable<ParseArgsConfig["options"]>;
  positionals?: boolean;
  run(values: Values, rest: string[]): Promise<void>;
};

function required(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== "string" || value === "") throw new Error(`--${name} is required`);
  return value;
}

const optional = (values: Record<string, unknown>, name: string): string | undefined =>
  typeof values[name] === "string" ? (values[name] as string) : undefined;

const VALID_FROM_HELP = [
  "",
  "  --valid-from <ms>  Sets the start of the validity range explicitly, in POSIX ms,",
  "                     instead of the last block's time: for a devnet whose clock runs",
  "                     ahead of the slots its node can translate. It skips the",
  "                     wall-clock check that the window has a minute left to land in.",
].join("\n");

const SPECS: Record<string, Spec> = {
  keygen: {
    summary: "Writes a new payment signing key, for a hot key.",
    usage:
      "keygen --out <file>\n\n" +
      "Writes a new cardano-cli payment signing key, readable by you alone, and prints its key\n" +
      "hash and address. Use it as the account's hot key: fund the address with a few ADA for\n" +
      "collateral. It never overwrites a file.",
    options: { out: { type: "string" } },
    async run(values) {
      loadEnv({ signing: false });
      const network = process.env.CARDANO_NETWORK ?? "preview";
      if (!["preview", "preprod", "mainnet"].includes(network)) {
        throw new Error(`CARDANO_NETWORK must be one of preview|preprod|mainnet, got ${network}`);
      }
      const out = required(values, "out");
      const { keyHash, address } = await writeSigningKeyFile(out, network === "mainnet" ? 1 : 0);
      console.log(`Key hash: ${keyHash}`);
      console.log(`Address: ${address}`);
      console.log(`Wrote ${out}, readable by you alone.`);
    },
  },

  create: {
    summary: "Creates an account from an input file.",
    usage:
      "create --input <create.json> --out <account.json> --payer <wallet> --sign <wallet>...\n" +
      "       [--vesting-ref <tx hash>#<index>]\n\n" +
      "Creates an account from an input file. The payer pays every transaction; each --sign\n" +
      "is a quorum member, as many as the threshold. A wallet file holds a seed phrase or a\n" +
      "cardano-cli payment signing key. Every transaction is signed before the first is sent,\n" +
      "and the account file is written once the last landed. If one fails after another\n" +
      "landed, <out>.incomplete.json keeps what was published; create refuses to start while\n" +
      "that file exists. --vesting-ref names the linear_vesting reference script, which is\n" +
      "otherwise looked for at script_store and published there if it is missing.",
    options: {
      input: { type: "string" },
      out: { type: "string" },
      payer: { type: "string" },
      sign: { type: "string", multiple: true },
      "vesting-ref": { type: "string" },
    },
    async run(values) {
      const out = required(values, "out");
      if (existsSync(out)) throw new Error(`${out} already exists, and create never overwrites it`);
      const incomplete = incompletePath(out);
      if (existsSync(incomplete)) {
        throw new Error(
          `${incomplete} already exists: it keeps what an earlier create published before it ` +
            "stopped. Have the quorum take that account back with close --wallet-gone (spec " +
            "§6.9) and move the file away, or give another --out",
        );
      }
      const inputPath = required(values, "input");
      const payerPath = required(values, "payer");
      const hint = optional(values, "vesting-ref");
      const vestingRef = hint === undefined ? undefined : parseOutRef(hint);
      const s = await session();
      const input = createInputFromJson(readFileSync(inputPath, "utf-8"), s.env.networkId);
      const payer = await walletAt(s, payerPath);
      const wallets = [payer];
      for (const path of (values.sign as string[] | undefined) ?? []) {
        wallets.push(await walletAt(s, path));
      }
      const short = quorumProblems(input.quorum, await Promise.all(wallets.map(keyOf)));
      if (short.length > 0) throw new Error(short.join("\n"));

      const ctx: TxContext = { provider: s.provider, network: s.network, payer };
      const d = await planAccount(ctx, input);
      for (const warning of configWarnings(input.config, input.hotKey, input.feeAddress)) {
        warn(`Warning: ${warning}`);
      }
      const txs = await createAccountTxs(ctx, d, input, { vestingRef });
      let landed = 0;
      try {
        await submitChain(ctx, txs, wallets, {
          onLanded: (txHash, k) => {
            landed = k + 1;
            console.log(`Transaction ${k + 1} of ${txs.length} landed: ${txHash}`);
          },
        });
      } catch (error) {
        if (landed === 0) throw error;
        throw new Error(
          `${describeError(error)}\n${landed} of ${txs.length} transactions landed, so the ` +
            "account is half made: the quorum takes it back with close --wallet-gone (spec " +
            `§6.9). ${unsaved(d, incomplete) ?? `${incomplete} keeps what was published.`}`,
        );
      }
      const failed = unsaved(d, out);
      if (failed !== undefined) throw new Error(`Every transaction landed, but ${failed}`);
      console.log(`Account written to ${out}`);
    },
  },

  deposit: {
    summary: "Deposits into an account from a funder.",
    usage:
      "deposit --account <account.json> --funder <wallet> <amount>...\n\n" +
      "Deposits into the account from a funder of its policy. An amount is ada=<ADA>,\n" +
      "lovelace=<n> or <policy id><asset name>=<n>; only ADA and budgeted tokens are accepted.",
    options: { account: { type: "string" }, funder: { type: "string" } },
    positionals: true,
    async run(values, rest) {
      const assets = rest.map(parseAmount);
      const s = await session();
      const d = accountAt(required(values, "account"), s.env);
      const funder = await walletAt(s, required(values, "funder"));
      const ctx: TxContext = { provider: s.provider, network: s.network, payer: funder };
      const { config } = await readAccount(ctx, d, await chainTime(s.provider));
      const problems = depositProblems(config, await keyOf(funder), assets);
      if (problems.length > 0) throw new Error(problems.join("\n"));
      const built = await buildDeposit(ctx, d, funder, assets);
      const [txHash] = await submitChain(ctx, [built.tx], [funder]);
      console.log(`Deposit landed: ${txHash}`);
    },
  },

  pay: {
    summary: "Pays payees from an account with the hot key.",
    usage:
      'pay --account <account.json> --hot <wallet> --to "<address> <amount>..."...\n' +
      "    [--collateral-from <wallet>] [--valid-from <ms>]\n\n" +
      "Pays payees of the policy from the account, signed by the hot key. Each --to is one\n" +
      "payee with the amounts it is paid. The collateral is an output of ADA alone, of at least\n" +
      "5 ADA, of the hot wallet unless --collateral-from names another.\n" +
      VALID_FROM_HELP,
    options: {
      account: { type: "string" },
      hot: { type: "string" },
      to: { type: "string", multiple: true },
      "collateral-from": { type: "string" },
      "valid-from": { type: "string" },
    },
    async run(values) {
      const to = (values.to as string[] | undefined) ?? [];
      if (to.length === 0) throw new Error("--to is required");
      const payees = to.map(parsePayee);
      const s = await session();
      const d = accountAt(required(values, "account"), s.env);
      const payments: Payment[] = payees.map(({ address, assets }) => ({
        kind: "vendor",
        address: addressOf(`--to ${address}`, address, d.networkId),
        assets,
      }));
      const { txHash } = await payFromAccount(s, d, values, payments);
      console.log(`Pay landed: ${txHash}`);
    },
  },

  payroll: {
    summary: "Pays an employee as a linear vesting.",
    usage:
      "payroll --account <account.json> --hot <wallet> --employee <key hash> --duration <time>\n" +
      "        --grace <time> <amount>... [--collateral-from <wallet>] [--valid-from <ms>]\n\n" +
      "Pays an employee of the policy as a linear vesting, which starts a minute after the\n" +
      "last block and lasts --duration; after it ends, the quorum can take back what is left\n" +
      "once --grace passes. A time is a whole number with ms, s, m, h or d, such as 30d.\n" +
      VALID_FROM_HELP,
    options: {
      account: { type: "string" },
      hot: { type: "string" },
      employee: { type: "string" },
      duration: { type: "string" },
      grace: { type: "string" },
      "collateral-from": { type: "string" },
      "valid-from": { type: "string" },
    },
    positionals: true,
    async run(values, rest) {
      const employee = checkedHash("--employee", required(values, "employee"));
      const duration = parseDuration(required(values, "duration"));
      const grace = parseDuration(required(values, "grace"));
      const assets = rest.map(parseAmount);
      const s = await session();
      const d = accountAt(required(values, "account"), s.env);
      const validFrom = optional(values, "valid-from");
      const from = validFrom === undefined ? await chainTime(s.provider) : parsePosixMs(validFrom);
      const payment = payrollPayment(
        d,
        { kind: "key", hash: employee },
        assets,
        from + PAYROLL_START_DELAY_MS,
        duration,
        grace,
      );
      const { txHash, tx } = await payFromAccount(s, d, values, [payment]);
      const vesting = vestingOutputOf(tx, d.networkId);
      console.log(`Payroll landed: ${txHash}`);
      console.log(`Vesting: ${vesting}`);
      console.log(
        `The employee claims it with: npm start -- claim --vesting ${vesting} --employee ` +
          "<wallet> --account <account.json>",
      );
    },
  },

  claim: {
    summary: "Claims what has vested of a payroll vesting.",
    usage:
      "claim --vesting <tx hash>#<index> --employee <wallet>\n" +
      "      (--account <account.json> | --vesting-ref <tx hash>#<index>)\n\n" +
      "Claims what has vested of a payroll vesting into the employee's wallet. The\n" +
      "linear_vesting reference script is the one the account file names, or the one\n" +
      "--vesting-ref names: give exactly one of them.",
    options: {
      vesting: { type: "string" },
      employee: { type: "string" },
      account: { type: "string" },
      "vesting-ref": { type: "string" },
    },
    async run(values) {
      const ref = parseOutRef(required(values, "vesting"));
      const account = optional(values, "account");
      const hint = optional(values, "vesting-ref");
      if ((account === undefined) === (hint === undefined)) {
        throw new Error(
          "Give exactly one of --account <account.json> or --vesting-ref <tx hash>#<index>, " +
            "to name the linear_vesting reference script",
        );
      }
      const employeePath = required(values, "employee");
      const hinted = hint === undefined ? undefined : parseOutRef(hint);
      const s = await session();
      const vestingRef = account === undefined ? hinted : accountAt(account, s.env).refs.vesting;
      const employee = await walletAt(s, employeePath);
      const [utxo] = await s.provider
        .fetchUTxOs(ref.txHash, ref.outputIndex)
        .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
      if (utxo === undefined) {
        throw new Error(
          `${ref.txHash}#${ref.outputIndex} is not on chain, or the provider does not show it yet`,
        );
      }
      const ctx: TxContext = { provider: s.provider, network: s.network, payer: employee };
      const built = await buildClaim(ctx, utxo, employee, undefined, { vestingRef });
      const [txHash] = await submitChain(ctx, [built.tx], [employee]);
      console.log(`Claim landed: ${txHash}`);
    },
  },
};

async function payFromAccount(
  s: Session,
  d: AccountDeployment,
  values: Record<string, unknown>,
  payments: Payment[],
): Promise<{ txHash: string; tx: string }> {
  const hot = await walletAt(s, required(values, "hot"));
  const collateralPath = optional(values, "collateral-from");
  const collateralWallet = collateralPath === undefined ? hot : await walletAt(s, collateralPath);
  const validFrom = optional(values, "valid-from");
  const ctx: TxContext = { provider: s.provider, network: s.network, payer: collateralWallet };
  const built = await buildPay(ctx, d, payments, {
    collateral: await collateralOf(collateralWallet),
    now: validFrom === undefined ? undefined : parsePosixMs(validFrom),
  });
  const [txHash] = await submitChain(ctx, [built.unsignedTx], [hot, collateralWallet]);
  return { txHash: txHash!, tx: built.unsignedTx };
}

function vestingOutputOf(tx: string, networkId: 0 | 1): string {
  const address = vestingScriptAddress(networkId);
  const index = core
    .deserializeTx(tx)
    .body()
    .outputs()
    .findIndex((o) => o.address().toBech32() === address);
  if (index < 0) throw new Error(`The payroll transaction pays nothing to ${address}`);
  return `${resolveTxHash(tx)}#${index}`;
}

export const COMMANDS: [name: string, summary: string][] = Object.entries(SPECS).map(
  ([name, { summary }]) => [name, summary],
);

export async function runCommand(name: string, args: string[]): Promise<boolean> {
  const spec = SPECS[name];
  if (spec === undefined) return false;
  const { values, positionals } = parseArgs({
    args,
    options: { ...spec.options, help: { type: "boolean", short: "h" } },
    allowPositionals: spec.positionals ?? false,
    strict: true,
  });
  if (values.help === true) {
    console.log(`Usage: npm start -- ${spec.usage}`);
    return true;
  }
  await spec.run(values, positionals);
  return true;
}
