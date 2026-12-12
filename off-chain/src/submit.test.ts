import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  type BuiltTx,
  core,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeAddress,
  type IFetcher,
  MeshWallet,
  output,
  resolveTxHash,
  signedKeyHashes,
  spend,
  TxBuilder,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { boundHttp } from "./http.js";
import type { ChainProvider } from "./node.js";
import { quorumScript } from "./quorum.js";
import { MissingSignerError, signNeeded, submitAndAwait, submitChain } from "./submit.js";
import { ADDRESSES } from "./testing/fixture.js";

const ONE_ADA = 1_000_000n;
const GENESIS = "5e".repeat(32);

const outRef = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

function outputsOf(txHex: string): UTxO[] {
  const txHash = resolveTxHash(txHex);
  return core
    .deserializeTx(txHex)
    .body()
    .outputs()
    .map((o, outputIndex) => ({
      input: { txHash, outputIndex },
      output: {
        address: o.address().toBech32(),
        amount: [{ unit: "lovelace", quantity: String(o.amount().coin()) }],
      },
    }));
}

const inputsOf = (txHex: string) =>
  core
    .deserializeTx(txHex)
    .body()
    .inputs()
    .values()
    .map((i) => `${i.transactionId()}#${Number(i.index())}`);

type Indexer = ReturnType<typeof fakeIndexer>;

// The indexer shows a submitted transaction on the n-th address read after its submit.
function fakeIndexer(o: { showOnRead?: number[]; hideFromTxQuery?: boolean } = {}) {
  const utxos: UTxO[] = [];
  const spent = new Set<string>();
  const pending: { txHash: string; reads: number; showOn: number }[] = [];
  const events: string[] = [];
  const submitted: string[] = [];
  const addressReads: string[] = [];
  const shownOn = [...(o.showOnRead ?? [])];
  let failSubmit: unknown;

  const isShown = (txHash: string) => !pending.some((p) => p.txHash === txHash);
  const fetcher: Partial<IFetcher> & Pick<ChainProvider, "submitTx"> = {
    fetchProtocolParameters: async () => ({ ...DEFAULT_PROTOCOL_PARAMETERS }),
    fetchCostModels: async () => [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ],
    get: async (url: string) => {
      if (url === "blocks/latest") return { time: 1_800_000_000, slot: 100 };
      throw new Error(`unexpected GET ${url}`);
    },
    fetchUTxOs: async (hash, index) => {
      const ours = submitted.some((tx) => resolveTxHash(tx) === hash);
      if (!isShown(hash) || (o.hideFromTxQuery === true && ours)) return [];
      return utxos.filter(
        (u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index),
      );
    },
    fetchAddressUTxOs: async (address) => {
      addressReads.push(address);
      for (const p of [...pending]) {
        p.reads += 1;
        if (p.reads < p.showOn) {
          events.push(`hidden ${p.txHash}`);
          continue;
        }
        events.push(`shown ${p.txHash}`);
        pending.splice(pending.indexOf(p), 1);
        for (const ref of inputsOf(submitted.find((tx) => resolveTxHash(tx) === p.txHash)!)) {
          spent.add(ref);
        }
      }
      return utxos.filter(
        (u) => u.output.address === address && isShown(u.input.txHash) && !spent.has(outRef(u)),
      );
    },
    submitTx: async (tx: string) => {
      const txHash = resolveTxHash(tx);
      submitted.push(tx);
      events.push(`submit ${txHash}`);
      utxos.push(...outputsOf(tx));
      pending.push({ txHash, reads: 0, showOn: shownOn.shift() ?? 1 });
      if (failSubmit !== undefined) throw failSubmit;
      return txHash;
    },
  };
  return {
    provider: fetcher as unknown as ChainProvider,
    utxos,
    events,
    submitted,
    addressReads,
    failSubmitWith(error: unknown) {
      failSubmit = error;
    },
  };
}

