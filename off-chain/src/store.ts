import {
  type BuiltTx,
  networkConfig,
  output,
  outputOf,
  type PlutusScript,
  TxBuilder,
  type TxInput,
  type UTxO,
} from "@meshsdk/core";

import type { TxContext } from "./chain.js";
import { scriptStoreAddress } from "./scripts.js";

/**
 * Build the transaction that publishes each script as a reference script at
 * the script store, one output per script. `refs` are those outputs, in the
 * order of `scripts`. Returns the built, UNSIGNED transaction.
 */
export async function publishReferenceScripts(
  ctx: TxContext,
  scripts: PlutusScript[],
): Promise<{ built: BuiltTx; refs: TxInput[] }> {
  const networkId = networkConfig(ctx.network).networkId === 1 ? 1 : 0;
  const address = scriptStoreAddress(networkId);
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });

  const built = await builder.build(
    scripts.map((script, i) =>
      output({ address, value: {}, scriptRef: script, label: `reference-script-${i}` }),
    ),
    { payer: ctx.payer },
  );
  const refs = scripts.map((_, i) => {
    const { txHash, outputIndex } = outputOf(built, `reference-script-${i}`);
    return { txHash, outputIndex };
  });
  return { built, refs };
}

/** The UTxOs behind `refs`, in the same order. Throws if one is not on chain. */
export async function fetchReferenceUtxos(
  ctx: TxContext,
  refs: TxInput[],
): Promise<UTxO[]> {
  const byTx = new Map<string, UTxO[]>();
  for (const { txHash } of refs) {
    if (!byTx.has(txHash)) byTx.set(txHash, await ctx.provider.fetchUTxOs(txHash));
  }
  return refs.map(({ txHash, outputIndex }) => {
    const utxo = byTx.get(txHash)?.find((u) => u.input.outputIndex === outputIndex);
    if (utxo === undefined) {
      throw new Error(`Reference script UTxO ${txHash}#${outputIndex} not found on chain`);
    }
    return utxo;
  });
}
