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
  validity,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { MarkedInvalidError, TxExpiredError } from "./describe.js";
import { boundHttp } from "./http.js";
import type { ChainProvider } from "./node.js";
import { quorumScript } from "./quorum.js";
import {
  awaitIndexed,
  MissingSignerError,
  NothingToSignError,
  signAsNeeded,
  SpendsOwnFundsError,
  signNeeded,
  submitAndAwait,
  submitChain,
  submitSigned,
} from "./submit.js";
import { ADDRESSES, markedInvalid } from "./testing/fixture.js";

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

const answer = (status: number) =>
  JSON.stringify({ data: { status_code: status }, headers: {}, status });

// The indexer shows a submitted transaction on the n-th read after its submit, and its
// transaction query answers 404 for the first `txQueryLag` asks after that, as Demeter does.
function fakeIndexer(o: { showOnRead?: number[]; txQueryLag?: number } = {}) {
  const utxos: UTxO[] = [];
  const spent = new Set<string>();
  const pending: { txHash: string; reads: number; showOn: number }[] = [];
  const lagging = new Map<string, number>();
  const events: string[] = [];
  const submitted: string[] = [];
  const addressReads: string[] = [];
  const shownOn = [...(o.showOnRead ?? [])];
  let failSubmit: unknown;

  const isShown = (txHash: string) => !pending.some((p) => p.txHash === txHash);
  const read = () => {
    for (const p of [...pending]) {
      p.reads += 1;
      if (p.reads < p.showOn) {
        events.push(`hidden ${p.txHash}`);
        continue;
      }
      events.push(`shown ${p.txHash}`);
      pending.splice(pending.indexOf(p), 1);
      lagging.set(p.txHash, o.txQueryLag ?? 0);
      for (const ref of inputsOf(submitted.find((tx) => resolveTxHash(tx) === p.txHash)!)) {
        spent.add(ref);
      }
    }
  };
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
      if (submitted.some((tx) => resolveTxHash(tx) === hash)) {
        if (!isShown(hash)) read();
        const lag = lagging.get(hash) ?? 0;
        if (!isShown(hash) || lag > 0) {
          lagging.set(hash, lag - 1);
          events.push(`query ${hash} 404`);
          throw answer(404);
        }
        events.push(`query ${hash}`);
      }
      return utxos.filter(
        (u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index),
      );
    },
    fetchAddressUTxOs: async (address) => {
      addressReads.push(address);
      read();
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
    const indexer = fakeIndexer({ showOnRead: [3, 1], txQueryLag: 1 });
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
    expect(events.indexOf(`query ${first!.txHash} 404`)).toBeGreaterThan(shown);
    expect(events.indexOf(`submit ${second!.txHash}`)).toBeGreaterThan(
      events.indexOf(`query ${first!.txHash}`),
    );
    expect(events.indexOf(`query ${first!.txHash}`)).toBeGreaterThan(
      events.indexOf(`query ${first!.txHash} 404`),
    );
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

  it("waits for a transaction whose submit a gateway answered with 502 or 504, and gives up at once on a refusal", async () => {
    const sends = async (failure: string) => {
      const indexer = fakeIndexer();
      const payer = await walletOn(indexer, [100n]);
      const [first] = await chainedPayments(indexer, payer.wallet);
      const signed = await signNeeded({ provider: indexer.provider }, first!.tx, [payer.wallet]);
      indexer.failSubmitWith(failure);
      let sent = 0;
      const outcome = await submitAndAwait({ provider: indexer.provider }, signed, {
        onSent: () => (sent += 1),
      }).catch((error: unknown) => error);
      expect(indexer.submitted).toHaveLength(1);
      return { outcome, sent, txHash: first!.txHash };
    };
    for (const status of [502, 504]) {
      const { outcome, sent, txHash } = await sends(answer(status));
      expect([outcome, sent]).toEqual([txHash, 1]);
    }
    const refused = await sends(answer(400));
    expect([refused.outcome, refused.sent]).toEqual([answer(400), 0]);
  }, 60_000);

  it("calls a transaction sent once its submit went through, though the wait for it then fails", async () => {
    const indexer = fakeIndexer();
    const payer = await walletOn(indexer, [100n]);
    const [first, second] = await chainedPayments(indexer, payer.wallet);
    const provider = {
      ...indexer.provider,
      fetchUTxOs: async (hash: string, index?: number) =>
        hash === first!.txHash ? Promise.reject(answer(401)) : indexer.provider.fetchUTxOs(hash, index),
    } as ChainProvider;
    const sent: [string, number][] = [];
    const landed: number[] = [];
    const failed = await submitChain({ provider }, [first!.tx, second!.tx], [payer.wallet], {
      onSent: (txHash, k) => sent.push([txHash, k]),
      onLanded: (_txHash, k) => landed.push(k),
    }).catch((error: unknown) => error);

    expect(failed).toBe(answer(401));
    expect([sent, landed]).toEqual([[[first!.txHash, 0]], []]);
    expect(indexer.submitted).toHaveLength(1);
  }, 60_000);

  it("watches the payer's address, and asks the transaction query only once the address shows the transaction", async () => {
    const indexer = fakeIndexer({ showOnRead: [2], txQueryLag: 2 });
    const payer = await walletOn(indexer, [100n]);
    const [first] = await chainedPayments(indexer, payer.wallet);
    const signed = await signNeeded({ provider: indexer.provider }, first!.tx, [payer.wallet]);

    await expect(submitAndAwait({ provider: indexer.provider }, signed)).resolves.toBe(
      first!.txHash,
    );
    expect(indexer.addressReads.at(-1)).toBe(payer.address);
    const { events } = indexer;
    const asked = events.filter((e) => e.startsWith(`query ${first!.txHash}`));
    expect(asked).toEqual([
      `query ${first!.txHash} 404`,
      `query ${first!.txHash} 404`,
      `query ${first!.txHash}`,
    ]);
    expect(events.indexOf(asked[0]!)).toBeGreaterThan(events.indexOf(`shown ${first!.txHash}`));
  }, 30_000);

  it("watches no address that the transaction only pays to", async () => {
    const indexer = fakeIndexer({ showOnRead: [2] });
    const payer = await walletOn(indexer, [100n]);
    const elsewhere = await walletOn(indexer);
    const builder = new TxBuilder({ network: "preprod", provider: indexer.provider });
    const built = await builder.build(
      [output({ address: ADDRESSES.vendor, value: { lovelace: 2n * ONE_ADA } })],
      {
        payer: { changeAddress: elsewhere.address, utxos: await payer.wallet.getUtxos() },
      },
    );
    const signed = await signNeeded({ provider: indexer.provider }, built.tx, [payer.wallet]);

    await expect(submitAndAwait({ provider: indexer.provider }, signed)).resolves.toBe(
      built.txHash,
    );
    expect(indexer.addressReads).not.toContain(elsewhere.address);
    expect(indexer.addressReads).not.toContain(ADDRESSES.vendor);
    expect(indexer.events.at(-1)).toBe(`query ${built.txHash}`);
  }, 30_000);

  it("signs every transaction of a chain before it sends the first", async () => {
    const indexer = fakeIndexer();
    const payer = await walletOn(indexer, [100n]);
    const member = await walletOn(indexer);
    const quorum = quorumScript({ members: [member.keyHash], threshold: 1 });
    const locked: UTxO = {
      input: { txHash: "6e".repeat(32), outputIndex: 0 },
      output: {
        address: core.scriptHashToBech32(quorum.hash, undefined, 0),
        amount: [{ unit: "lovelace", quantity: String(10n * ONE_ADA) }],
      },
    };
    indexer.utxos.push(locked);
    const builder = new TxBuilder({ network: "preprod", provider: indexer.provider });
    const first = await builder.build(
      [output({ address: ADDRESSES.vendor, value: { lovelace: 2n * ONE_ADA } })],
      { payer: payer.wallet },
    );
    const second = await builder.build(
      [
        spend.native({ utxo: locked, script: quorum.cbor }),
        output({ address: ADDRESSES.vendor, value: { lovelace: 12n * ONE_ADA } }),
      ],
      { payer: payer.wallet, after: [first] },
    );
    expect(inputsOf(second.tx)).toContain(`${first.txHash}#1`);

    const refused = await submitChain({ provider: indexer.provider }, [first.tx, second.tx], [
      payer.wallet,
    ]).then(
      () => expect.unreachable("sent a chain it cannot sign"),
      (error: unknown) => error as MissingSignerError,
    );
    expect(refused).toBeInstanceOf(MissingSignerError);
    expect(refused.missing).toEqual([member.keyHash]);
    expect(refused.message).toMatch(
      /^None of the 2 transactions was sent, as transaction 2 cannot be signed\. A native script/,
    );
    expect(indexer.submitted).toEqual([]);
  }, 60_000);
});

