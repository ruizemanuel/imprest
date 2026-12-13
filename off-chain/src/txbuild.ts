import {
  type BuiltTxData,
  collateral,
  collateralReturn,
  core,
  guard,
  minFee as meshMinFee,
  type OutputScript,
  type PartEntry,
  type Protocol,
  referenceInput,
  TxBuilder,
  type TxInput,
  type TxPart,
  type Utxo,
  type UTxO,
} from "@meshsdk/core";

import type { TxContext } from "./chain.js";

export type ExUnits = { mem: bigint; steps: bigint };
export type WalletOnlyTx = {
  unsignedTx: string;
  fee: bigint;
  size: number;
  exUnits: ExUnits;
  refScriptBytes: number;
};

const outRef = ({ txHash, outputIndex }: TxInput) => `${txHash}#${outputIndex}`;

export class StaleAccountError extends Error {
  constructor(readonly spent: TxInput[]) {
    super(
      `Spent or not yet visible on chain: ${spent.map(outRef).join(", ")}. If the transaction ` +
        "builds on one just submitted, wait for the indexer to show its outputs; otherwise " +
        "rebuild it against the current UTxO.",
    );
    this.name = "StaleAccountError";
  }
}

// A payment's only input is the wallet, which pays the fee; the sender's own
// funds are only ever at risk as collateral.
export async function buildWalletOnlyTx(
  ctx: TxContext,
  parts: PartEntry[],
  opts: { fee: bigint; collateral: UTxO; requiredSigners: string[]; referenceInputs: UTxO[] },
): Promise<WalletOnlyTx> {
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const collateralOwner = opts.collateral.output.address;
  const built = await builder.build(
    [
      parts,
      opts.requiredSigners.map((keyHash) => guard.pubKey({ keyHash })),
      opts.referenceInputs.map((utxo) => referenceInput({ utxo })),
      collateral({ utxo: opts.collateral }),
      collateralReturn({ address: collateralOwner }),
    ],
    {
      payer: { changeAddress: collateralOwner, utxos: [] },
      fee: opts.fee,
      topUpCollateral: false,
    },
  );
  if (built.change.length > 0) {
    throw new Error(
      `The parts leave ${built.change[0]!.value.lovelace} lovelace without an output: ` +
        "the outputs and the fee must take all the value of the inputs.",
    );
  }
  const { params } = await builder.chain();
  return {
    unsignedTx: built.tx,
    fee: built.fee,
    size: ledgerSize(built, params),
    exUnits: built.exUnits,
    refScriptBytes: refScriptBytesOf([...built.inputs, ...built.referenceInputs]),
  };
}

// The ledger sizes a signed transaction, for its fee and for maxTxSize, without
// its one-byte is_valid flag.
function ledgerSize(built: BuiltTxData, params: Protocol): number {
  const oneLovelacePerByte = {
    ...params,
    minFeeA: 1,
    minFeeB: 0,
    priceMem: 0,
    priceStep: 0,
    minFeeRefScriptCostPerByte: 0,
  };
  const vkeyWitnesses = built.signers.keyHashes.length;
  const signed = meshMinFee(built.prototype, { params: oneLovelacePerByte, vkeyWitnesses });
  return Number(signed) - 1;
}

// The ledger charges for the reference script of every spent and read UTxO, a
// script held twice counted twice, and sizes a Plutus script by the bytes inside
// its CBOR byte string.
function refScriptBytesOf(utxos: Utxo[]): number {
  return utxos.reduce((total, { script }) => total + (script ? scriptBytes(script) : 0), 0);
}

function scriptBytes(script: OutputScript): number {
  switch (script.type) {
    case "plutus": {
      const additional = parseInt(script.code.slice(0, 2), 16) & 0x1f;
      const header = additional < 24 ? 1 : 1 + 2 ** (additional - 24);
      return script.code.length / 2 - header;
    }
    case "native":
      return script.cbor.length / 2;
    case "unknown":
      return script.scriptRef.length / 2;
  }
}

type Ratio = { n: bigint; d: bigint };

