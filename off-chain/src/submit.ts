import {
  addWitnesses,
  CachedFetcher,
  core,
  type IFetcher,
  type MeshFormatWallet,
  type NativeScriptPrototype,
  requiredSigners,
  resolveTxHash,
  type Signer,
  signedKeyHashes,
  signWitnesses,
  toUtxo,
  type Utxo,
} from "@meshsdk/core";

import { submitAccountTx } from "./account.js";
import { isNotFound, type TxContext } from "./chain.js";
import { describeError, UNKNOWN_OUTCOME } from "./http.js";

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

async function spentUtxos(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  known: Map<string, Utxo>,
): Promise<Utxo[]> {
  const body = core.deserializeTx(txHex).body();
  const refs = [...body.inputs().values(), ...(body.collateral()?.values() ?? [])].map(
    (input) => ({ txHash: String(input.transactionId()), outputIndex: Number(input.index()) }),
  );
  const unknown = new Set(refs.filter((ref) => !known.has(refText(ref))).map((r) => r.txHash));
  for (const txHash of unknown) {
    const outputs = await ctx.provider
      .fetchUTxOs(txHash)
      .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
    for (const utxo of outputs) known.set(refText(utxo.input), toUtxo(utxo));
  }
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

// The fee prices a witness for every key a native script names, so signing with each of them
// at hand, beyond the threshold, keeps the transaction within its fee.
export async function signNeeded(
  ctx: Pick<TxContext, "provider">,
  txHex: string,
  wallets: readonly SigningWallet[],
): Promise<string> {
  const holders = new Map<string, SigningWallet>();
  const known = new Map<string, Utxo>();
  for (const wallet of wallets) {
    const key = keyOf(await wallet.getChangeAddress());
    if (key !== undefined && !holders.has(key)) holders.set(key, wallet);
    for (const utxo of await utxosOf(wallet)) known.set(refText(utxo), utxo);
  }
  const { keyHashes, nativeScripts } = requiredSigners(
    txHex,
    await spentUtxos(ctx, txHex, known),
  );
  const missing = keyHashes.filter((key) => !holders.has(key));
  if (missing.length > 0) throw new MissingSignerError(missing);

  const signed = new Set(await signedKeyHashes(txHex));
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
  return tx;
}

export async function awaitIndexed(
  provider: IFetcher,
  txHash: string,
  o: { address?: string; timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  const { address, timeoutMs = INDEX_TIMEOUT_MS, pollMs = INDEX_POLL_MS } = o;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await sleep(pollMs);
    const seen = await (address !== undefined
      ? provider.fetchAddressUTxOs(address).then((utxos) =>
          utxos.some((utxo) => utxo.input.txHash === txHash),
        )
      : provider.fetchUTxOs(txHash).then((utxos) => utxos.length > 0)
    ).catch(() => false);
    if (seen) {
      CachedFetcher.wrap(provider).clearVolatile();
      return;
    }
    if (Date.now() >= deadline) {
      const where = address === undefined ? "" : ` at ${address}`;
      throw new Error(
        `The provider has not shown ${txHash}${where} after ${Math.round(timeoutMs / 1000)} s. ` +
          "A provider that refuses its key answers with an empty list, so check the key as " +
          "well as the chain",
      );
    }
  }
}

// Demeter shows a new transaction at an address about a second after its block, but keeps a
// 404 for its transaction query for about 20 s.
function watchedAddress(txHex: string): string | undefined {
  const outputs = core.deserializeTx(txHex).body().outputs();
  for (const output of [...outputs].reverse()) {
    const address = output.address();
    if (keyOf(address.toBech32()) !== undefined) return address.toBech32();
  }
  return undefined;
}

export async function submitAndAwait(
  ctx: Pick<TxContext, "provider">,
  signedTx: string,
): Promise<string> {
  const txHash = resolveTxHash(signedTx);
  const address = watchedAddress(signedTx);
  try {
    await submitAccountTx(ctx, signedTx);
  } catch (error) {
    if (!describeError(error).includes(UNKNOWN_OUTCOME)) throw error;
    await awaitIndexed(ctx.provider, txHash, { address, timeoutMs: UNKNOWN_OUTCOME_WAIT_MS }).catch(
      () => {
        throw new Error(
          `The submit of ${txHash} got no answer, and the transaction has not shown up in ` +
            `${UNKNOWN_OUTCOME_WAIT_MS / 1000} s: check the chain for it before sending it again`,
        );
      },
    );
    return txHash;
  }
  await awaitIndexed(ctx.provider, txHash, { address });
  return txHash;
}

export async function submitChain(
  ctx: Pick<TxContext, "provider">,
  txs: readonly string[],
  wallets: readonly SigningWallet[],
  o: { onLanded?: (txHash: string, k: number) => void } = {},
): Promise<string[]> {
  const hashes: string[] = [];
  for (const [k, tx] of txs.entries()) {
    const txHash = await submitAndAwait(ctx, await signNeeded(ctx, tx, wallets));
    hashes.push(txHash);
    o.onLanded?.(txHash, k);
  }
  return hashes;
}
