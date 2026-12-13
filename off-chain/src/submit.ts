import {
  addWitnesses,
  CachedFetcher,
  core,
  type IFetcher,
  type MeshFormatWallet,
  type NativeScriptPrototype,
  type NetworkInput,
  requiredSigners,
  resolveTxHash,
  type Signer,
  signedKeyHashes,
  signWitnesses,
  toUtxo,
  type Utxo,
} from "@meshsdk/core";

import { submitAccountTx } from "./account.js";
import { chainTime, isNotFound, type TxContext } from "./chain.js";
import type { AssetAmount } from "./data.js";
import {
  assertMarkedValid,
  assertUnexpired,
  type OwnSpend,
  ownSpend,
  pendingOutputs,
  type ResolvedInput,
  resolvedOf,
} from "./describe.js";
import { describeError, httpStatus, UNKNOWN_OUTCOME } from "./http.js";
import { scriptStoreAddress } from "./scripts.js";
import { adaText } from "./text.js";

export const INDEX_TIMEOUT_MS = 300_000;
export const INDEX_POLL_MS = 3_000;
export const UNKNOWN_OUTCOME_WAIT_MS = 180_000;

export type SigningWallet = Pick<MeshFormatWallet, "getChangeAddress" | "getUtxos"> & Signer;

type OutRef = { txHash: string; outputIndex: number };

export class MissingSignerError extends Error {
  constructor(
    readonly missing: string[],
    message = `The transaction needs a signature from ${missing.join(", ")}, and no wallet ` +
      `given holds ${missing.length === 1 ? "that key" : "those keys"}`,
  ) {
    super(message);
    this.name = "MissingSignerError";
  }
}

class NotIndexedError extends Error {}

