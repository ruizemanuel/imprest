import {
  core,
  deserializeAddress,
  type IFetcher,
  MeshWallet,
  output,
  spend,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type Cip30Api,
  connectWallet,
  NoCollateralError,
  NoUtxosError,
  OtherTestnetError,
  pickCollateral,
  sendFromWallet,
  signAsMember,
  signerCollateral,
  WrongNetworkError,
} from "./cip30.js";
import { MarkedInvalidError, resolvedOf } from "./describe.js";
import { quorumScript } from "./quorum.js";
import { SpendsOwnFundsError } from "./submit.js";
import { cip30Of } from "./testing/cip30.js";
import { ADA, ADDRESSES, keyAddress, markedInvalid, USDM } from "./testing/fixture.js";
import { type Ledger, offlineLedger } from "./testing/offline.js";
import { StaleAccountError } from "./txbuild.js";

const ONE_ADA = 1_000_000n;
const FUNDED_TX = "4f".repeat(32);
const BLOCK = { time: 1_800_000_000, slot: 100 };

const ada = (whole: bigint) => ({ unit: "lovelace", quantity: String(whole * ONE_ADA) });
const testUsd = { unit: USDM.policyId + USDM.assetName, quantity: "50" };

function utxo(k: number, amount: UTxO["output"]["amount"], address: string = ADDRESSES.vendor) {
  return { input: { txHash: "ab".repeat(32), outputIndex: k }, output: { address, amount } };
}

function cborOf(txHash: string, outputIndex: number, lovelace: bigint): string {
  return new core.TransactionUnspentOutput(
    new core.TransactionInput(core.TransactionId(txHash), BigInt(outputIndex)),
    new core.TransactionOutput(core.Address.fromBech32(ADDRESSES.vendor), new core.Value(lovelace)),
  ).toCbor();
}

function wallet(o: { networkId?: number; utxos?: string[] | null; asked?: string[] }): Cip30Api {
  return {
    getNetworkId: async () => {
      o.asked?.push("network");
      return o.networkId ?? 0;
    },
    getChangeAddress: async () => core.Address.fromBech32(ADDRESSES.vendor).toBytes(),
    getUtxos: async () => {
      o.asked?.push("utxos");
      return o.utxos ?? null;
    },
    signTx: async () => {
      throw new Error("not asked to sign");
    },
  };
}

function chain(o: { down?: unknown; known?: string[]; asked?: string[] } = {}) {
  const fetcher = {
    get: async () => {
      o.asked?.push("chain");
      if (o.down !== undefined) throw o.down;
      return BLOCK;
    },
    fetchUTxOs: async (txHash: string) => {
      if (!(o.known ?? []).includes(txHash)) {
        throw JSON.stringify({ data: { status_code: 404 }, headers: {}, status: 404 });
      }
      return [utxo(0, [ada(10n)])];
    },
  };
  return fetcher as unknown as IFetcher;
}

