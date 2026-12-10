import { vestingScript } from "@contracts-library/meshjs";
import {
  mConStr0,
  resolveScriptHash,
  resolveScriptRef,
  spend,
  TxBuilder,
  type TxInput,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import type { TxContext } from "./chain.js";
import { scriptStoreAddress, scriptStoreScript } from "./scripts.js";
import { fetchReferenceUtxos, publishReferenceScripts } from "./store.js";
import {
  canRunDevnet,
  devnetNetwork,
  devnetProvider,
  freshWallet,
  signAndSubmit,
  waitTx,
} from "./testing/devnet.js";

(canRunDevnet ? describe : describe.skip)("script store on a Yaci devnet", () => {
  let ctx: TxContext;
  let refs: TxInput[];

  beforeAll(async () => {
    const provider = devnetProvider();
    const { wallet } = await freshWallet(provider, ["10", "1000"]);
    ctx = { provider, network: await devnetNetwork(provider), payer: wallet };
    const published = await publishReferenceScripts(ctx, [vestingScript(), scriptStoreScript()]);
    await waitTx(provider, await signAndSubmit(published.built));
    refs = published.refs;
  }, 180_000);

  it("publishes reference scripts at the script store and reads them back in order", async () => {
    expect(refs).toHaveLength(2);

    const utxos = await fetchReferenceUtxos(ctx, refs);
    expect(utxos.map((u) => u.input)).toEqual(refs);
    for (const utxo of utxos) {
      expect(utxo.output.address).toBe(scriptStoreAddress(0));
    }
    for (const [i, script] of [vestingScript(), scriptStoreScript()].entries()) {
      expect(utxos[i]!.output.scriptHash).toBe(resolveScriptHash(script.code, "V3"));
      expect(utxos[i]!.output.scriptRef).toBe(resolveScriptRef(script));
    }
  });

  it("rejects a reference that is not on chain", async () => {
    const missing = { txHash: refs[0]!.txHash, outputIndex: 99 };
    await expect(fetchReferenceUtxos(ctx, [missing])).rejects.toThrow(/not found/);
  });

  it("leaves the published scripts unspendable", async () => {
    const [stored] = await fetchReferenceUtxos(ctx, [refs[0]!]);
    const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });

    await expect(
      builder.build(
        [
          spend.plutus({
            utxo: stored!,
            script: scriptStoreScript(),
            redeemer: { data: mConStr0([]) },
          }),
        ],
        { payer: ctx.payer },
      ),
    ).rejects.toThrow(/script evaluation failed/);
  }, 60_000);
});
