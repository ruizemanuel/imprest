import {
  type BuildOptions,
  type BuiltTx,
  networkConfig,
  output,
  outputOf,
  type PlutusScript,
  TxBuilder,
  type TxInput,
  type UTxO,
} from "@meshsdk/core";

import { isNotFound, type TxContext } from "./chain.js";
import { scriptStoreAddress } from "./scripts.js";

export type PublishOptions = Pick<BuildOptions, "after" | "canSelect"> & { address?: string };

export async function publishReferenceScripts(
  ctx: TxContext,
  scripts: PlutusScript[],
  { address, ...options }: PublishOptions = {},
): Promise<{ built: BuiltTx; refs: TxInput[] }> {
  if (scripts.length === 0) throw new Error("There are no scripts to publish: pass at least one");
  const networkId = networkConfig(ctx.network).networkId === 1 ? 1 : 0;
  const at = address ?? scriptStoreAddress(networkId);
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });

  const built = await builder.build(
    scripts.map((script, i) =>
      output({ address: at, value: {}, scriptRef: script, label: `reference-script-${i}` }),
    ),
    { payer: ctx.payer, ...options },
  );
  const refs = scripts.map((_, i) => {
    const { txHash, outputIndex } = outputOf(built, `reference-script-${i}`);
    return { txHash, outputIndex };
  });
  return { built, refs };
}

export async function fetchReferenceUtxos(
  ctx: TxContext,
  refs: TxInput[],
): Promise<UTxO[]> {
  const byTx = new Map<string, UTxO[]>();
  for (const { txHash } of refs) {
    if (byTx.has(txHash)) continue;
    const outputs = await ctx.provider
      .fetchUTxOs(txHash)
      .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
    byTx.set(txHash, outputs);
  }
  return refs.map(({ txHash, outputIndex }) => {
    const utxo = byTx.get(txHash)?.find((u) => u.input.outputIndex === outputIndex);
    if (utxo === undefined) {
      throw new Error(`Reference script UTxO ${txHash}#${outputIndex} not found on chain`);
    }
    return utxo;
  });
}