describe("a CIP-30 wallet", () => {
  it("picks a pure-ADA collateral of at least 5 ADA, and explains when there is none", () => {
    const refusal = (utxos: UTxO[]) => {
      try {
        pickCollateral(utxos);
      } catch (error) {
        return error;
      }
      return expect.unreachable("picked a collateral");
    };
    const tokensOnly = refusal([utxo(0, [ada(50n), testUsd])]);
    expect(tokensOnly).toBeInstanceOf(NoCollateralError);
    expect((tokensOnly as Error).message).toBe(
      "The wallet has no UTxO of ADA alone holding at least 5 ADA, which a script transaction " +
        "puts up as collateral and gets back unless a script fails: send 5 ADA or more to the " +
        "wallet's own address in a transaction of its own, so it lands as one output with no " +
        "tokens, and try again",
    );
    expect(refusal([utxo(1, [ada(4n)])])).toBeInstanceOf(NoCollateralError);

    const good = utxo(3, [ada(7n)]);
    const scriptHeld = utxo(4, [ada(6n)], ADDRESSES.script);
    expect(
      pickCollateral([
        utxo(0, [ada(50n), testUsd]),
        utxo(1, [ada(4n)]),
        utxo(2, [ada(20n)]),
        scriptHeld,
        good,
      ]),
    ).toBe(good);
    expect(pickCollateral([utxo(1, [ada(4n)])], 4n * ONE_ADA).input.outputIndex).toBe(1);
  });

  it("puts up the signer's own collateral first, and asks getCollateral only when getUtxos holds none", async () => {
    const key = deserializeAddress(ADDRESSES.vendor).pubKeyHash;
    const asked: string[] = [];
    const keeps = (kept: string[]) => ({
      ...wallet({}),
      getCollateral: async ({ amount }: { amount: string }) => {
        asked.push(amount);
        return kept;
      },
    });
    const elsewhere = utxo(0, [ada(6n)], keyAddress(1));
    const own = utxo(1, [ada(20n)]);
    expect(await signerCollateral(keeps([]), key, [elsewhere, own])).toBe(own);
    expect(await signerCollateral(keeps([]), key, [elsewhere])).toBe(elsewhere);
    expect(asked).toEqual([]);

    const kept = await signerCollateral(keeps([cborOf("c0".repeat(32), 3, 5n * ONE_ADA)]), key, [
      utxo(2, [ada(50n), testUsd]),
    ]);
    expect([kept.input, asked]).toEqual([{ txHash: "c0".repeat(32), outputIndex: 3 }, ["1a004c4b40"]]);
    await expect(signerCollateral(keeps([]), key, [utxo(2, [ada(4n)])])).rejects.toBeInstanceOf(
      NoCollateralError,
    );
  });

  it("reads the chain before it calls a wallet empty", async () => {
    const asked: string[] = [];
    const refused = JSON.stringify({ status: 429, data: { message: "over its request limit" } });
    await expect(connectWallet(wallet({ utxos: [], asked }), chain({ down: refused, asked }))).rejects.toBe(
      refused,
    );
    expect(asked).toEqual(["network", "chain"]);

    for (const empty of [[], null]) {
      await expect(connectWallet(wallet({ utxos: empty }), chain())).rejects.toThrow(NoUtxosError);
    }
    await expect(connectWallet(wallet({ utxos: [] }), chain())).rejects.toThrow(
      "The wallet has no UTxOs on this network: switch it to preprod and fund it from the faucet",
    );
  });

  it("refuses a mainnet wallet and one set to another testnet, and reads the key of a hex address", async () => {
    const funded = [cborOf(FUNDED_TX, 0, 20n * ONE_ADA)];
    const mainnet = connectWallet(wallet({ networkId: 1, utxos: funded }), chain());
    await expect(mainnet).rejects.toThrow(WrongNetworkError);
    await expect(mainnet).rejects.toThrow(
      "The wallet is set to mainnet, and these accounts are on preprod: switch it to preprod",
    );
    await expect(connectWallet(wallet({ utxos: funded }), chain())).rejects.toThrow(
      OtherTestnetError,
    );

    const connected = await connectWallet(wallet({ utxos: funded }), chain({ known: [FUNDED_TX] }));
    expect(connected.key).toBe(deserializeAddress(ADDRESSES.vendor).pubKeyHash);
    expect(connected.now).toBe(BLOCK.time * 1000);
    expect(connected.utxos.map(({ input }) => input)).toEqual([
      { txHash: FUNDED_TX, outputIndex: 0 },
    ]);
    expect(pickCollateral(connected.utxos).output.amount).toEqual([ada(20n)]);
  });
});

