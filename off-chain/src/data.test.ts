import {
  settingsDatumToData,
  type VestingDatum,
  vestingDatumToData,
  walletConfigToData,
  walletDatumToData,
} from "@contracts-library/meshjs";
import { type Data, deserializeDatum, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type AssetAmount,
  budgetParamsToData,
  canonicalAmounts,
  dataFromJson,
  depositParamsToData,
  EMPTY_STATE,
  type PlutusJson,
  policyConfigFromJson,
  policyConfigToData,
  policyStateFromJson,
  policyStateToData,
  settingsDatumFromCbor,
  vestingDatumFromCbor,
  walletConfigFromJson,
  walletDatumFromCbor,
} from "./data.js";
import {
  ADA,
  ADDRESSES,
  BUDGET_HASH,
  busyState,
  DEPOSIT_HASH,
  fixtureConfig,
  fixtureDepositParams,
  fixtureParams,
  fixtureState,
  AIKEN_CBOR,
  MAINNET_ADDRESSES,
  NEXT_APPLY,
  USDM,
} from "./testing/fixture.js";

const cbor = (data: Data) => serializeData(data);
const json = (hex: string) => deserializeDatum<PlutusJson>(hex);
const amount = (asset: { policyId: string; assetName: string }, quantity: bigint): AssetAmount => ({
  asset,
  amount: quantity,
});

describe("policy config", () => {
  it("round-trips the fixture config", () => {
    const config = fixtureConfig();
    expect(policyConfigFromJson(json(cbor(policyConfigToData(config))), 0)).toEqual(config);
  });

  it("encodes the fixture config to the CBOR Aiken produces", () => {
    expect(cbor(policyConfigToData(fixtureConfig()))).toBe(AIKEN_CBOR.config);
  });

  it("reads the CBOR Aiken produces", () => {
    expect(policyConfigFromJson(json(AIKEN_CBOR.config), 0)).toEqual(fixtureConfig());
  });

  it("decodes the payees to bech32 for the network it is given", () => {
    const { payees } = policyConfigFromJson(json(AIKEN_CBOR.config), 1);
    expect(payees).toEqual([MAINNET_ADDRESSES.vendor, MAINNET_ADDRESSES.contractor]);
  });

  it("keeps the order of the budgets as given", () => {
    const reversed = { ...fixtureConfig(), budgets: fixtureConfig().budgets.reverse() };
    const data = cbor(policyConfigToData(reversed));
    expect(data).not.toBe(AIKEN_CBOR.config);
    expect(policyConfigFromJson(json(data), 0)).toEqual(reversed);
  });

  it("rejects an asset listed twice instead of dropping one entry", () => {
    const twice = { ...fixtureConfig(), budgets: [amount(ADA, 1n), amount(ADA, 2n)] };
    expect(() => policyConfigToData(twice)).toThrow(/twice/);
  });

  it("rejects a payee that is not an address", () => {
    const bad = { ...fixtureConfig(), payees: ["not-an-address"] };
    expect(() => policyConfigToData(bad)).toThrow();
  });

  it("rejects JSON that is not a PolicyConfig", () => {
    expect(() => policyConfigFromJson({ constructor: 1, fields: [] }, 0)).toThrow(/PolicyConfig/);
    expect(() => policyConfigFromJson(json(AIKEN_CBOR.state), 0)).toThrow(/PolicyConfig/);
  });
});

describe("policy state", () => {
  it("round-trips the empty and the busy state", () => {
    for (const state of [fixtureState(), busyState(), EMPTY_STATE]) {
      expect(policyStateFromJson(json(cbor(policyStateToData(state))))).toEqual(state);
    }
  });

  it("encodes states to the CBOR Aiken produces", () => {
    expect(cbor(policyStateToData(fixtureState()))).toBe(AIKEN_CBOR.state);
    expect(cbor(policyStateToData(busyState()))).toBe(AIKEN_CBOR.busyState);
    expect(cbor(policyStateToData(EMPTY_STATE))).toBe(AIKEN_CBOR.emptyState);
  });

  it("reads the CBOR Aiken produces", () => {
    expect(policyStateFromJson(json(AIKEN_CBOR.state))).toEqual(fixtureState());
    expect(policyStateFromJson(json(AIKEN_CBOR.busyState))).toEqual(busyState());
  });

  it("starts at period 0 with nothing spent or owed", () => {
    expect(EMPTY_STATE).toEqual({ period: 0, spent: [], owed: [] });
  });

  it("EMPTY_STATE cannot be changed, so no caller can corrupt it for the others", () => {
    const open = EMPTY_STATE as unknown as { period: number; spent: AssetAmount[]; owed: AssetAmount[] };
    expect(() => open.spent.push(amount(ADA, 1n))).toThrow(TypeError);
    expect(() => open.owed.push(amount(ADA, 1n))).toThrow(TypeError);
    expect(() => {
      open.period = 1;
    }).toThrow(TypeError);
    expect(() => {
      open.spent = [];
    }).toThrow(TypeError);
    expect(EMPTY_STATE).toEqual({ period: 0, spent: [], owed: [] });
    expect(cbor(policyStateToData(EMPTY_STATE))).toBe(AIKEN_CBOR.emptyState);
  });

  it("rejects JSON that is not a PolicyState", () => {
    expect(() => policyStateFromJson(json(AIKEN_CBOR.config))).toThrow(/PolicyState/);
    expect(() => policyStateFromJson({ int: 1n })).toThrow(/PolicyState/);
  });
});