const refText = ({ txHash, outputIndex }: OutRef) => `${txHash}#${outputIndex}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function keyOf(address: string): string | undefined {
  const payment = core.Address.fromString(address)?.getProps().paymentPart;
  return payment?.type === core.CredentialType.KeyHash ? String(payment.hash) : undefined;
}

function scriptKeys(script: NativeScriptPrototype): string[] {
  switch (script.type) {
    case "SCRIPT_PUBKEY":
      return [script.value.addr_keyhash];
    case "SCRIPT_ALL":
    case "SCRIPT_ANY":
    case "SCRIPT_N_OF_K":
      return script.value.native_scripts.flatMap(scriptKeys);
    default:
      return [];
  }
}

// A timelock is the validity range's to meet, not a signer's.
function satisfied(script: NativeScriptPrototype, keys: Set<string>): boolean {
  switch (script.type) {
    case "SCRIPT_PUBKEY":
      return keys.has(script.value.addr_keyhash);
    case "SCRIPT_ALL":
      return script.value.native_scripts.every((s) => satisfied(s, keys));
    case "SCRIPT_ANY":
      return script.value.native_scripts.some((s) => satisfied(s, keys));
    case "SCRIPT_N_OF_K":
      return (
        script.value.native_scripts.filter((s) => satisfied(s, keys)).length >=
        Number(script.value.n)
      );
    default:
      return true;
  }
}

async function utxosOf(wallet: SigningWallet): Promise<Utxo[]> {
  try {
    return ((await wallet.getUtxos?.()) ?? []).map((utxo) => toUtxo(utxo));
  } catch {
    return [];
  }
}

const inputRefs = (inputs: Iterable<core.TransactionInput>): OutRef[] =>
  [...inputs].map((input) => ({
    txHash: String(input.transactionId()),
    outputIndex: Number(input.index()),
  }));

function outputsOf(txHex: string): Utxo[] {
  const txHash = core.TransactionId(resolveTxHash(txHex));
  return core
    .deserializeTx(txHex)
    .body()
    .outputs()
    .map((output, index) =>
      toUtxo(
        new core.TransactionUnspentOutput(
          new core.TransactionInput(txHash, BigInt(index)),
          output,
        ).toCbor(),
      ),
    );
}

async function lookedUp(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  known: Map<string, Utxo>,
): Promise<OutRef[]> {
  const body = core.deserializeTx(txHex).body();
  const refs = inputRefs([...body.inputs().values(), ...(body.collateral()?.values() ?? [])]);
  const unknown = new Set(refs.filter((ref) => !known.has(refText(ref))).map((r) => r.txHash));
  for (const txHash of unknown) {
    const outputs = await ctx.provider
      .fetchUTxOs(txHash)
      .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
    for (const utxo of outputs) known.set(refText(utxo.input), toUtxo(utxo));
  }
  return refs;
}

const UNREAD_ADDRESS = core.Address.fromBech32(core.scriptHashToBech32("00".repeat(28), undefined, 0));

// An input whose output is not on chain yet, such as the change of a transaction still being
// signed, stands in as an output of a script no one has, so it names no key; the keys the
// witnessed native scripts and the read inputs name are still found.
async function spentOrUnread(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  known: Map<string, Utxo>,
): Promise<{ spent: Utxo[]; read: ResolvedInput[] }> {
  const refs = await lookedUp(ctx, txHex, known);
  const read = refs.flatMap((ref) => {
    const utxo = known.get(refText(ref));
    return utxo === undefined ? [] : [readOf(utxo)];
  });
  const spent = refs.map(
    (ref) =>
      known.get(refText(ref)) ??
      toUtxo(
        new core.TransactionUnspentOutput(
          new core.TransactionInput(core.TransactionId(ref.txHash), BigInt(ref.outputIndex)),
          new core.TransactionOutput(UNREAD_ADDRESS, new core.Value(0n)),
        ).toCbor(),
      ),
  );
  return { spent, read };
}

function readOf(utxo: Utxo): ResolvedInput {
  const { lovelace, ...tokens } = utxo.value;
  return {
    ref: refText(utxo),
    address: utxo.address,
    value: [
      { asset: { policyId: "", assetName: "" }, amount: lovelace },
      ...Object.entries(tokens)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([unit, amount]) => ({
          asset: { policyId: unit.slice(0, 56), assetName: unit.slice(56) },
          amount,
        })),
    ],
  };
}

export async function resolveInputs(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  o: { known?: readonly string[] } = {},
): Promise<ResolvedInput[]> {
  const pending = (o.known ?? []).flatMap(pendingOutputs);
  const have = new Set(pending.map(({ ref }) => ref));
  const body = core.deserializeTx(txHex).body();
  const refs = inputRefs([
    ...body.inputs().values(),
    ...(body.collateral()?.values() ?? []),
    ...(body.referenceInputs()?.values() ?? []),
  ]);
  const read: ResolvedInput[] = [];
  for (const txHash of new Set(refs.filter((ref) => !have.has(refText(ref))).map((r) => r.txHash))) {
    const outputs = await ctx.provider
      .fetchUTxOs(txHash)
      .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
    read.push(...outputs.map(resolvedOf));
  }
  return [...pending, ...read];
}

function ownFundsText(key: string, s: OwnSpend): string {
  const said: string[] = [];
  if (s.refs.length > 0) said.push(`spends ${s.refs.join(", ")}, held by the key ${key}`);
  if (s.collateral.length > 0) {
    said.push(`takes ${s.collateral.join(", ")}, held by the key ${key}, as collateral`);
  }
  if (s.unread.length > 0) {
    said.push(
      `spends ${s.unread.join(", ")}, which could not be read, so it may be an output of the key ` +
        `${key} that an earlier transaction has not landed yet`,
    );
  }
  const ofWallet = s.keysUnconfirmed ? "the signing wallet may hold" : "of the signing wallet";
  if (s.withdrawals.length > 0) {
    const taken = s.withdrawals.map((w) => `${adaText(w.amount)} ADA from ${w.rewardAddress}`);
    const account = s.keysUnconfirmed
      ? "a reward account the signing wallet may hold a key for"
      : "a reward account of a key of the signing wallet";
    said.push(`withdraws ${taken.join(", ")}, ${account}`);
  }
  if (s.certificates.length > 0) {
    said.push(`makes the certificate "${s.certificates.join('", "')}", for a key ${ofWallet}`);
  }
  if (s.votes.length > 0) said.push(`casts the vote "${s.votes.join('", "')}", with a key ${ofWallet}`);
  if (s.minted.length > 0) {
    const what = s.minted.map(({ asset, amount }) =>
      amount < 0n
        ? `burns ${-amount} ${asset.policyId}${asset.assetName}`
        : `mints ${amount} ${asset.policyId}${asset.assetName}`,
    );
    said.push(
      `${what.join(", ")}, under a policy that is not the account's own, which a key the signing ` +
        "wallet may hold could authorize",
    );
  }
  const read =
    s.unread.length > 0
      ? "Give the earlier transaction's file (tx sign --after <file> in the CLI) so its outputs " +
        "can be read, or sign it only"
      : "Sign it only";
  return (
    `The transaction ${said.join("; it ")}, so signing it may pay from that wallet or act for ` +
    `its keys, beyond its signature for the quorum. ${read} if you built it or agree to it ` +
    "(tx sign --spend-my-utxos in the CLI)."
  );
}