describe("a quorum member signing in a CIP-30 wallet", () => {
  async function member(ledger: Ledger) {
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: ledger.provider,
      key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    return { wallet, address, key: deserializeAddress(address).pubKeyHash };
  }

  it("signs from a wallet that holds nothing, and pays from the signer's own outputs only when told to", async () => {
    const ledger = offlineLedger();
    const [builder, other, third] = [await member(ledger), await member(ledger), await member(ledger)];
    ledger.utxos.push(utxo(0, [ada(100n)], builder.address));
    const quorum = { members: [builder.key, other.key, third.key], threshold: 2 };
    const script = quorumScript(quorum);
    const locked = {
      input: { txHash: "71".repeat(32), outputIndex: 0 },
      output: { address: core.scriptHashToBech32(script.hash, undefined, 0), amount: [ada(10n)] },
    };
    ledger.utxos.push(locked);
    const built = await new TxBuilder({ network: "preprod", provider: ledger.provider }).build(
      [
        spend.native({ utxo: locked, script: script.cbor }),
        output({ address: ADDRESSES.vendor, value: { lovelace: 12n * ONE_ADA } }),
      ],
      { payer: builder.wallet },
    );

    const resolved = ledger.utxos.map(resolvedOf);
    const own = `${"ab".repeat(32)}#0`;
    const asked = await signAsMember(cip30Of(builder.wallet), built.tx, quorum, { resolved }).catch(
      (e: unknown) => e,
    );
    expect(asked).toBeInstanceOf(SpendsOwnFundsError);
    expect((asked as SpendsOwnFundsError).refs).toEqual([own]);
    expect((asked as SpendsOwnFundsError).unread).toEqual([]);
    const fee = core.deserializeTx(built.tx).body().fee();
    expect((asked as SpendsOwnFundsError).leaves).toEqual([
      { asset: { policyId: "", assetName: "" }, amount: 2n * ONE_ADA + fee },
    ]);

    const blind = await signAsMember(cip30Of(other.wallet), built.tx, quorum).catch((e: unknown) => e);
    expect(blind).toBeInstanceOf(SpendsOwnFundsError);
    expect((blind as SpendsOwnFundsError).refs).toEqual([]);
    expect([...(blind as SpendsOwnFundsError).unread].sort()).toEqual([own, `${"71".repeat(32)}#0`].sort());
    await expect(signAsMember(cip30Of(other.wallet), built.tx, quorum, { resolved })).resolves.toMatchObject({
      key: other.key,
    });
    await expect(
      signAsMember(cip30Of(builder.wallet), built.tx, quorum, { spendOwn: true }),
    ).resolves.toMatchObject({ key: builder.key });
    await expect(
      signAsMember(cip30Of(other.wallet), markedInvalid(built.tx), quorum, { resolved, spendOwn: true }),
    ).rejects.toBeInstanceOf(MarkedInvalidError);

    const declined = { ...cip30Of(third.wallet), signTx: async () => "a0" };
    await expect(signAsMember(declined, built.tx, quorum, { resolved })).rejects.toThrow(
      `The wallet did not sign with the key ${third.key}, so the transaction still lacks its signature`,
    );
  });

  type Body = ReturnType<core.Transaction["toCore"]>["body"];

  async function proposal() {
    const ledger = offlineLedger();
    const [builder, signer, third] = [await member(ledger), await member(ledger), await member(ledger)];
    ledger.utxos.push(utxo(0, [ada(100n)], builder.address));
    const quorum = { members: [builder.key, signer.key, third.key], threshold: 2 };
    const script = quorumScript(quorum);
    const locked = {
      input: { txHash: "71".repeat(32), outputIndex: 0 },
      output: { address: core.scriptHashToBech32(script.hash, undefined, 0), amount: [ada(10n)] },
    };
    ledger.utxos.push(locked);
    const built = await new TxBuilder({ network: "preprod", provider: ledger.provider }).build(
      [
        spend.native({ utxo: locked, script: script.cbor }),
        output({ address: ADDRESSES.vendor, value: { lovelace: 12n * ONE_ADA } }),
      ],
      { payer: builder.wallet },
    );
    const edited = (change: (body: Body) => Body) => {
      const tx = core.deserializeTx(built.tx).toCore();
      return core.Transaction.fromCore({ ...tx, body: change(tx.body) }).toCbor();
    };
    const asked = async (api: Cip30Api, tx: string) => {
      const refused = await signAsMember(api, tx, quorum, { resolved: ledger.utxos.map(resolvedOf) }).catch(
        (e: unknown) => e,
      );
      expect(refused).toBeInstanceOf(SpendsOwnFundsError);
      return refused as SpendsOwnFundsError;
    };
    return { ledger, signer, third, quorum, edited, asked };
  }

  it("asks before it signs for the member's own reward account or stake key, which a wallet signing with every key would authorize", async () => {
    const { ledger, signer, third, quorum, edited, asked } = await proposal();
    const rewardAddress = (await signer.wallet.getRewardAddresses())[0]!;
    const stake = deserializeAddress(signer.address).stakeCredentialHash;
    const withdraws = edited((body) => ({
      ...body,
      withdrawals: [{ stakeAddress: rewardAddress as never, quantity: 7n * ONE_ADA }],
    }));
    const unregisters = edited((body) => ({
      ...body,
      certificates: [
        {
          __typename: "UnRegistrationCertificate",
          stakeCredential: { type: core.CredentialType.KeyHash, hash: stake as never },
          deposit: 2n * ONE_ADA,
        } as never,
      ],
    }));
    const resolved = ledger.utxos.map(resolvedOf);

    const withdrawal = await asked(cip30Of(signer.wallet), withdraws);
    expect([withdrawal.refs, withdrawal.collateral, withdrawal.unread]).toEqual([[], [], []]);
    expect([withdrawal.withdrawals, withdrawal.certificates, withdrawal.keysUnconfirmed]).toEqual([
      [{ rewardAddress, amount: 7n * ONE_ADA }],
      [],
      false,
    ]);
    expect(withdrawal.message).toContain(
      `withdraws 7 ADA from ${rewardAddress}, a reward account of a key of the signing wallet`,
    );
    expect((await asked(cip30Of(signer.wallet), unregisters)).certificates).toEqual([
      `unregister the staking credential ${stake}`,
    ]);

    for (const tx of [withdraws, unregisters]) {
      await expect(signAsMember(cip30Of(third.wallet), tx, quorum, { resolved })).resolves.toMatchObject({
        key: third.key,
      });
      const unlisted = await asked({ ...cip30Of(third.wallet), getRewardAddresses: undefined }, tx);
      expect(unlisted.keysUnconfirmed).toBe(true);
    }
    expect((await asked({ ...cip30Of(third.wallet), getRewardAddresses: undefined }, withdraws)).message).toContain(
      `withdraws 7 ADA from ${rewardAddress}, a reward account the signing wallet may hold a key for`,
    );
    await expect(
      signAsMember(cip30Of(signer.wallet), withdraws, quorum, { resolved, spendOwn: true }),
    ).resolves.toMatchObject({ key: signer.key });
  });

  it("asks before it signs a vote cast by any key, since CIP-30 lists none of the keys that vote", async () => {
    const { ledger, signer, quorum, edited, asked } = await proposal();
    const action = { id: "ac".repeat(32), actionIndex: 0 };
    const casting = (__typename: string, type: number, hash: string) =>
      edited((body) => ({
        ...body,
        votingProcedures: [
          {
            voter: { __typename, credential: { type, hash } },
            votes: [{ actionId: action, votingProcedure: { vote: 0, anchor: null } }],
          },
        ] as never,
      }));
    const dRep = "d1".repeat(28);
    const vote = `the DRep ${dRep} votes no on the governance action ${action.id}#0`;

    const refused = await asked(cip30Of(signer.wallet), casting("dRepKeyHash", core.CredentialType.KeyHash, dRep));
    expect([refused.votes, refused.keysUnconfirmed]).toEqual([[vote], true]);
    expect(refused.message).toContain(`casts the vote "${vote}", with a key the signing wallet may hold`);
    const byScript = casting("dRepScriptHash", core.CredentialType.ScriptHash, dRep);
    await expect(
      signAsMember(cip30Of(signer.wallet), byScript, quorum, { resolved: ledger.utxos.map(resolvedOf) }),
    ).resolves.toMatchObject({ key: signer.key });
  });

  it("asks before it signs a mint or burn under a policy that is not the account's own, which a key of the wallet could authorize", async () => {
    const { ledger, signer, quorum, edited } = await proposal();
    const own = "0a".repeat(28);
    const foreign = `${"7e".repeat(28)}cafe`;
    const minting = (mint: [string, bigint][]) => edited((body) => ({ ...body, mint: new Map(mint) as never }));
    const resolved = ledger.utxos.map(resolvedOf);
    const signing = (tx: string, policies?: string[]) =>
      signAsMember(cip30Of(signer.wallet), tx, quorum, { resolved, ...(policies ? { policies } : {}) });

    const refused = await signing(minting([[foreign, 5n], [`${own}01`, -1n]]), [own]).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(SpendsOwnFundsError);
    expect((refused as SpendsOwnFundsError).minted).toEqual([
      { asset: { policyId: "7e".repeat(28), assetName: "cafe" }, amount: 5n },
    ]);
    expect((refused as SpendsOwnFundsError).message).toContain(
      `mints 5 ${foreign}, under a policy that is not the account's own, which a key the signing wallet ` +
        "may hold could authorize",
    );
    await expect(signing(minting([[`${own}01`, -1n]]), [own])).resolves.toMatchObject({ key: signer.key });
    await expect(signing(minting([[`${own}01`, -1n]]))).rejects.toBeInstanceOf(SpendsOwnFundsError);
  });

  it("counts an output at any of the wallet's addresses as the member's, and the collateral it keeps out of getUtxos", async () => {
    const { ledger, signer, quorum, edited, asked } = await proposal();
    const elsewhere = keyAddress(1);
    const away = "e1".repeat(32);
    ledger.utxos.push({ input: { txHash: away, outputIndex: 0 }, output: { address: elsewhere, amount: [ada(20n)] } });
    const spendsElsewhere = edited((body) => ({
      ...body,
      inputs: [...body.inputs, { txId: away as never, index: 0 }],
      outputs: [...body.outputs, { address: elsewhere as never, value: { coins: 15n * ONE_ADA } }],
    }));
    const hex = (address: string) => core.Address.fromBech32(address).toBytes();
    const listsBoth = {
      ...cip30Of(signer.wallet),
      getUsedAddresses: async () => [hex(signer.address), hex(elsewhere)],
    };
    const resolved = ledger.utxos.map(resolvedOf);

    const spent = await asked(listsBoth, spendsElsewhere);
    expect([spent.refs, spent.leaves]).toEqual([[`${away}#0`], [{ asset: ADA, amount: 5n * ONE_ADA }]]);
    await expect(
      signAsMember(cip30Of(signer.wallet), spendsElsewhere, quorum, { resolved }),
    ).resolves.toMatchObject({ key: signer.key });

    const kept = `${"c0".repeat(32)}#3`;
    const pledges = edited((body) => ({ ...body, collaterals: [{ txId: "c0".repeat(32) as never, index: 3 }] }));
    const amounts: string[] = [];
    const getCollateral = async ({ amount }: { amount: string }) => {
      amounts.push(amount);
      return [cborOf("c0".repeat(32), 3, 6n * ONE_ADA)];
    };
    for (const api of [
      { ...cip30Of(signer.wallet), getCollateral },
      { ...cip30Of(signer.wallet), experimental: { getCollateral } },
    ]) {
      const pledged = await asked(api, pledges);
      expect([pledged.collateral, pledged.unread]).toEqual([[kept], []]);
      expect(pledged.atRisk).toEqual([{ asset: ADA, amount: 6n * ONE_ADA }]);
    }
    expect(amounts).toEqual(["1a004c4b40", "1a004c4b40"]);
    const refusing = { ...cip30Of(signer.wallet), getCollateral: () => Promise.reject(new Error("no collateral")) };
    const unread = await asked(refusing, pledges);
    expect([unread.collateral, unread.unread]).toEqual([[], [kept]]);
  });

  it("asks the wallet for the collateral it keeps aside only for a pledged input it neither lists nor was given read", async () => {
    const { ledger, signer, quorum, edited, asked } = await proposal();
    const amounts: string[] = [];
    const api = {
      ...cip30Of(signer.wallet),
      getUtxos: async () => [cborOf("c2".repeat(32), 0, 6n * ONE_ADA)],
      getCollateral: async ({ amount }: { amount: string }) => {
        amounts.push(amount);
        return [];
      },
    };
    const pledging = (txHash: string) =>
      edited((body) => ({ ...body, collaterals: [{ txId: txHash as never, index: 0 }] }));
    ledger.utxos.push({
      input: { txHash: "c1".repeat(32), outputIndex: 0 },
      output: { address: keyAddress(1), amount: [ada(6n)] },
    });
    const resolved = ledger.utxos.map(resolvedOf);

    await expect(signAsMember(api, edited((body) => body), quorum, { resolved })).resolves.toMatchObject({
      key: signer.key,
    });
    await expect(signAsMember(api, pledging("c1".repeat(32)), quorum, { resolved })).resolves.toMatchObject({
      key: signer.key,
    });
    expect((await asked(api, pledging("c2".repeat(32)))).collateral).toEqual([`${"c2".repeat(32)}#0`]);
    expect(amounts).toEqual([]);

    expect((await asked(api, pledging("c3".repeat(32)))).unread).toEqual([`${"c3".repeat(32)}#0`]);
    expect(amounts).toEqual(["1a004c4b40"]);
  });
});

describe("a transaction sent from a CIP-30 wallet", () => {
  it("is checked against the chain before the wallet signs it, so the wallet never signs one already stale", async () => {
    const ledger = offlineLedger();
    const payer = new MeshWallet({
      networkId: 0,
      fetcher: ledger.provider,
      key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
    });
    await payer.init();
    const address = await payer.getChangeAddress();
    ledger.utxos.push(utxo(0, [ada(100n)], address));
    const built = await new TxBuilder({ network: "preprod", provider: ledger.provider }).build(
      [output({ address: ADDRESSES.vendor, value: { lovelace: 2n * ONE_ADA } })],
      { payer },
    );
    ledger.spent.add(`${"ab".repeat(32)}#0`);
    let asked = 0;
    const api = {
      ...cip30Of(payer),
      signTx: async () => {
        asked += 1;
        throw new Error("signed");
      },
    };

    const stale = sendFromWallet({ provider: ledger.provider }, api, built.tx, {
      signer: deserializeAddress(address).pubKeyHash,
    });
    await expect(stale).rejects.toBeInstanceOf(StaleAccountError);
    expect([asked, ledger.submitted]).toEqual([0, []]);
  });
});
