import { core, deserializeAddress, type IFetcher, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type Cip30Api,
  connectWallet,
  NoCollateralError,
  NoUtxosError,
  OtherTestnetError,
  pickCollateral,
  WrongNetworkError,
} from "./cip30.js";
import { ADDRESSES, USDM } from "./testing/fixture.js";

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