describe("budget and deposit params", () => {
  it("encodes the budget params to the CBOR Aiken produces", () => {
    expect(cbor(budgetParamsToData(fixtureParams()))).toBe(AIKEN_CBOR.params);
  });

  it("encodes the deposit params to the CBOR Aiken produces", () => {
    expect(cbor(depositParamsToData(fixtureDepositParams()))).toBe(AIKEN_CBOR.depositParams);
  });

  it("rejects a fee that is not a whole number of basis points", () => {
    expect(() => budgetParamsToData({ ...fixtureParams(), feeBps: 20.5 })).toThrow(/feeBps/);
  });

  it("rejects a hash that is not 28 bytes of lowercase hex", () => {
    expect(() => budgetParamsToData({ ...fixtureParams(), vestingHash: "A3".repeat(28) })).toThrow(
      /vestingHash/,
    );
    expect(() => budgetParamsToData({ ...fixtureParams(), vestingHash: "a3" })).toThrow(
      /vestingHash/,
    );
  });
});

describe("addresses", () => {
  function roundTrip(address: string, networkId: 0 | 1) {
    const config = { ...fixtureConfig(), payees: [address] };
    return policyConfigFromJson(json(cbor(policyConfigToData(config))), networkId).payees;
  }

  it("round-trips a base address with a stake key", () => {
    expect(roundTrip(ADDRESSES.contractor, 0)).toEqual([ADDRESSES.contractor]);
    expect(roundTrip(MAINNET_ADDRESSES.contractor, 1)).toEqual([MAINNET_ADDRESSES.contractor]);
  });

  it("round-trips an enterprise address", () => {
    expect(roundTrip(ADDRESSES.vendor, 0)).toEqual([ADDRESSES.vendor]);
    expect(roundTrip(MAINNET_ADDRESSES.vendor, 1)).toEqual([MAINNET_ADDRESSES.vendor]);
  });

  it("round-trips a script address, with and without a stake script", () => {
    expect(roundTrip(ADDRESSES.script, 0)).toEqual([ADDRESSES.script]);
    expect(roundTrip(MAINNET_ADDRESSES.script, 1)).toEqual([MAINNET_ADDRESSES.script]);
    expect(roundTrip(ADDRESSES.scriptWithStake, 0)).toEqual([ADDRESSES.scriptWithStake]);
    expect(roundTrip(ADDRESSES.keyWithScriptStake, 0)).toEqual([ADDRESSES.keyWithScriptStake]);
  });

  it("encodes a script payment credential as Script and a key as VerificationKey", () => {
    const payment = (address: string): number => {
      const config = { ...fixtureConfig(), payees: [address] };
      const root = deserializeDatum(cbor(policyConfigToData(config)));
      return Number(root.fields[1].list[0].fields[0].constructor);
    };
    expect(payment(ADDRESSES.vendor)).toBe(0);
    expect(payment(ADDRESSES.script)).toBe(1);
  });

  it("rejects a pointer address when encoding a payee or the fee address", () => {
    expect(() => policyConfigToData({ ...fixtureConfig(), payees: [ADDRESSES.pointer] })).toThrow(
      /pointer/,
    );
    expect(() => budgetParamsToData({ ...fixtureParams(), feeAddress: ADDRESSES.pointer })).toThrow(
      /pointer/,
    );
  });

  it("rejects a reward address, which no validator can pay as a payee", () => {
    expect(() => policyConfigToData({ ...fixtureConfig(), payees: [ADDRESSES.reward] })).toThrow(
      /base or enterprise/,
    );
    expect(() => budgetParamsToData({ ...fixtureParams(), feeAddress: ADDRESSES.reward })).toThrow(
      /base or enterprise/,
    );
  });

  it("rejects a pointer stake credential when decoding", () => {
    const root = json(AIKEN_CBOR.config);
    if (!("fields" in root)) throw new Error("unexpected shape");
    const pointer: PlutusJson = {
      constructor: 0,
      fields: [
        { constructor: 0, fields: [{ bytes: "b1".repeat(28) }] },
        {
          constructor: 0,
          fields: [
            { constructor: 1, fields: [{ int: 2498243n }, { int: 27n }, { int: 3n }] },
          ],
        },
      ],
    };
    const withPointer: PlutusJson = {
      constructor: 0,
      fields: [root.fields[0]!, { list: [pointer] }, ...root.fields.slice(2)],
    };
    expect(() => policyConfigFromJson(withPointer, 0)).toThrow(/pointer/);
  });

  it("does not put the network in the data", () => {
    const test = cbor(policyConfigToData({ ...fixtureConfig(), payees: [ADDRESSES.vendor] }));
    const main = cbor(policyConfigToData({ ...fixtureConfig(), payees: [MAINNET_ADDRESSES.vendor] }));
    expect(test).toBe(main);
  });
});