export class SpendsOwnFundsError extends Error {
  override readonly name = "SpendsOwnFundsError";
  readonly refs: string[];
  readonly collateral: string[];
  readonly unread: string[];
  readonly leaves: AssetAmount[];
  readonly atRisk: AssetAmount[];
  readonly withdrawals: OwnSpend["withdrawals"];
  readonly certificates: string[];
  readonly votes: string[];
  readonly minted: AssetAmount[];
  readonly keysUnconfirmed: boolean;

  constructor(
    readonly key: string,
    spend: OwnSpend,
  ) {
    super(ownFundsText(key, spend));
    this.refs = spend.refs;
    this.collateral = spend.collateral;
    this.unread = spend.unread;
    this.leaves = spend.leaves;
    this.atRisk = spend.atRisk;
    this.withdrawals = spend.withdrawals;
    this.certificates = spend.certificates;
    this.votes = spend.votes;
    this.minted = spend.minted;
    this.keysUnconfirmed = spend.keysUnconfirmed;
  }
}

export const spendsOwnFunds = (s: OwnSpend) =>
  s.refs.length +
    s.collateral.length +
    s.unread.length +
    s.withdrawals.length +
    s.certificates.length +
    s.votes.length +
    s.minted.length >
  0;

async function spentUtxos(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  known: Map<string, Utxo>,
): Promise<Utxo[]> {
  const refs = await lookedUp(ctx, txHex, known);
  return refs.map((ref) => {
    const utxo = known.get(refText(ref));
    if (utxo === undefined) {
      throw new Error(
        `The transaction spends ${refText(ref)}, which neither the signing wallets nor the ` +
          "provider know",
      );
    }
    return utxo;
  });
}

type Holders = { holders: Map<string, SigningWallet>; known: Map<string, Utxo> };

async function holdersOf(wallets: readonly SigningWallet[]): Promise<Holders> {
  const holders = new Map<string, SigningWallet>();
  const known = new Map<string, Utxo>();
  for (const wallet of wallets) {
    const key = keyOf(await wallet.getChangeAddress());
    if (key !== undefined && !holders.has(key)) holders.set(key, wallet);
    for (const utxo of await utxosOf(wallet)) known.set(refText(utxo), utxo);
  }
  return { holders, known };
}

