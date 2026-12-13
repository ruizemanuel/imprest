import type { Credential } from "@contracts-library/meshjs";
import {
  addWitnesses,
  type Cip30WalletApi,
  core,
  type IFetcher,
  signedKeyHashes,
  signWitnesses,
  toMeshUtxo,
  toUtxo,
  TxPlanError,
  type UTxO,
} from "@meshsdk/core";

import {
  type AccountDeployment,
  buildDeposit,
  buildPay,
  PAYROLL_START_DELAY_MS,
  payrollPayment,
  settingsUtxo,
} from "./account.js";
import type { Payment, SpendPlan } from "./accounting.js";
import { chainTime, isNotFound, type TxContext } from "./chain.js";
import { depositProblems, hotKeyProblem } from "./checks.js";
import {
  type AssetAmount,
  type PlutusJson,
  policyConfigFromJson,
  settingsDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";
import {
  assertMarkedValid,
  ownSpend,
  type ResolvedInput,
  resolvedOf,
  txValidUntil,
} from "./describe.js";
import type { Quorum } from "./quorum.js";
import { SpendsOwnFundsError, spendsOwnFunds, submitAndAwait } from "./submit.js";
import { assertFresh, spentInputs, type WalletOnlyTx } from "./txbuild.js";

export type Cip30Api = Cip30WalletApi & {
  getRewardAddresses?(): Promise<string[]>;
  getUsedAddresses?(): Promise<string[]>;
  getUnusedAddresses?(): Promise<string[]>;
};

export const MIN_COLLATERAL_LOVELACE = 5_000_000n;

const LOVELACE_PER_ADA = 1_000_000n;
const CHECKED_TXS = 3;

export class NoUtxosError extends Error {
  override readonly name = "NoUtxosError";

  constructor() {
    super(
      "The wallet has no UTxOs on this network: switch it to preprod and fund it from the faucet",
    );
  }
}

export class WrongNetworkError extends Error {
  override readonly name = "WrongNetworkError";

  constructor(readonly networkId: number) {
    const on = networkId === 1 ? "mainnet" : `network ${networkId}`;
    super(`The wallet is set to ${on}, and these accounts are on preprod: switch it to preprod`);
  }
}

export class OtherTestnetError extends Error {
  override readonly name = "OtherTestnetError";

  constructor() {
    super(
      "None of the wallet's UTxOs is on preprod, so the wallet is set to another testnet, such " +
        "as preview, which shares preprod's network id: switch it to preprod. If it has just " +
        "been funded, try again in a minute",
    );
  }
}

export class NoCollateralError extends Error {
  override readonly name = "NoCollateralError";

  constructor(readonly minLovelace: bigint) {
    const ada = `${minLovelace / LOVELACE_PER_ADA} ADA`;
    super(
      `The wallet has no UTxO of ADA alone holding at least ${ada}, which a script ` +
        `transaction puts up as collateral and gets back unless a script fails: send ${ada} or ` +
        "more to the wallet's own address in a transaction of its own, so it lands as one " +
        "output with no tokens, and try again",
    );
  }
}

export class HotKeyError extends Error {
  override readonly name = "HotKeyError";
}

export class DepositRefusedError extends Error {
  override readonly name = "DepositRefusedError";

  constructor(readonly problems: string[]) {
    super(problems.join(" "));
  }
}

export class SignDeclinedError extends Error {
  override readonly name = "SignDeclinedError";

  constructor() {
    super("The wallet declined to sign, so nothing was sent");
  }
}

const lovelaceOf = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find(({ unit }) => unit === "lovelace")?.quantity ?? "0");

function paymentKeyOf(address: string): string | undefined {
  const payment = core.Address.fromString(address)?.getProps().paymentPart;
  return payment?.type === core.CredentialType.KeyHash ? String(payment.hash) : undefined;
}

function keysOf(address: string): string[] {
  let props: ReturnType<core.Address["getProps"]> | undefined;
  try {
    props = core.Address.fromString(address)?.getProps();
  } catch {
    return [];
  }
  return [props?.paymentPart, props?.delegationPart].flatMap((credential) =>
    credential?.type === core.CredentialType.KeyHash ? [String(credential.hash)] : [],
  );
}

