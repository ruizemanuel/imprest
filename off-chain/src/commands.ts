import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { vestingScriptAddress, type WalletConfig } from "@contracts-library/meshjs";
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
  buildCancel,
  buildClaim,
  buildDeposit,
  buildPay,
  buildSweep,
  configWarnings,
  createAccountTxs,
  PAYROLL_START_DELAY_MS,
  payrollPayment,
  planAccount,
  prepareMigrationTxs,
  settingsUtxo,
} from "./account.js";
import type { Payment } from "./accounting.js";
import { chainTime, isNotFound, type TxContext } from "./chain.js";
import {
  configProblems,
  depositProblems,
  freezeConfig,
  isFrozen,
  quorumProblems,
} from "./checks.js";
import { MIN_COLLATERAL_LOVELACE, NoCollateralError, pickCollateral } from "./cip30.js";
import {
  type AssetAmount,
  checkedHash,
  settingsDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";
import { accountToJson } from "./deployment.js";
import {
  accountPolicies,
  applyAfterOf,
  assertUnexpired,
  describeTx,
  envelopeFromJson,
  envelopeSummary,
  envelopeToJson,
  formatTxSummary,
  signatureProgress,
  type TxEnvelope,
  txValidUntil,
} from "./describe.js";
import {
  applyAccountConfig,
  applyPolicy,
  buildClose,
  buildMigrate,
  buildSwapPolicy,
  proposeAccountConfig,
  proposePolicy,
  publishInstanceTx,
} from "./governance.js";
import { describeError, redactSecrets } from "./http.js";
import { createInputFromJson, instanceChangesFromText, policyConfigFromText } from "./inputs.js";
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
import { quorumAddress } from "./quorum.js";
import { readAccount } from "./status.js";
import {
  NothingToSignError,
  resolveInputs,
  signAsNeeded,
  submitChain,
  submitSigned,
} from "./submit.js";

const LOVELACE_PER_ADA = 1_000_000n;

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

function accountFile(path: string): AccountDeployment {
  const d = loadDeployment(path);
  if (d === null) throw new Error(`No account file at ${path}`);
  return d;
}

const accountAt = (path: string, env: ReadEnv) => onNetwork(accountFile(path), env);

function onNetwork(d: AccountDeployment, env: ReadEnv): AccountDeployment {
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
  try {
    return pickCollateral(await wallet.getUtxos());
  } catch (error) {
    if (!(error instanceof NoCollateralError)) throw error;
    throw new Error(
      `${await wallet.getChangeAddress()} has no output of ADA alone holding at least ` +
        `${MIN_COLLATERAL_LOVELACE / LOVELACE_PER_ADA} ADA to put up as collateral: send it one`,
    );
  }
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

const QUORUM_OPTIONS = {
  account: { type: "string" },
  payer: { type: "string" },
  sign: { type: "string", multiple: true },
  export: { type: "string" },
} as const;

const WINDOW_OPTION = { window: { type: "string" } } as const;

const QUORUM_HELP = [
  "",
  "  --payer <wallet>    Pays the fee and puts up the collateral.",
  "  --sign <wallet>...  Quorum members, as many as the threshold: the transaction is signed",
  "                      and sent at once.",
  "  --export <tx.json>  Writes the transaction, signed by the payer alone, for the members to",
  "                      sign in turn with tx sign and send with tx submit.",
].join("\n");

const WINDOW_HELP = [
  "",
  "  --window <time>     How long the members have to sign, such as 2h; the proposal applies",
  "                      once it has passed. 10 minutes unless given.",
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
      "and the account file is written once the last landed. If one fails after another was\n" +
      "sent, <out>.incomplete.json keeps what was published; create refuses to start while\n" +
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
      let sent = 0;
      let landed = 0;
      try {
        await submitChain(ctx, txs, wallets, {
          onSent: (_txHash, k) => {
            sent = k + 1;
          },
          onLanded: (txHash, k) => {
            landed = k + 1;
            console.log(`Transaction ${k + 1} of ${txs.length} landed: ${txHash}`);
          },
        });
      } catch (error) {
        if (sent === 0) throw error;
        throw new Error(
          `${describeError(error)}\n${sent} of ${txs.length} transactions were sent and ` +
            `${landed} of them landed, so the account may be half made: the quorum takes it back ` +
            "with close --wallet-gone (spec §6.9). " +
            (unsaved(d, incomplete) ?? `${incomplete} keeps what was published.`),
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
      const named = account === undefined ? undefined : accountFile(account);
      if (named !== undefined && named.refs.vesting === undefined) {
        throw new Error(
          `${account} names no linear_vesting reference script: give --vesting-ref ` +
            "<tx hash>#<index> instead",
        );
      }
      const s = await session();
      const vestingRef = named === undefined ? hinted : onNetwork(named, s.env).refs.vesting;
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

  freeze: {
    summary: "Proposes freezing the hot key (quorum).",
    usage:
      "freeze --account <account.json> --payer <wallet> (--sign <wallet>... | --export <tx.json>)\n" +
      "       [--window <time>]\n\n" +
      "Proposes a WalletConfig no key holds, so the hot key can pay nothing once the quorum\n" +
      "applies it with apply-account, after the proposal's window.\n" +
      QUORUM_HELP +
      WINDOW_HELP,
    options: { ...QUORUM_OPTIONS, ...WINDOW_OPTION },
    async run(values) {
      const q = await quorumRun(values);
      const proposal = await proposeAccountConfig(q.ctx, q.d, freezeConfig(), undefined, windowOf(values));
      await finish(q, [proposal.unsignedTx], { applyAfter: proposal.applyAfter, apply: "apply-account" });
    },
  },

  rotate: {
    summary: "Proposes a new hot key (quorum).",
    usage:
      "rotate --account <account.json> --payer <wallet> --hot-key <key hash>\n" +
      "       (--sign <wallet>... | --export <tx.json>) [--window <time>]\n\n" +
      "Proposes a new hot key in place of the current one; apply-account sets it after the\n" +
      "proposal's window. An account that is frozen is unfrozen with unfreeze.\n" +
      QUORUM_HELP +
      WINDOW_HELP,
    options: { ...QUORUM_OPTIONS, ...WINDOW_OPTION, "hot-key": { type: "string" } },
    async run(values) {
      await proposeHotKey(values, false);
    },
  },

  unfreeze: {
    summary: "Proposes a hot key for a frozen account (quorum).",
    usage:
      "unfreeze --account <account.json> --payer <wallet> --hot-key <key hash>\n" +
      "         (--sign <wallet>... | --export <tx.json>) [--window <time>]\n\n" +
      "Proposes a hot key for a frozen account; apply-account sets it after the window.\n" +
      QUORUM_HELP +
      WINDOW_HELP,
    options: { ...QUORUM_OPTIONS, ...WINDOW_OPTION, "hot-key": { type: "string" } },
    async run(values) {
      await proposeHotKey(values, true);
    },
  },

  "apply-account": {
    summary: "Applies the hot key change the quorum proposed (quorum).",
    usage:
      "apply-account --account <account.json> --payer <wallet> (--sign <wallet>... | --export <tx.json>)\n\n" +
      "Applies a proposed freeze, rotation or unfreeze, once the proposal's window has passed.\n" +
      QUORUM_HELP,
    options: QUORUM_OPTIONS,
    async run(values) {
      const q = await quorumRun(values);
      await finish(q, [await applyAccountConfig(q.ctx, q.d)]);
    },
  },

  "propose-policy": {
    summary: "Proposes a new policy (quorum).",
    usage:
      "propose-policy --account <account.json> --payer <wallet> --policy <policy.json>\n" +
      "               (--sign <wallet>... | --export <tx.json>) [--window <time>]\n\n" +
      "Proposes a new policy, written as the config of a create input. It names every problem\n" +
      "the validator would refuse it for, and every warning, before it builds anything;\n" +
      "apply-policy sets it after the proposal's window.\n" +
      QUORUM_HELP +
      WINDOW_HELP,
    options: { ...QUORUM_OPTIONS, ...WINDOW_OPTION, policy: { type: "string" } },
    async run(values) {
      const policyPath = required(values, "policy");
      const q = await quorumRun(values);
      const config = policyConfigFromText(readFileSync(policyPath, "utf-8"), q.d.networkId);
      const problems = configProblems(config);
      for (const problem of problems) warn(`Problem: ${problem}`);
      if (problems.length > 0) {
        throw new Error("The validator would refuse this policy, so nothing was built.");
      }
      const current = await currentWalletConfig(q.ctx, q.d);
      const warnings = new Set(
        current.members.flatMap((key) => configWarnings(config, key, q.d.budgetParams.feeAddress)),
      );
      for (const warning of warnings) warn(`Warning: ${warning}`);
      const proposal = await proposePolicy(q.ctx, q.d, config, undefined, windowOf(values));
      await finish(q, [proposal.unsignedTx], { applyAfter: proposal.applyAfter, apply: "apply-policy" });
    },
  },

  "apply-policy": {
    summary: "Applies the policy the quorum proposed (quorum).",
    usage:
      "apply-policy --account <account.json> --payer <wallet> (--sign <wallet>... | --export <tx.json>)\n\n" +
      "Applies a proposed policy, once the proposal's window has passed.\n" +
      QUORUM_HELP,
    options: QUORUM_OPTIONS,
    async run(values) {
      const q = await quorumRun(values);
      await finish(q, [await applyPolicy(q.ctx, q.d)]);
    },
  },

  cancel: {
    summary: "Takes back an unclaimed payroll vesting (quorum).",
    usage:
      "cancel --account <account.json> --payer <wallet> --vesting <tx hash>#<index>\n" +
      "       (--sign <wallet>... | --export <tx.json>)\n\n" +
      "Takes what is left of a payroll vesting the quorum locks back to the quorum's address,\n" +
      "once its recovery time has passed.\n" +
      QUORUM_HELP,
    options: { ...QUORUM_OPTIONS, vesting: { type: "string" } },
    async run(values) {
      const ref = parseOutRef(required(values, "vesting"));
      const q = await quorumRun(values);
      const utxo = await outputAt(q.s, ref);
      await finish(q, [await buildCancel(q.ctx, q.d, utxo)]);
    },
  },

  sweep: {
    summary: "Sweeps the stray rewards of budget_policy (anyone).",
    usage:
      "sweep --account <account.json> --payer <wallet> --to <address> [--export <tx.json>]\n\n" +
      "Withdraws what was paid to the budget_policy reward account to an address. Anyone may\n" +
      "sweep, so the payer signs alone and the transaction is sent, unless --export is given.",
    options: { ...QUORUM_OPTIONS, to: { type: "string" } },
    async run(values) {
      const toText = required(values, "to");
      const q = await quorumRun(values, { quorum: false });
      const to = addressOf("--to", toText, q.d.networkId);
      await finish(q, [(await buildSweep(q.ctx, q.d, to)).tx]);
    },
  },

  "publish-instance": {
    summary: "Publishes a new budget_policy instance before a swap.",
    usage:
      "publish-instance --account <account.json> --payer <wallet> --changes <changes.json>\n" +
      "                 [--export <tx.json>]\n\n" +
      "Publishes the reference script of the budget_policy instance that the changes make, at\n" +
      "the account's reference address, for swap to use. The changes file holds any of\n" +
      'interval, feeBps, feeAddress, settleThresholds and settleMinLovelace, as in a create\n' +
      "input. The payer signs alone; the script stays where only the quorum can spend it.",
    options: { ...QUORUM_OPTIONS, changes: { type: "string" } },
    async run(values) {
      const changesPath = required(values, "changes");
      const q = await quorumRun(values, { quorum: false });
      const changes = instanceChangesFromText(readFileSync(changesPath, "utf-8"), q.d.networkId);
      const built = await publishInstanceTx(q.ctx, q.d, changes);
      if (built === null) {
        console.log(
          `The new instance's reference script is already at ${q.d.refAddress}: build the swap.`,
        );
        return;
      }
      await finish(q, [built.tx]);
    },
  },

  swap: {
    summary: "Swaps in a new budget_policy instance on a frozen account (quorum).",
    usage:
      "swap --account <account.json> --payer <wallet> --changes <changes.json> --out <account.json>\n" +
      "     (--sign <wallet>... | --export <tx.json>)\n\n" +
      "Moves a frozen account to the budget_policy instance the changes make, whose reference\n" +
      "script publish-instance published first. It writes the account file for the new\n" +
      "instance to --out, which describes the account once the swap lands.\n" +
      QUORUM_HELP,
    options: { ...QUORUM_OPTIONS, changes: { type: "string" }, out: { type: "string" } },
    async run(values) {
      const changesPath = required(values, "changes");
      const out = required(values, "out");
      if (existsSync(out)) throw new Error(`${out} already exists, and swap never overwrites it`);
      const q = await quorumRun(values);
      const changes = instanceChangesFromText(readFileSync(changesPath, "utf-8"), q.d.networkId);
      const { unsignedTx, next } = await buildSwapPolicy(q.ctx, q.d, changes);
      await finish(q, [unsignedTx]);
      const failed = unsaved(next, out);
      if (failed !== undefined) throw new Error(failed);
      console.log(
        q.out === undefined
          ? `Account written to ${out}: use it from now on.`
          : `Account written to ${out}: use it once the swap lands, and ${q.accountPath} until then.`,
      );
    },
  },

  close: {
    summary: "Closes the account; everything goes to the quorum (quorum).",
    usage:
      "close --account <account.json> --payer <wallet> [--wallet-gone]\n" +
      "      (--sign <wallet>... | --export <tx.json>)\n\n" +
      "Closes the wallet and both Settings, and takes back the reference scripts: everything\n" +
      "the account holds goes to the quorum's address. --wallet-gone closes what is left of an\n" +
      "account whose wallet is already gone, such as a create that stopped midway. With\n" +
      "--export, a second transaction that takes back the reference scripts goes to\n" +
      "<tx>-2.json; send it once the first landed.\n" +
      QUORUM_HELP,
    options: { ...QUORUM_OPTIONS, "wallet-gone": { type: "boolean" } },
    async run(values) {
      const q = await quorumRun(values);
      const txs = await buildClose(q.ctx, q.d, { walletGone: values["wallet-gone"] === true });
      await finish(q, txs);
      if (q.out === undefined) {
        console.log(`Closed: everything went to ${quorumAddress(q.d.quorum, q.d.networkId)}.`);
      }
    },
  },

  migrate: {
    summary: "Moves the account to a new quorum (both quorums).",
    usage:
      "migrate --account <account.json> --payer <wallet> --input <create.json> --out <account.json>\n" +
      "        (--sign <wallet>... | --export <tx.json>)\n\n" +
      "Moves the account's funds into a new account for the quorum and policy of a create\n" +
      "input. The new account's Settings and reference scripts launch first, signed by the new\n" +
      "quorum: that needs --sign with its members, and writes --out. The migration itself needs\n" +
      "both quorums: with --sign holding both it is sent at once; otherwise run migrate again,\n" +
      "with --export, once --out exists, and pass the transaction to both quorums' members.\n" +
      "Both quorums sign it with the old account file. It mints the new account's wallet NFT,\n" +
      "under a policy that file does not list, so tx sign asks each member first: they sign\n" +
      "with --spend-my-utxos once its summary, which lists the mint, checks out.\n" +
      QUORUM_HELP,
    options: { ...QUORUM_OPTIONS, input: { type: "string" }, out: { type: "string" } },
    async run(values) {
      const inputPath = required(values, "input");
      const out = required(values, "out");
      const q = await quorumRun(values, { quorum: false });
      const input = createInputFromJson(readFileSync(inputPath, "utf-8"), q.d.networkId);
      const keys = await Promise.all((q.signers ?? []).map(keyOf));
      let next: AccountDeployment;
      if (existsSync(out)) {
        next = accountAt(out, q.s.env);
        console.log(`The new account in ${out} is launched already: building the migration.`);
      } else {
        if (q.signers === undefined) {
          throw new Error(
            `${out} does not exist yet: launch the new account first with --sign and the new ` +
              "quorum's wallets, which writes it",
          );
        }
        const short = quorumProblems(input.quorum, keys);
        if (short.length > 0) throw new Error(`To launch the new account: ${short.join(" ")}`);
        next = await planAccount(q.ctx, input);
        const txs = await prepareMigrationTxs(q.ctx, next, input);
        for (const [k, tx] of txs.entries()) {
          console.log(`The new account's launch, transaction ${k + 1} of ${txs.length}:`);
          const resolved = await resolveInputs(q.ctx, tx, { known: txs.slice(0, k) });
          console.log(formatTxSummary(describeTx(tx, next, q.s.network, resolved)));
          console.log("");
        }
        await submitChain(q.ctx, txs, q.signers, {
          onLanded: (txHash, k) => console.log(`Transaction ${k + 1} of ${txs.length} landed: ${txHash}`),
        });
        const failed = unsaved(next, out);
        if (failed !== undefined) throw new Error(`The new account launched, but ${failed}`);
        console.log(`New account written to ${out}.`);
      }
      if (q.signers !== undefined) {
        const short = [...quorumProblems(q.d.quorum, keys), ...quorumProblems(next.quorum, keys)];
        if (short.length > 0) {
          throw new Error(
            `The migration needs both quorums, and ${short.join(" ")} Run migrate again with ` +
              "--export to pass it to their members.",
          );
        }
      }
      await finish(q, [await buildMigrate(q.ctx, q.d, next)]);
    },
  },

  tx: {
    summary: "Shows, signs or sends a transaction passed between signers.",
    usage:
      "tx show <tx.json> --account <account.json> [--after <earlier.json>]...\n" +
      "       tx sign <tx.json> --wallet <wallet> --account <account.json> [--after <earlier.json>]...\n" +
      "               [--spend-my-utxos]\n" +
      "       tx submit <tx.json> --account <account.json>\n\n" +
      "Works on a transaction file that a quorum command wrote with --export. show prints what\n" +
      "the transaction does, read from its bytes, what it spends, who signed it and how long it\n" +
      "can land. sign adds the wallet's signature to the file, if the transaction needs it.\n" +
      "submit sends the transaction once it holds every signature it needs. sign and submit\n" +
      "refuse a transaction whose window has passed, or one marked invalid.\n\n" +
      "sign also refuses a transaction that spends or takes as collateral the wallet's own\n" +
      "outputs, as one the member built does, unless --spend-my-utxos says to pay from them. It\n" +
      "refuses one that spends an output it cannot read, too, since that may be the wallet's\n" +
      "change from a transaction still waiting for signatures, and one that mints or burns\n" +
      "under a policy that is not the account's, since a key of the wallet could authorize it.\n" +
      "A migration mints the new account's wallet NFT, so each member signs it with\n" +
      "--spend-my-utxos once the summary, which lists the mint, checks out. When the\n" +
      "transaction follows another in the same chain, such as the second file of a close, give\n" +
      "that earlier file with --after so the outputs it creates can be read.",
    options: {
      account: { type: "string" },
      wallet: { type: "string" },
      after: { type: "string", multiple: true },
      "spend-my-utxos": { type: "boolean" },
    },
    positionals: true,
    async run(values, rest) {
      const [sub, path, ...extra] = rest;
      if (path === undefined || extra.length > 0 || !["show", "sign", "submit"].includes(sub ?? "")) {
        throw new Error("Give tx show|sign|submit <tx.json>");
      }
      const s = await session();
      const d = accountAt(required(values, "account"), s.env);
      const envelope = envelopeFromJson(readFileSync(path, "utf-8"));
      if (envelope.network !== s.env.network) {
        throw new Error(
          `${path} is for ${envelope.network}, and CARDANO_NETWORK is ${s.env.network}`,
        );
      }
      const after = ((values.after as string[] | undefined) ?? []).map((earlier) => {
        const e = envelopeFromJson(readFileSync(earlier, "utf-8"));
        if (e.network !== envelope.network || e.account !== envelope.account) {
          throw new Error(`${earlier} is a transaction of another network or account than ${path}`);
        }
        return e.tx;
      });
      const ctx = { provider: s.provider };
      const resolved = await resolveInputs(ctx, envelope.tx, { known: after });
      const summary = envelopeSummary(envelope, d, s.network, resolved);
      console.log(formatTxSummary(summary));
      const applyAfter = applyAfterOf(summary);
      const now = await chainTime(s.provider);
      if (sub === "show") {
        await printProgress(envelope, d, now, s.network, applyAfter);
      } else if (sub === "sign") {
        assertUnexpired(envelope.tx, now, s.network);
        const wallet = await walletAt(s, required(values, "wallet"));
        const { tx, added } = await signAsNeeded(ctx, envelope.tx, [wallet], {
          known: after,
          spendOwn: values["spend-my-utxos"] === true,
          policies: accountPolicies(d),
        });
        writeFileSync(path, envelopeToJson({ ...envelope, tx }));
        console.log(`Signed with ${added.join(", ")}, written to ${path}.`);
        await printProgress({ ...envelope, tx }, d, now, s.network, applyAfter);
      } else {
        const txHash = await submitSigned(ctx, envelope.tx, { network: s.network, now });
        console.log(`Landed: ${txHash}`);
        if (applyAfter !== undefined) printApply(applyAfter, applyCommand(envelope));
      }
    },
  },
};

type QuorumRun = {
  s: Session;
  d: AccountDeployment;
  accountPath: string;
  ctx: TxContext;
  payer: MeshWallet;
  signers?: MeshWallet[];
  out?: string;
};

const windowOf = (values: Values): number | undefined => {
  const text = optional(values, "window");
  return text === undefined ? undefined : parseDuration(text);
};

async function quorumRun(values: Values, o: { quorum?: boolean } = {}): Promise<QuorumRun> {
  const needsQuorum = o.quorum ?? true;
  const signs = (values.sign as string[] | undefined) ?? [];
  const out = optional(values, "export");
  if (signs.length > 0 && out !== undefined) {
    throw new Error("Give either --sign or --export, not both");
  }
  if (needsQuorum && signs.length === 0 && out === undefined) {
    throw new Error(
      "Give --sign <wallet>... to sign and send the transaction now, or --export <tx.json> " +
        "to pass it to the quorum's members",
    );
  }
  if (out !== undefined && existsSync(out)) {
    throw new Error(`${out} already exists, and --export never overwrites a file`);
  }
  const accountPath = required(values, "account");
  const payerPath = required(values, "payer");
  const s = await session();
  const d = accountAt(accountPath, s.env);
  const payer = await walletAt(s, payerPath);
  const ctx: TxContext = { provider: s.provider, network: s.network, payer };
  if (out !== undefined) return { s, d, accountPath, ctx, payer, out };
  const signers = [payer];
  for (const path of signs) signers.push(await walletAt(s, path));
  if (needsQuorum) {
    const short = quorumProblems(d.quorum, await Promise.all(signers.map(keyOf)));
    if (short.length > 0) throw new Error(short.join("\n"));
  }
  return { s, d, accountPath, ctx, payer, signers };
}

const exportPath = (out: string, k: number) =>
  k === 0 ? out : `${out.replace(/\.json$/, "")}-${k + 1}.json`;

async function finish(
  q: QuorumRun,
  txs: string[],
  o: { applyAfter?: number; apply?: string } = {},
): Promise<void> {
  for (const [k, tx] of txs.entries()) {
    if (txs.length > 1) console.log(`Transaction ${k + 1} of ${txs.length}:`);
    const resolved = await resolveInputs(q.ctx, tx, { known: txs.slice(0, k) });
    console.log(formatTxSummary(describeTx(tx, q.d, q.s.network, resolved)));
    console.log("");
  }
  if (q.out === undefined) {
    await submitChain(q.ctx, txs, q.signers ?? [q.payer], {
      onLanded: (txHash, k) =>
        console.log(txs.length > 1 ? `Transaction ${k + 1} of ${txs.length} landed: ${txHash}` : `Landed: ${txHash}`),
    });
    if (o.applyAfter !== undefined) printApply(o.applyAfter, o.apply);
    return;
  }
  for (const [k, unsigned] of txs.entries()) {
    const path = exportPath(q.out, k);
    if (existsSync(path)) throw new Error(`${path} already exists, and --export never overwrites a file`);
    let tx = unsigned;
    try {
      tx = (await signAsNeeded(q.ctx, unsigned, [q.payer], { known: txs.slice(0, k), spendOwn: true })).tx;
    } catch (error) {
      if (!(error instanceof NothingToSignError)) throw error;
    }
    const action = describeTx(tx, q.d, q.s.network).action;
    const envelope: TxEnvelope = {
      version: 1,
      network: q.s.env.network,
      account: q.d.wallet.address,
      action,
      tx,
      ...(o.applyAfter === undefined ? {} : { applyAfter: o.applyAfter }),
    };
    writeFileSync(path, envelopeToJson(envelope), { flag: "wx" });
    console.log(`Wrote ${path}.`);
  }
  const until = txValidUntil(txs[0]!, q.s.network);
  console.log(
    "Pass it to the quorum's members: each signs with tx sign <tx.json> --wallet <wallet> " +
      "--account <account.json>, and anyone sends it with tx submit <tx.json> --account " +
      `<account.json>${until === undefined ? "" : ` before ${new Date(until).toISOString()}`}.` +
      (txs.length > 1
        ? " Each later file spends what the one before it creates: sign it with --after and the " +
          `file before it, as tx sign ${exportPath(q.out, 1)} --after ${q.out}, and send each ` +
          "file once the one before it landed."
        : ""),
  );
  if (o.applyAfter !== undefined) printApply(o.applyAfter, o.apply);
}

function printApply(applyAfter: number, apply = "the apply command") {
  console.log(
    `It applies from ${new Date(applyAfter).toISOString()}: run ${apply} once that time has passed.`,
  );
}

const applyCommand = (e: TxEnvelope) =>
  e.action === "propose-policy" ? "apply-policy" : e.action === "propose-account" ? "apply-account" : undefined;

async function printProgress(
  e: TxEnvelope,
  d: AccountDeployment,
  now: number,
  network: TxContext["network"],
  applyAfter: number | undefined,
): Promise<void> {
  const progress = await signatureProgress(e.tx, d.quorum);
  console.log(
    `Quorum signatures: ${progress.signed.length} of the ${progress.threshold} it needs` +
      (progress.signed.length > 0 ? `, from ${progress.signed.join(", ")}` : "") +
      (progress.enough ? ". It holds enough to send." : `. Not signed yet: ${progress.missing.join(", ")}.`),
  );
  const until = txValidUntil(e.tx, network);
  if (until !== undefined) {
    console.log(
      now >= until
        ? `Its window closed at ${new Date(until).toISOString()}: build it again.`
        : `It can land until ${new Date(until).toISOString()}, ${Math.floor((until - now) / 60_000)} min from the chain's clock.`,
    );
  }
  if (applyAfter !== undefined) printApply(applyAfter, applyCommand(e));
}

async function currentWalletConfig(ctx: TxContext, d: AccountDeployment): Promise<WalletConfig> {
  const { plutusData } = (await settingsUtxo(ctx, d, d.accountSettings.scriptHash)).output;
  if (plutusData === undefined) throw new Error("The account Settings UTxO holds no inline datum");
  return walletConfigFromJson(settingsDatumFromCbor(plutusData).current);
}

async function proposeHotKey(values: Values, unfreezing: boolean): Promise<void> {
  const hotKey = checkedHash("--hot-key", required(values, "hot-key"));
  const q = await quorumRun(values);
  const frozen = isFrozen(await currentWalletConfig(q.ctx, q.d));
  if (frozen && !unfreezing) {
    throw new Error("The account is frozen: propose its new hot key with unfreeze");
  }
  if (!frozen && unfreezing) {
    throw new Error("The account is not frozen: propose a new hot key with rotate");
  }
  const proposal = await proposeAccountConfig(
    q.ctx,
    q.d,
    { members: [hotKey], threshold: 1 },
    undefined,
    windowOf(values),
  );
  await finish(q, [proposal.unsignedTx], { applyAfter: proposal.applyAfter, apply: "apply-account" });
}

async function outputAt(s: Session, ref: TxInput): Promise<UTxO> {
  const [utxo] = await s.provider
    .fetchUTxOs(ref.txHash, ref.outputIndex)
    .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
  if (utxo === undefined) {
    throw new Error(
      `${ref.txHash}#${ref.outputIndex} is not on chain, or the provider does not show it yet`,
    );
  }
  return utxo;
}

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
  if (!Object.hasOwn(SPECS, name)) return false;
  const spec = SPECS[name]!;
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