// The fee prices a witness for every key a native script names, so signing with each of them
// at hand, beyond the threshold, keeps the transaction within its fee.
async function signedWith(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  { holders, known }: Holders,
): Promise<{ tx: string; spent: Utxo[] }> {
  const spent = await spentUtxos(ctx, txHex, known);
  const { keyHashes, nativeScripts } = requiredSigners(txHex, spent);
  const signed = new Set(await signedKeyHashes(txHex));
  const missing = keyHashes.filter((key) => !holders.has(key) && !signed.has(key));
  if (missing.length > 0) throw new MissingSignerError(missing);

  const held = new Set([...holders.keys(), ...signed]);
  const short = nativeScripts.filter((script) => !satisfied(script, held));
  if (short.length > 0) {
    const others = [...new Set(short.flatMap(scriptKeys))].filter((key) => !held.has(key));
    throw new MissingSignerError(
      others,
      "A native script the transaction runs needs more signatures than the wallets given " +
        `hold: add the wallets of more of ${others.join(", ")}`,
    );
  }

  const named = new Set(nativeScripts.flatMap(scriptKeys));
  let tx = txHex;
  for (const [key, wallet] of holders) {
    if (signed.has(key) || !(keyHashes.includes(key) || named.has(key))) continue;
    tx = await addWitnesses(tx, await signWitnesses(wallet, tx, [key]));
  }
  return { tx, spent };
}

export async function signNeeded(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  wallets: readonly SigningWallet[],
): Promise<string> {
  return (await signedWith(ctx, txHex, await holdersOf(wallets))).tx;
}

export class NothingToSignError extends Error {
  override readonly name = "NothingToSignError";
}

export async function signAsNeeded(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  wallets: readonly SigningWallet[],
  o: { known?: readonly string[]; spendOwn?: boolean; policies?: readonly string[] } = {},
): Promise<{ tx: string; added: string[] }> {
  assertMarkedValid(txHex);
  const { holders, known } = await holdersOf(wallets);
  for (const tx of o.known ?? []) {
    for (const utxo of outputsOf(tx)) known.set(refText(utxo), utxo);
  }
  const { spent, read } = await spentOrUnread(ctx, txHex, known);
  const { keys, nativeScripts } = requiredSigners(txHex, spent);
  const needed = new Set([...keys.map(({ keyHash }) => keyHash), ...nativeScripts.flatMap(scriptKeys)]);
  const signed = new Set(await signedKeyHashes(txHex));
  let tx = txHex;
  const added: string[] = [];
  for (const [key, wallet] of holders) {
    if (signed.has(key) || !needed.has(key)) continue;
    const spend = ownSpend(txHex, key, { read, ...(o.policies ? { policies: o.policies } : {}) });
    if (o.spendOwn !== true && spendsOwnFunds(spend)) throw new SpendsOwnFundsError(key, spend);
    tx = await addWitnesses(tx, await signWitnesses(wallet, tx, [key]));
    added.push(key);
  }
  if (added.length === 0) {
    const keys = [...holders.keys()];
    const already = keys.filter((key) => signed.has(key));
    throw new NothingToSignError(
      already.length > 0
        ? `The key ${already.join(", ")} has already signed this transaction.`
        : `The transaction needs no signature from ${keys.join(", ")}: it needs one from ` +
            `${[...needed].join(", ")}.`,
    );
  }
  return { tx, added };
}

async function shortOfSignatures(txHex: string, spent: readonly Utxo[]): Promise<string | undefined> {
  const { keyHashes, nativeScripts } = requiredSigners(txHex, spent);
  const signed = new Set(await signedKeyHashes(txHex));
  const missing = keyHashes.filter((key) => !signed.has(key));
  if (missing.length > 0) return `It still needs a signature from ${missing.join(", ")}.`;
  const short = nativeScripts.filter((script) => !satisfied(script, signed));
  if (short.length === 0) return undefined;
  const others = [...new Set(short.flatMap(scriptKeys))].filter((key) => !signed.has(key));
  return `The quorum's script still needs more signatures, from among ${others.join(", ")}.`;
}