describe("canonicalAmounts", () => {
  it("canonicalAmounts orders ADA first and drops zeros", () => {
    const other = { policyId: "00".repeat(28), assetName: "ff" };
    const result = canonicalAmounts([
      amount(USDM, 5n),
      amount(other, 0n),
      amount(ADA, 3n),
      amount(USDM, 0n),
    ]);
    expect(result).toEqual([amount(ADA, 3n), amount(USDM, 5n)]);
  });

  it("orders the names of one policy as bytes: a, ab, b", () => {
    const named = (assetName: string) => amount({ policyId: USDM.policyId, assetName }, 1n);
    const a = named("61");
    const ab = named("6162");
    const b = named("62");
    expect(canonicalAmounts([b, ab, a])).toEqual([a, ab, b]);
    expect(canonicalAmounts([ab, b, a])).toEqual([a, ab, b]);
  });

  it("orders by policy before name", () => {
    const low = amount({ policyId: "01".repeat(28), assetName: "00" }, 1n);
    const high = amount({ policyId: "02".repeat(28), assetName: "" }, 1n);
    expect(canonicalAmounts([high, low])).toEqual([low, high]);
  });

  it("puts the empty name before any other name of its policy", () => {
    const empty = amount({ policyId: USDM.policyId, assetName: "" }, 1n);
    const named = amount(USDM, 1n);
    expect(canonicalAmounts([named, empty])).toEqual([empty, named]);
  });

  it("merges repeated assets by summing them", () => {
    expect(canonicalAmounts([amount(ADA, 2n), amount(USDM, 1n), amount(ADA, 3n)])).toEqual([
      amount(ADA, 5n),
      amount(USDM, 1n),
    ]);
    expect(canonicalAmounts([amount(ADA, 5n), amount(ADA, -5n)])).toEqual([]);
  });

  it("rejects a negative total, which the validator's add_amount would fail on", () => {
    expect(() => canonicalAmounts([amount(ADA, 2n), amount(ADA, -3n)])).toThrow(/negative/);
    expect(() => canonicalAmounts([amount(ADA, -1n)])).toThrow(/negative/);
  });

  it("rejects hex that is uppercase or of odd length", () => {
    const upper = { policyId: USDM.policyId, assetName: "5553444D" };
    expect(() => canonicalAmounts([amount(upper, 1n)])).toThrow(/lowercase hex/);
    expect(() => canonicalAmounts([amount({ ...USDM, assetName: "abc" }, 1n)])).toThrow(
      /lowercase hex/,
    );
    expect(() => canonicalAmounts([amount({ policyId: "c0", assetName: "" }, 1n)])).toThrow(
      /policy/,
    );
  });

  it("does not change its input", () => {
    const input = [amount(USDM, 5n), amount(ADA, 3n)];
    canonicalAmounts(input);
    expect(input).toEqual([amount(USDM, 5n), amount(ADA, 3n)]);
  });

  it("gives the order Aiken's add_amount keeps for the fixture maps", () => {
    const shuffled = [...busyState().owed].reverse();
    expect(canonicalAmounts(shuffled)).toEqual(busyState().owed);
  });
});