async function listed(ask: () => Promise<unknown>): Promise<string[] | undefined> {
  try {
    const given = await ask();
    return Array.isArray(given) ? given.filter((item) => typeof item === "string") : undefined;
  } catch {
    return undefined;
  }
}

// CIP-30 lets a wallet keep the outputs it sets aside as collateral out of getUtxos.
export async function walletCollateral(
  api: Cip30Api,
  minLovelace: bigint = MIN_COLLATERAL_LOVELACE,
): Promise<UTxO[]> {
  const holder = typeof api.getCollateral === "function" ? api : api.experimental;
  const ask = holder?.getCollateral;
  if (typeof ask !== "function") return [];
  const given = await listed(() => ask.call(holder, { amount: new core.Value(minLovelace).toCbor() }));
  const utxos: UTxO[] = [];
  for (const cbor of given ?? []) {
    try {
      utxos.push(toMeshUtxo(cbor));
    } catch {
      continue;
    }
  }
  return utxos;
}

// A wallet may pay from several addresses, each with its own key, and may sign with its stake
// key too, so every key its addresses and its outputs name counts as the member's. CIP-30
// lists no DRep, committee or pool key, so any key that votes may be one the wallet holds.
async function walletKeys(
  api: Cip30Api,
  own: readonly ResolvedInput[],
): Promise<{ keys: string[]; stakeKeysUnknown: boolean; voteKeysUnknown: true }> {
  const ask = (name: "getRewardAddresses" | "getUsedAddresses" | "getUnusedAddresses") => {
    const method = api[name];
    return typeof method === "function" ? listed(() => method.call(api)) : Promise.resolve(undefined);
  };
  const [rewards, used, unused] = await Promise.all([
    ask("getRewardAddresses"),
    ask("getUsedAddresses"),
    ask("getUnusedAddresses"),
  ]);
  const addresses = [
    await api.getChangeAddress(),
    ...(rewards ?? []),
    ...(used ?? []),
    ...(unused ?? []),
    ...own.map(({ address }) => address),
  ];
  return {
    keys: [...new Set(addresses.flatMap(keysOf))],
    stakeKeysUnknown: rewards === undefined,
    voteKeysUnknown: true,
  };
}

export async function assertTestnet(api: Cip30Api): Promise<void> {
  const networkId = await api.getNetworkId();
  if (networkId !== 0) throw new WrongNetworkError(networkId);
}

export async function walletUtxos(api: Cip30Api): Promise<UTxO[]> {
  const given = (await api.getUtxos()) ?? [];
  if (given.length === 0) throw new NoUtxosError();
  return given.map((cbor) => toMeshUtxo(cbor));
}

export async function walletKeyHash(api: Cip30Api): Promise<string> {
  const key = paymentKeyOf(await api.getChangeAddress());
  if (key === undefined) {
    throw new Error(
      "The wallet's change address is not paid to a key of its own, so it cannot sign for it",
    );
  }
  return key;
}

// The ledger takes collateral only from an address paid to a key.
function smallestCollateral(utxos: readonly UTxO[], minLovelace: bigint): UTxO | undefined {
  return utxos
    .filter(
      (utxo) =>
        utxo.output.amount.every(({ unit }) => unit === "lovelace") &&
        utxo.output.scriptRef === undefined &&
        paymentKeyOf(utxo.output.address) !== undefined &&
        lovelaceOf(utxo) >= minLovelace,
    )
    .sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : lovelaceOf(a) > lovelaceOf(b) ? 1 : 0))[0];
}

export function pickCollateral(
  utxos: readonly UTxO[],
  minLovelace: bigint = MIN_COLLATERAL_LOVELACE,
): UTxO {
  const smallest = smallestCollateral(utxos, minLovelace);
  if (smallest === undefined) throw new NoCollateralError(minLovelace);
  return smallest;
}

// A collateral at the signer's own address needs no other key of the wallet to sign. A wallet
// may keep its collateral out of getUtxos, so getCollateral is asked when getUtxos has none.
export async function signerCollateral(api: Cip30Api, key: string, utxos: readonly UTxO[]): Promise<UTxO> {
  const pick = (pool: readonly UTxO[]) =>
    smallestCollateral(
      pool.filter(({ output }) => paymentKeyOf(output.address) === key),
      MIN_COLLATERAL_LOVELACE,
    ) ?? smallestCollateral(pool, MIN_COLLATERAL_LOVELACE);
  return pick(utxos) ?? pick(await walletCollateral(api)) ?? pickCollateral([]);
}