async function walletOn(indexer: Indexer, ada: bigint[] = []) {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: indexer.provider,
    key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  ada.forEach((amount, k) =>
    indexer.utxos.push({
      input: { txHash: GENESIS, outputIndex: indexer.utxos.length + k },
      output: { address, amount: [{ unit: "lovelace", quantity: String(amount * ONE_ADA) }] },
    }),
  );
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

async function chainedPayments(indexer: Indexer, payer: MeshWallet): Promise<BuiltTx[]> {
  const builder = new TxBuilder({ network: "preprod", provider: indexer.provider });
  const pay = (lovelace: bigint) => output({ address: ADDRESSES.vendor, value: { lovelace } });
  const first = await builder.build([pay(2n * ONE_ADA)], { payer });
  const second = await builder.build([pay(3n * ONE_ADA)], { payer, after: [first] });
  return [first, second];
}

async function timedOutSubmit(): Promise<unknown> {
  const server = createServer(() => {});
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    const provider = new YaciProvider(`http://127.0.0.1:${port}/api/v1/`);
    boundHttp(provider, { writeTimeoutMs: 100 });
    return await provider.submitTx("84a0").catch((error: unknown) => error);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe("a chain of transactions sent to an indexer that lags", () => {
  it("sends a chained transaction only after the indexer shows its parent", async () => {
    const indexer = fakeIndexer({ showOnRead: [3, 1] });
    const payer = await walletOn(indexer, [100n]);
    const [first, second] = await chainedPayments(indexer, payer.wallet);
    expect(inputsOf(second!.tx)).toContain(`${first!.txHash}#1`);

    const landed: [string, number][] = [];
    const hashes = await submitChain({ provider: indexer.provider }, [first!.tx, second!.tx], [
      payer.wallet,
    ], { onLanded: (txHash, k) => landed.push([txHash, k]) });

    expect(hashes).toEqual([first!.txHash, second!.txHash]);
    expect(landed).toEqual([
      [first!.txHash, 0],
      [second!.txHash, 1],
    ]);
    const { events } = indexer;
    const shown = events.indexOf(`shown ${first!.txHash}`);
    expect(events.slice(0, shown).filter((e) => e === `hidden ${first!.txHash}`)).toHaveLength(2);
    expect(events.indexOf(`submit ${second!.txHash}`)).toBeGreaterThan(shown);
    for (const tx of indexer.submitted) {
      expect(await signedKeyHashes(tx)).toEqual([payer.keyHash]);
    }
  }, 60_000);

  it("waits for a transaction whose submit timed out instead of sending it again", async () => {
    const timeout = await timedOutSubmit();
    expect(String(timeout)).toMatch(/the outcome is unknown/);
    const indexer = fakeIndexer({ showOnRead: [2] });
    const payer = await walletOn(indexer, [100n]);
    const [first] = await chainedPayments(indexer, payer.wallet);
    const signed = await signNeeded({ provider: indexer.provider }, first!.tx, [payer.wallet]);
    indexer.failSubmitWith(timeout);

    await expect(submitAndAwait({ provider: indexer.provider }, signed)).resolves.toBe(
      first!.txHash,
    );
    expect(indexer.submitted).toHaveLength(1);
  }, 60_000);

  it("waits on the payer's address instead of the transaction query", async () => {
    const indexer = fakeIndexer({ showOnRead: [2], hideFromTxQuery: true });
    const payer = await walletOn(indexer, [100n]);
    const [first] = await chainedPayments(indexer, payer.wallet);
    const signed = await signNeeded({ provider: indexer.provider }, first!.tx, [payer.wallet]);

    await expect(submitAndAwait({ provider: indexer.provider }, signed)).resolves.toBe(
      first!.txHash,
    );
    expect(indexer.addressReads.at(-1)).toBe(payer.address);
  }, 30_000);
});

describe("the signatures a transaction needs", () => {
  it("signs with the owner of each input and each key of a native script, and with no other wallet", async () => {
    const indexer = fakeIndexer();
    const payer = await walletOn(indexer, [100n]);
    const member = await walletOn(indexer);
    const second = await walletOn(indexer);
    const stranger = await walletOn(indexer, [50n]);
    const quorum = quorumScript({ members: [member.keyHash, second.keyHash], threshold: 2 });
    const locked: UTxO = {
      input: { txHash: "6f".repeat(32), outputIndex: 0 },
      output: {
        address: core.scriptHashToBech32(quorum.hash, undefined, 0),
        amount: [{ unit: "lovelace", quantity: String(10n * ONE_ADA) }],
      },
    };
    indexer.utxos.push(locked);
    const builder = new TxBuilder({ network: "preprod", provider: indexer.provider });
    const built = await builder.build(
      [
        spend.native({ utxo: locked, script: quorum.cbor }),
        output({ address: ADDRESSES.vendor, value: { lovelace: 12n * ONE_ADA } }),
      ],
      { payer: payer.wallet },
    );

    const ctx = { provider: indexer.provider };
    const all = [stranger, member, second, payer].map(({ wallet }) => wallet);
    const signed = await signNeeded(ctx, built.tx, all);
    expect((await signedKeyHashes(signed)).sort()).toEqual(
      [member.keyHash, second.keyHash, payer.keyHash].sort(),
    );

    const refused = (wallets: MeshWallet[]) =>
      signNeeded(ctx, built.tx, wallets).then(
        () => expect.unreachable("signed without the signatures it needs"),
        (error: unknown) => error as MissingSignerError,
      );
    const noPayer = await refused([member.wallet, second.wallet, stranger.wallet]);
    expect(noPayer).toBeInstanceOf(MissingSignerError);
    expect(noPayer.missing).toEqual([payer.keyHash]);
    expect(noPayer.message).toMatch(payer.keyHash);

    const underQuorum = await refused([payer.wallet, member.wallet]);
    expect(underQuorum).toBeInstanceOf(MissingSignerError);
    expect(underQuorum.missing).toEqual([second.keyHash]);
    expect(underQuorum.message).toMatch(
      `A native script the transaction runs needs more signatures than the wallets given hold: ` +
        `add the wallets of more of ${second.keyHash}`,
    );
  }, 60_000);
});