// Only an input's address decides which key signs for it, so a read output stands in with no value.
export async function signaturesShort(
  txHex: string,
  resolved: readonly ResolvedInput[],
): Promise<string | undefined> {
  const read = new Map(resolved.map((input) => [input.ref, input.address]));
  const body = core.deserializeTx(txHex).body();
  const refs = inputRefs([...body.inputs().values(), ...(body.collateral()?.values() ?? [])]);
  const spent: Utxo[] = [];
  for (const ref of refs) {
    const address = core.Address.fromString(read.get(refText(ref)) ?? "");
    if (address === null) return undefined;
    spent.push(
      toUtxo(
        new core.TransactionUnspentOutput(
          new core.TransactionInput(core.TransactionId(ref.txHash), BigInt(ref.outputIndex)),
          new core.TransactionOutput(address, new core.Value(0n)),
        ).toCbor(),
      ),
    );
  }
  return shortOfSignatures(txHex, spent);
}

export async function submitSigned(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  o: { network?: NetworkInput; now?: number } = {},
): Promise<string> {
  assertMarkedValid(txHex);
  assertUnexpired(txHex, o.now ?? (await chainTime(ctx.provider)), o.network);
  const spent = await spentUtxos(ctx, txHex, new Map());
  const short = await shortOfSignatures(txHex, spent);
  if (short !== undefined) {
    throw new MissingSignerError([], `Nothing was sent. ${short}`);
  }
  return submitAndAwait(ctx, txHex, { spent });
}

const NOT_YET = new Set([404, 429, 500, 502, 503, 504]);

// A 404, a rate limit, a server error or a dropped connection may pass before the deadline; a
// refused key or another client error will not, so it ends the wait at once.
async function askTxQuery(
  provider: IFetcher,
  txHash: string,
): Promise<{ shown: boolean; failure?: string }> {
  try {
    return { shown: (await provider.fetchUTxOs(txHash)).length > 0 };
  } catch (error) {
    const status = httpStatus(error);
    if (status === 404) return { shown: false };
    if (status === undefined || NOT_YET.has(status)) {
      return { shown: false, failure: describeError(error) };
    }
    throw error;
  }
}