export async function signPartial(api: Cip30Api, txHex: string): Promise<string> {
  let witnesses: string;
  try {
    witnesses = await signWitnesses(api, txHex);
  } catch (error) {
    if (TxPlanError.is(error, "SIGN_DECLINED")) throw new SignDeclinedError();
    throw error;
  }
  return addWitnesses(txHex, witnesses);
}

export class NotAMemberError extends Error {
  override readonly name = "NotAMemberError";

  constructor(readonly key: string) {
    super(
      `This wallet's key ${key} is not one of the quorum's members, so its signature would not ` +
        "count: connect the wallet of a member",
    );
  }
}

// A wallet may leave out a key that only a native script names, and the transaction
// would then reach the next member a signature short.
export async function signAsMember(
  api: Cip30Api,
  txHex: string,
  quorum: Quorum,
  o: { spendOwn?: boolean; resolved?: readonly ResolvedInput[] } = {},
): Promise<{ tx: string; key: string }> {
  assertMarkedValid(txHex);
  const key = await walletKeyHash(api);
  if (!quorum.members.includes(key)) throw new NotAMemberError(key);
  if ((await signedKeyHashes(txHex)).includes(key)) {
    throw new Error(`The key ${key} has already signed this transaction.`);
  }
  if (o.spendOwn !== true) {
    const read = o.resolved ?? [];
    const utxos = ((await api.getUtxos()) ?? []).map((cbor) => resolvedOf(toMeshUtxo(cbor)));
    const placed = new Set([...utxos, ...read].map(({ ref }) => ref));
    const pledged = (core.deserializeTx(txHex).body().collateral()?.values() ?? []).map(
      (input) => `${input.transactionId()}#${Number(input.index())}`,
    );
    // Some wallets ask their user to set up collateral when getCollateral is called.
    const kept = pledged.some((ref) => !placed.has(ref)) ? (await walletCollateral(api)).map(resolvedOf) : [];
    const own = [...new Map([...utxos, ...kept].map((input) => [input.ref, input])).values()];
    const spend = ownSpend(txHex, key, { read, own, ...(await walletKeys(api, own)) });
    if (spendsOwnFunds(spend)) throw new SpendsOwnFundsError(key, spend);
  }
  const tx = await signPartial(api, txHex);
  if (!(await signedKeyHashes(tx)).includes(key)) {
    throw new Error(
      `The wallet did not sign with the key ${key}, so the transaction still lacks its ` +
        "signature: switch the wallet to the account that holds that key",
    );
  }
  return { tx, key };
}

// Preview shares preprod's network id, so only the chain can tell a wallet set to preview.
async function assertOnChain(provider: IFetcher, utxos: UTxO[]) {
  const txHashes = [...new Set(utxos.map(({ input }) => input.txHash))].slice(0, CHECKED_TXS);
  for (const txHash of txHashes) {
    const outputs = await provider
      .fetchUTxOs(txHash)
      .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
    if (outputs.length > 0) return;
  }
  throw new OtherTestnetError();
}

// A wallet enabled again is a new api object, so a wallet switched to another network is
// checked again once it reconnects.
const onChainChecked = new WeakSet<Cip30Api>();

// The chain is read first, so that a failing proxy or provider key is reported as itself and
// never as an empty wallet.
export async function connectWallet(
  api: Cip30Api,
  provider: IFetcher,
): Promise<{ key: string; utxos: UTxO[]; now: number }> {
  await assertTestnet(api);
  const now = await chainTime(provider);
  const utxos = await walletUtxos(api);
  if (!onChainChecked.has(api)) {
    await assertOnChain(provider, utxos);
    onChainChecked.add(api);
  }
  return { key: await walletKeyHash(api), utxos, now };
}