describe("walletDatumFromCbor", () => {
  it("reads the wallet datum Aiken serializes", () => {
    const datum = walletDatumFromCbor(AIKEN_CBOR.walletDatum);
    expect(datum.spenders.map((s) => s.scriptHash)).toEqual([BUDGET_HASH]);
    expect(policyStateFromJson(datum.spenders[0]!.data)).toEqual(busyState());
    expect(datum.depositors).toEqual([{ scriptHash: DEPOSIT_HASH, data: { int: 0n } }]);
  });

  it("reads what the library writes, and the library writes what Aiken does", () => {
    const written = cbor(
      walletDatumToData({
        spenders: [{ scriptHash: BUDGET_HASH, data: policyStateToData(busyState()) }],
        depositors: [{ scriptHash: DEPOSIT_HASH, data: 0 }],
      }),
    );
    expect(written).toBe(AIKEN_CBOR.walletDatum);
    expect(walletDatumFromCbor(written)).toEqual(walletDatumFromCbor(AIKEN_CBOR.walletDatum));
  });

  it("reads an empty wallet datum", () => {
    const empty = cbor(walletDatumToData({ spenders: [], depositors: [] }));
    expect(walletDatumFromCbor(empty)).toEqual({ spenders: [], depositors: [] });
  });

  it("rejects a datum that is not a wallet datum", () => {
    expect(() => walletDatumFromCbor(AIKEN_CBOR.state)).toThrow(/wallet datum/);
  });
});

describe("walletConfigFromJson", () => {
  it("reads the WalletConfig the library writes", () => {
    const config = { members: ["b1".repeat(28), "b2".repeat(28)], threshold: 2 };
    expect(walletConfigFromJson(json(cbor(walletConfigToData(config))))).toEqual(config);
  });

  it("rejects data that is not a WalletConfig", () => {
    expect(() => walletConfigFromJson(json(cbor(policyStateToData(EMPTY_STATE))))).toThrow(
      /WalletConfig/,
    );
  });
});

describe("settingsDatumFromCbor", () => {
  it("reads a settings datum with a pending proposal", () => {
    const datum = settingsDatumFromCbor(AIKEN_CBOR.pendingSettings);
    expect(datum.nextApply).toBe(NEXT_APPLY);
    expect(policyConfigFromJson(datum.current, 0)).toEqual(fixtureConfig());
    expect(policyConfigFromJson(datum.next!, 0)).toEqual(fixtureConfig());
  });

  it("reads a settings datum with no proposal", () => {
    const datum = settingsDatumFromCbor(AIKEN_CBOR.idleSettings);
    expect(datum.next).toBeNull();
    expect(datum.nextApply).toBeNull();
    expect(policyConfigFromJson(datum.current, 0)).toEqual(fixtureConfig());
  });

  it("reads what the library writes, and the library writes what Aiken does", () => {
    const current = policyConfigToData(fixtureConfig());
    const idle = cbor(settingsDatumToData({ current, next: null, nextApply: null }));
    const pending = cbor(settingsDatumToData({ current, next: current, nextApply: NEXT_APPLY }));
    expect(idle).toBe(AIKEN_CBOR.idleSettings);
    expect(pending).toBe(AIKEN_CBOR.pendingSettings);
  });

  it("rejects a datum that is not a settings datum", () => {
    expect(() => settingsDatumFromCbor(AIKEN_CBOR.state)).toThrow(/settings datum/);
  });
});

describe("dataFromJson", () => {
  it("gives back the data a datum was read from, whatever its type", () => {
    for (const hex of Object.values(AIKEN_CBOR)) {
      expect(cbor(dataFromJson(json(hex)))).toBe(hex);
    }
    const large = { constructor: 9n, fields: [{ int: 2n ** 70n }, { bytes: "" }, { list: [] }] };
    expect(json(cbor(dataFromJson(large)))).toEqual(large);
  });
});

describe("vestingDatumFromCbor", () => {
  const datum: VestingDatum = {
    beneficiary: { kind: "key", hash: "d1".repeat(28) },
    locker: { kind: "script", hash: "a4".repeat(28) },
    vesting: [
      { policyId: "", assetName: "", total: 10_000_000n },
      { policyId: USDM.policyId, assetName: USDM.assetName, total: 1_000n },
    ],
    startTime: 1_800_000_000_000,
    endTime: 1_800_000_080_000,
    recoveryTime: 1_800_000_110_000,
  };

  it("reads what the library writes", () => {
    expect(vestingDatumFromCbor(cbor(vestingDatumToData(datum)))).toEqual(datum);
  });

  it("rejects a datum that is not a vesting datum", () => {
    expect(() => vestingDatumFromCbor(AIKEN_CBOR.state)).toThrow(/vesting datum/);
  });
});