// Demeter shows a new transaction at an address about a second after its block, but keeps a
// 404 for its transaction query for about 20 s, so that query waits for the address. The next
// transaction looks its parent up through that query, so a seen transaction must answer it.
export async function awaitIndexed(
  provider: IFetcher,
  txHash: string,
  o: { address?: string; timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const { address, timeoutMs = INDEX_TIMEOUT_MS, pollMs = INDEX_POLL_MS } = o;
  const deadline = Date.now() + timeoutMs;
  let atAddress = address === undefined;
  let failure: string | undefined;
  for (;;) {
    await sleep(pollMs);
    if (!atAddress && address !== undefined) {
      atAddress = await provider
        .fetchAddressUTxOs(address)
        .then((utxos) => utxos.some((utxo) => utxo.input.txHash === txHash))
        .catch(() => false);
    }
    const last = Date.now() >= deadline;
    if (atAddress || last) {
      const answer = await askTxQuery(provider, txHash);
      if (answer.shown) {
        CachedFetcher.wrap(provider).clearVolatile();
        return;
      }
      failure = answer.failure;
    }
    if (last) {
      const where = address === undefined ? "" : ` at ${address}`;
      const after = `after ${Math.round(timeoutMs / 1000)} s`;
      const answered =
        failure === undefined ? "" : `, and its last answer was an error (${failure})`;
      throw new NotIndexedError(
        atAddress && address !== undefined
          ? `The provider shows ${txHash}${where}, but its transaction query has not found it ` +
              `${after}${answered}`
          : `The provider has not shown ${txHash}${where} ${after}${answered}: check the chain ` +
              "for it before sending it again" +
              (address === undefined
                ? ""
                : ". If the chain has it, check the provider's key: a provider that refuses " +
                  "the key shows every address as empty"),
      );
    }
  }
}

// Only an address the transaction spends from is watched: a payee may spend what it gets before
// a poll sees it, and script_store holds over a thousand outputs.
function watchedAddress(txHex: string, spent: readonly Utxo[]): string | undefined {
  const body = core.deserializeTx(txHex).body();
  const addressOf = new Map(spent.map((utxo) => [refText(utxo), utxo.address]));
  const from = new Set(inputRefs(body.inputs().values()).map((ref) => addressOf.get(refText(ref))));
  const stores = new Set([scriptStoreAddress(0), scriptStoreAddress(1)]);
  const back = body
    .outputs()
    .map((output) => output.address().toBech32())
    .filter((address) => from.has(address) && !stores.has(address))
    .reverse();
  return back.find((address) => keyOf(address) !== undefined) ?? back[0];
}

async function lookedUpInputs(ctx: Pick<TxContext, "provider">, txHex: string): Promise<Utxo[]> {
  const refs = inputRefs(core.deserializeTx(txHex).body().inputs().values());
  const found: Utxo[] = [];
  for (const txHash of new Set(refs.map((ref) => ref.txHash))) {
    const outputs = await ctx.provider.fetchUTxOs(txHash).catch(() => []);
    found.push(...outputs.map((utxo) => toUtxo(utxo)));
  }
  return found;
}

// A gateway's 502 or 504 may come after the node took the transaction.
const GATEWAY_FAILURES = new Set([502, 504]);

export async function submitAndAwait(
  ctx: Pick<TxContext, "provider">,
  signedTx: string,
  o: { spent?: readonly Utxo[]; onSent?: () => void } = {},
): Promise<string> {
  const txHash = resolveTxHash(signedTx);
  const address = watchedAddress(signedTx, o.spent ?? (await lookedUpInputs(ctx, signedTx)));
  try {
    await submitAccountTx(ctx, signedTx);
  } catch (error) {
    const status = httpStatus(error);
    const unknown =
      describeError(error).includes(UNKNOWN_OUTCOME) ||
      (status !== undefined && GATEWAY_FAILURES.has(status));
    if (!unknown) throw error;
    o.onSent?.();
    const answer = status === undefined ? "got no answer" : `got HTTP ${status}`;
    await awaitIndexed(ctx.provider, txHash, { address, timeoutMs: UNKNOWN_OUTCOME_WAIT_MS }).catch(
      (notSeen: unknown) => {
        if (!(notSeen instanceof NotIndexedError)) throw notSeen;
        throw new Error(
          `The submit of ${txHash} ${answer}, so ${UNKNOWN_OUTCOME}, and the transaction has not ` +
            `shown up in ${UNKNOWN_OUTCOME_WAIT_MS / 1000} s: check the chain for it before ` +
            "sending it again",
        );
      },
    );
    return txHash;
  }
  o.onSent?.();
  await awaitIndexed(ctx.provider, txHash, { address });
  return txHash;
}

// A chain that stops midway leaves what it published behind, so every transaction is signed
// before the first is sent.
export async function submitChain(
  ctx: Pick<TxContext, "provider">,
  txs: readonly string[],
  wallets: readonly SigningWallet[],
  o: {
    onSent?: (txHash: string, k: number) => void;
    onLanded?: (txHash: string, k: number) => void;
  } = {},
): Promise<string[]> {
  const holders = await holdersOf(wallets);
  const signed: { tx: string; spent: Utxo[] }[] = [];
  for (const [k, tx] of txs.entries()) {
    try {
      signed.push(await signedWith(ctx, tx, holders));
    } catch (error) {
      if (!(error instanceof MissingSignerError) || txs.length === 1) throw error;
      throw new MissingSignerError(
        error.missing,
        `None of the ${txs.length} transactions was sent, as transaction ${k + 1} cannot be ` +
          `signed. ${error.message}`,
      );
    }
    for (const utxo of outputsOf(tx)) holders.known.set(refText(utxo), utxo);
  }
  const hashes: string[] = [];
  for (const [k, { tx, spent }] of signed.entries()) {
    const onSent = () => o.onSent?.(resolveTxHash(tx), k);
    const txHash = await submitAndAwait(ctx, tx, { spent, onSent });
    hashes.push(txHash);
    o.onLanded?.(txHash, k);
  }
  return hashes;
}