async function currentSettings(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
  policyId: string,
): Promise<{ utxo: UTxO; current: PlutusJson }> {
  const utxo = await settingsUtxo(ctx, d, policyId);
  const { plutusData } = utxo.output;
  if (plutusData === undefined) throw new Error("The Settings UTxO holds no inline datum");
  return { utxo, current: settingsDatumFromCbor(plutusData).current };
}

export type PayOrder =
  | { kind: "vendor"; address: string; assets: AssetAmount[] }
  | {
      kind: "payroll";
      employee: Credential;
      assets: AssetAmount[];
      durationMs: number;
      recoveryGraceMs: number;
    };

export type PreparedPay = WalletOnlyTx & {
  plan: SpendPlan;
  payments: Payment[];
  key: string;
  collateral: UTxO;
};

export type PreparedDeposit = {
  unsignedTx: string;
  fee: bigint;
  key: string;
  utxos: UTxO[];
  collateral?: bigint;
  validUntil?: number;
};

export const DEPOSIT_WINDOW_MS = 600_000;

// The current WalletConfig, not the account file, names the hot key: the quorum may have
// rotated it since the file was written.
export async function preparePay(
  ctx: TxContext,
  d: AccountDeployment,
  api: Cip30Api,
  orders: readonly PayOrder[],
  o: { now?: number } = {},
): Promise<PreparedPay> {
  const { key, utxos, now } = await connectWallet(api, ctx.provider);
  const accountSettings = await currentSettings(ctx, d, d.accountSettings.scriptHash);
  const walletConfig = walletConfigFromJson(accountSettings.current);
  const problem = hotKeyProblem(walletConfig, key);
  if (problem !== undefined) throw new HotKeyError(problem);
  const collateral = await signerCollateral(api, key, utxos);
  const start = (o.now ?? now) + PAYROLL_START_DELAY_MS;
  const payments = orders.map(
    (order): Payment =>
      order.kind === "vendor"
        ? { kind: "vendor", address: order.address, assets: order.assets }
        : payrollPayment(
            d,
            order.employee,
            order.assets,
            start,
            order.durationMs,
            order.recoveryGraceMs,
          ),
  );
  const built = await buildPay(ctx, { ...d, hotKey: key }, payments, {
    collateral,
    now: o.now,
    accountSettings: accountSettings.utxo,
  });
  return { ...built, payments, key, collateral };
}

// The window is opt-in because ten minutes reach past the slots a devnet's node can translate.
export async function prepareDeposit(
  ctx: TxContext,
  d: AccountDeployment,
  api: Cip30Api,
  assets: AssetAmount[],
  o: { validForMs?: number } = {},
): Promise<PreparedDeposit> {
  const { key, utxos, now } = await connectWallet(api, ctx.provider);
  const policySettings = await currentSettings(ctx, d, d.policySettings.scriptHash);
  const config = policyConfigFromJson(policySettings.current, d.networkId);
  const problems = depositProblems(config, key, assets);
  if (problems.length > 0) throw new DepositRefusedError(problems);
  const built = await buildDeposit(ctx, d, api, assets, {
    policySettings: policySettings.utxo,
    ...(o.validForMs === undefined ? {} : { validUntil: now + o.validForMs }),
  });
  const validUntil = txValidUntil(built.tx, ctx.network);
  const collateral = core.deserializeTx(built.tx).body().totalCollateral();
  return {
    unsignedTx: built.tx,
    fee: built.fee,
    key,
    utxos,
    ...(collateral === undefined ? {} : { collateral: BigInt(collateral) }),
    ...(validUntil === undefined ? {} : { validUntil }),
  };
}

export async function sendFromWallet(
  ctx: Pick<TxContext, "provider">,
  api: Cip30Api,
  unsignedTx: string,
  o: { signer: string; spent?: readonly UTxO[]; onSigned?: () => void },
): Promise<string> {
  await assertFresh(ctx, spentInputs(unsignedTx));
  const signed = await signPartial(api, unsignedTx);
  if (!(await signedKeyHashes(signed)).includes(o.signer)) {
    throw new Error(
      `The wallet did not sign with the key ${o.signer}, so nothing was sent: switch the ` +
        "wallet to the account that holds that key",
    );
  }
  o.onSigned?.();
  return submitAndAwait(ctx, signed, { spent: o.spent?.map((utxo) => toUtxo(utxo)) });
}