function ratio(value: number | string): Ratio {
  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim());
  if (match === null) throw new Error(`Not a non-negative decimal protocol parameter: ${value}`);
  const [, whole, fraction = "", exponent = "0"] = match;
  const shift = Number(exponent) - fraction.length;
  const digits = BigInt(whole! + fraction);
  return shift >= 0
    ? { n: digits * 10n ** BigInt(shift), d: 1n }
    : { n: digits, d: 10n ** BigInt(-shift) };
}

const REF_SCRIPT_TIER_BYTES = 25_600n;

// Conway prices reference scripts in 25 KiB tiers, each 1.2 times the price of
// the one before, and rounds the total down.
function refScriptFee(pricePerByte: number, bytes: number): bigint {
  let price = ratio(pricePerByte);
  let total: Ratio = { n: 0n, d: 1n };
  for (let rest = BigInt(bytes); rest > 0n; rest -= REF_SCRIPT_TIER_BYTES) {
    const tier = rest < REF_SCRIPT_TIER_BYTES ? rest : REF_SCRIPT_TIER_BYTES;
    total = { n: total.n * price.d + tier * price.n * total.d, d: total.d * price.d };
    price = { n: price.n * 6n, d: price.d * 5n };
  }
  return total.n / total.d;
}

function executionFee(params: Protocol, exUnits: ExUnits): bigint {
  const mem = ratio(params.priceMem);
  const step = ratio(params.priceStep);
  const n = exUnits.mem * mem.n * step.d + exUnits.steps * step.n * mem.d;
  const d = mem.d * step.d;
  return (n + d - 1n) / d;
}

export function minFee(
  params: Protocol,
  size: number,
  exUnits: ExUnits,
  refScriptBytes = 0,
): bigint {
  return (
    BigInt(params.minFeeA) * BigInt(size) +
    BigInt(params.minFeeB) +
    executionFee(params, exUnits) +
    refScriptFee(params.minFeeRefScriptCostPerByte, refScriptBytes)
  );
}

function flattened(entries: readonly PartEntry[]): TxPart[] {
  return entries.flatMap((entry) => {
    if (!entry) return [];
    return "kind" in entry ? [entry] : flattened(entry);
  });
}

export function replacingOne<K extends TxPart["kind"]>(
  parts: readonly PartEntry[],
  kind: K,
  replacement: Extract<TxPart, { kind: NoInfer<K> }>,
): TxPart[] {
  if (replacement.kind !== kind) {
    const aPart = (k: string) => `${/^[aeiou]/.test(k) ? "an" : "a"} ${k} part`;
    const message = `${aPart(kind)} can only be replaced by ${aPart(kind)}, not ${replacement.kind}`;
    throw new Error(message[0]!.toUpperCase() + message.slice(1));
  }
  let replaced = 0;
  const result = flattened(parts).map((part) => {
    if (part.kind !== kind) return part;
    replaced += 1;
    return replacement;
  });
  if (replaced !== 1) {
    throw new Error(`Expected one ${kind} part from the library to replace, found ${replaced}`);
  }
  return result;
}

export const spentInputs = (txHex: string): TxInput[] =>
  core
    .deserializeTx(txHex)
    .body()
    .inputs()
    .values()
    .map((input) => ({ txHash: String(input.transactionId()), outputIndex: Number(input.index()) }));

export async function assertFresh(
  ctx: Pick<TxContext, "provider">,
  inputs: TxInput[],
): Promise<void> {
  const unspentAt = new Map<string, Set<string>>();
  const spent: TxInput[] = [];
  for (const input of inputs) {
    const [created] = await ctx.provider.fetchUTxOs(input.txHash, input.outputIndex);
    if (created === undefined) {
      spent.push(input);
      continue;
    }
    const { address } = created.output;
    let unspent = unspentAt.get(address);
    if (unspent === undefined) {
      const utxos = await ctx.provider.fetchAddressUTxOs(address);
      unspent = new Set(utxos.map((u) => outRef(u.input)));
      unspentAt.set(address, unspent);
    }
    if (!unspent.has(outRef(input))) spent.push(input);
  }
  if (spent.length > 0) throw new StaleAccountError(spent);
}