describe("waiting for the provider to show a transaction", () => {
  const TX = "7a".repeat(32);
  const shown: UTxO = {
    input: { txHash: TX, outputIndex: 0 },
    output: { address: ADDRESSES.vendor, amount: [{ unit: "lovelace", quantity: "2000000" }] },
  };

  function provider(answers: { address: () => UTxO[]; tx: () => UTxO[] }) {
    const asked: string[] = [];
    const fetcher = {
      fetchAddressUTxOs: async () => {
        asked.push("address");
        return answers.address();
      },
      fetchUTxOs: async () => {
        asked.push("tx");
        return answers.tx();
      },
    };
    return { asked, fetcher: fetcher as unknown as IFetcher };
  }

  it("returns only once the transaction query shows what the address shows", async () => {
    let queries = 0;
    const { asked, fetcher } = provider({
      address: () => [shown],
      tx: () => {
        queries += 1;
        if (queries <= 2) throw answer(404);
        return [shown];
      },
    });
    await awaitIndexed(fetcher, TX, { address: ADDRESSES.vendor, pollMs: 1, timeoutMs: 10_000 });
    expect(asked).toEqual(["address", "tx", "tx", "tx"]);
  });

  it("asks again after a server error or a dropped connection", async () => {
    const dropped = JSON.stringify({ code: "ECONNRESET", message: "socket hang up" });
    const answers = [answer(503), dropped, answer(502)];
    const { asked, fetcher } = provider({
      address: () => [shown],
      tx: () => {
        const next = answers.shift();
        if (next !== undefined) throw next;
        return [shown];
      },
    });
    await awaitIndexed(fetcher, TX, { address: ADDRESSES.vendor, pollMs: 1, timeoutMs: 10_000 });
    expect(asked).toEqual(["address", "tx", "tx", "tx", "tx"]);
  });

  it("waits through a rate limit, which the chain proxy lifts within a minute", async () => {
    const answers = [answer(429), answer(429)];
    const { asked, fetcher } = provider({
      address: () => [shown],
      tx: () => {
        const next = answers.shift();
        if (next !== undefined) throw next;
        return [shown];
      },
    });
    await awaitIndexed(fetcher, TX, { address: ADDRESSES.vendor, pollMs: 1, timeoutMs: 10_000 });
    expect(asked).toEqual(["address", "tx", "tx", "tx"]);
  });

  it("stops at once when the transaction query refuses the key or the request", async () => {
    for (const status of [401, 403, 400]) {
      const { asked, fetcher } = provider({
        address: () => [shown],
        tx: () => {
          throw answer(status);
        },
      });
      await expect(
        awaitIndexed(fetcher, TX, { address: ADDRESSES.vendor, pollMs: 1, timeoutMs: 60_000 }),
      ).rejects.toBe(answer(status));
      expect(asked).toEqual(["address", "tx"]);
    }
  });

  it("names the error the transaction query last answered when the time runs out", async () => {
    const { fetcher } = provider({
      address: () => [shown],
      tx: () => {
        throw answer(503);
      },
    });
    await expect(
      awaitIndexed(fetcher, TX, { address: ADDRESSES.vendor, pollMs: 5, timeoutMs: 30 }),
    ).rejects.toThrow(
      `The provider shows ${TX} at ${ADDRESSES.vendor}, but its transaction query has not ` +
        'found it after 0 s, and its last answer was an error (HTTP 503: {"status_code":503})',
    );
  });

  it("asks the transaction query once more before it reports a transaction as not seen", async () => {
    const { asked, fetcher } = provider({ address: () => [], tx: () => [shown] });
    await awaitIndexed(fetcher, TX, { address: ADDRESSES.vendor, pollMs: 5, timeoutMs: 30 });
    expect(asked.filter((call) => call === "tx")).toEqual(["tx"]);
    expect(asked.at(-1)).toBe("tx");

    const { fetcher: neither } = provider({
      address: () => [],
      tx: () => {
        throw answer(404);
      },
    });
    await expect(
      awaitIndexed(neither, TX, { address: ADDRESSES.vendor, pollMs: 5, timeoutMs: 30 }),
    ).rejects.toThrow(
      `The provider has not shown ${TX} at ${ADDRESSES.vendor} after 0 s: check the chain ` +
        "for it before sending it again. If the chain has it, check the provider's key: a " +
        "provider that refuses the key shows every address as empty",
    );
  });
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

  async function quorumSpend(byte: string, members: number, o: { until?: number } = {}) {
    const indexer = fakeIndexer();
    const payer = await walletOn(indexer, [100n]);
    const others = [];
    for (let k = 1; k < members; k++) others.push(await walletOn(indexer));
    const all = [payer, ...others];
    const quorum = quorumScript({ members: all.map(({ keyHash }) => keyHash), threshold: 2 });
    const locked: UTxO = {
      input: { txHash: byte.repeat(32), outputIndex: 0 },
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
        o.until === undefined ? [] : validity({ until: o.until }),
      ],
      { payer: payer.wallet },
    );
    return { indexer, members: all, built, ctx: { provider: indexer.provider } };
  }

  it("counts the signatures a transaction passed between members already holds", async () => {
    const { indexer, members, built, ctx } = await quorumSpend("70", 3);
    const [first, second] = members;

    const byFirst = await signAsNeeded(ctx, built.tx, [first!.wallet], { spendOwn: true });
    expect(byFirst.added).toEqual([first!.keyHash]);
    const signed = await signNeeded(ctx, byFirst.tx, [second!.wallet]);
    expect((await signedKeyHashes(signed)).sort()).toEqual(
      [first!.keyHash, second!.keyHash].sort(),
    );

    const bySecond = await signAsNeeded(ctx, byFirst.tx, [second!.wallet]);
    expect(bySecond.added).toEqual([second!.keyHash]);
    await expect(signAsNeeded(ctx, bySecond.tx, [second!.wallet])).rejects.toThrow(
      `The key ${second!.keyHash} has already signed this transaction.`,
    );
    const stranger = await walletOn(indexer, [5n]);
    await expect(signAsNeeded(ctx, built.tx, [stranger.wallet])).rejects.toBeInstanceOf(
      NothingToSignError,
    );
  }, 60_000);

  it("sends a transaction passed between members only with every signature it needs, and within its window", async () => {
    const UNTIL = 1_800_000_060_000;
    const { indexer, members, built, ctx } = await quorumSpend("71", 2, { until: UNTIL });
    const [first, second] = members;
    const byFirst = (await signAsNeeded(ctx, built.tx, [first!.wallet], { spendOwn: true })).tx;
    await expect(submitSigned(ctx, byFirst, { now: UNTIL - 60_000 })).rejects.toThrow(
      "Nothing was sent. The quorum's script still needs more signatures, from among " +
        `${second!.keyHash}.`,
    );
    const both = (await signAsNeeded(ctx, byFirst, [second!.wallet])).tx;
    await expect(submitSigned(ctx, both, { now: UNTIL })).rejects.toBeInstanceOf(TxExpiredError);
    expect(indexer.submitted).toEqual([]);
    await expect(submitSigned(ctx, both, { now: UNTIL - 1_000 })).resolves.toBe(built.txHash);
    expect(indexer.submitted).toHaveLength(1);
  }, 60_000);

  it("signs as a member alone, and pays from the signer's own outputs only when told to", async () => {
    const { indexer, members, built, ctx } = await quorumSpend("72", 3);
    const [payer, second] = members;
    const own = indexer.utxos.filter(({ output }) => output.address === payer!.address);

    const refused = await signAsNeeded(ctx, built.tx, [payer!.wallet]).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SpendsOwnFundsError);
    expect((refused as SpendsOwnFundsError).key).toBe(payer!.keyHash);
    expect((refused as SpendsOwnFundsError).refs).toEqual(
      own.map(({ input }) => `${input.txHash}#${input.outputIndex}`),
    );
    expect([(refused as SpendsOwnFundsError).collateral, (refused as SpendsOwnFundsError).unread]).toEqual([
      [],
      [],
    ]);
    expect(await signedKeyHashes(built.tx)).toEqual([]);

    expect((await signAsNeeded(ctx, built.tx, [payer!.wallet], { spendOwn: true })).added).toEqual([
      payer!.keyHash,
    ]);
    expect((await signAsNeeded(ctx, built.tx, [second!.wallet])).added).toEqual([second!.keyHash]);
  }, 60_000);

  it("asks before tx sign signs a mint or burn under a policy that is not the account's own", async () => {
    const { members, built, ctx } = await quorumSpend("76", 3);
    const second = members[1]!;
    const own = "0a".repeat(28);
    const foreign = `${"7e".repeat(28)}cafe`;
    const minting = (mint: [string, bigint][]) => {
      const tx = core.deserializeTx(built.tx).toCore();
      return core.Transaction.fromCore({ ...tx, body: { ...tx.body, mint: new Map(mint) as never } }).toCbor();
    };

    const burnsOwn = minting([[`${own}01`, -1n]]);
    const refused = await signAsNeeded(ctx, minting([[foreign, 3n], [`${own}01`, -1n]]), [second.wallet], {
      policies: [own],
    }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SpendsOwnFundsError);
    expect((refused as SpendsOwnFundsError).minted).toEqual([
      { asset: { policyId: "7e".repeat(28), assetName: "cafe" }, amount: 3n },
    ]);
    expect((refused as SpendsOwnFundsError).message).toContain(`mints 3 ${foreign}, under a policy`);
    expect((await signAsNeeded(ctx, burnsOwn, [second.wallet], { policies: [own] })).added).toEqual([second.keyHash]);
    await expect(signAsNeeded(ctx, burnsOwn, [second.wallet])).rejects.toBeInstanceOf(SpendsOwnFundsError);
  }, 60_000);

  it("refuses to sign or send a transaction marked invalid, even when told to pay", async () => {
    const { indexer, members, built, ctx } = await quorumSpend("75", 2);
    const [payer, second] = members;
    const invalid = markedInvalid(built.tx);
    await expect(signAsNeeded(ctx, invalid, [second!.wallet])).rejects.toBeInstanceOf(MarkedInvalidError);
    await expect(signAsNeeded(ctx, invalid, [payer!.wallet], { spendOwn: true })).rejects.toBeInstanceOf(
      MarkedInvalidError,
    );
    const signed = await signNeeded(ctx, invalid, [payer!.wallet, second!.wallet]);
    await expect(submitSigned(ctx, signed, { now: 1_800_000_000_000 })).rejects.toBeInstanceOf(
      MarkedInvalidError,
    );
    expect(indexer.submitted).toEqual([]);
  }, 60_000);

  it("signs the second transaction of a chain while the first is not on chain yet, once given the first", async () => {
    const { indexer, members, built, ctx } = await quorumSpend("73", 3);
    const [payer, second] = members;
    const quorum = quorumScript({ members: members.map(({ keyHash }) => keyHash), threshold: 2 });
    const locked: UTxO = {
      input: { txHash: "74".repeat(32), outputIndex: 0 },
      output: {
        address: core.scriptHashToBech32(quorum.hash, undefined, 0),
        amount: [{ unit: "lovelace", quantity: String(10n * ONE_ADA) }],
      },
    };
    indexer.utxos.push(locked);
    const builder = new TxBuilder({ network: "preprod", provider: indexer.provider });
    const next = await builder.build(
      [
        spend.native({ utxo: locked, script: quorum.cbor }),
        output({ address: ADDRESSES.vendor, value: { lovelace: 12n * ONE_ADA } }),
      ],
      { payer: payer!.wallet, after: [built] },
    );
    const change = core
      .deserializeTx(next.tx)
      .body()
      .inputs()
      .values()
      .map((input) => `${input.transactionId()}#${Number(input.index())}`)
      .filter((ref) => ref.startsWith(built.txHash));
    expect(change).toHaveLength(1);

    for (const member of [second!, payer!]) {
      const blind = await signAsNeeded(ctx, next.tx, [member.wallet]).catch((e: unknown) => e);
      expect(blind).toBeInstanceOf(SpendsOwnFundsError);
      expect((blind as SpendsOwnFundsError).unread).toEqual(change);
      expect((blind as Error).message).toContain("tx sign --after <file>");
    }
    expect((await signAsNeeded(ctx, next.tx, [second!.wallet], { known: [built.tx] })).added).toEqual([
      second!.keyHash,
    ]);
    const own = await signAsNeeded(ctx, next.tx, [payer!.wallet], { known: [built.tx] }).catch((e: unknown) => e);
    expect(own).toBeInstanceOf(SpendsOwnFundsError);
    expect([(own as SpendsOwnFundsError).refs, (own as SpendsOwnFundsError).unread]).toEqual([change, []]);
  }, 60_000);
});
