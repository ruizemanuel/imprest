import { describe, expect, it } from "vitest";

import type { CreateAccountInput } from "./account.js";
import {
  createInputFromJson,
  createInputToJson,
  policyConfigFromText,
  policyConfigToText,
} from "./inputs.js";
import { ADA, ADDRESSES, fixtureConfig, MAINNET_ADDRESSES, USDM } from "./testing/fixture.js";

const USDM_UNIT = USDM.policyId + USDM.assetName;

function input(): CreateAccountInput {
  return {
    quorum: { members: ["a1", "a2", "a3"].map((byte) => byte.repeat(28)), threshold: 2 },
    hotKey: "f1".repeat(28),
    config: fixtureConfig(),
    interval: 86_400_000,
    feeBps: 20,
    feeAddress: ADDRESSES.fee,
    settleThresholds: [
      { asset: ADA, amount: 1_000_000n },
      { asset: USDM, amount: 5n },
    ],
    settleMinLovelace: 2_000_000n,
    initialFunds: [{ asset: ADA, amount: 2n ** 64n - 1n }],
  };
}

type Json = Record<string, any>;

const edited = (change: (json: Json) => void): string => {
  const json = JSON.parse(createInputToJson(input())) as Json;
  change(json);
  return JSON.stringify(json);
};

describe("the create input file", () => {
  it("reads a create input and writes it back the same", () => {
    const text = createInputToJson(input());
    expect(createInputFromJson(text, 0)).toEqual(input());
    expect(createInputToJson(createInputFromJson(text, 0))).toBe(text);

    const json = JSON.parse(text) as Json;
    expect(Object.keys(json)).toEqual([
      "quorum",
      "hotKey",
      "config",
      "interval",
      "feeBps",
      "feeAddress",
      "settleThresholds",
      "settleMinLovelace",
      "initialFunds",
    ]);
    expect(json.config.budgets).toEqual([
      { unit: "lovelace", amount: "100000000" },
      { unit: USDM_UNIT, amount: "500000000" },
    ]);
    expect(json.config.payroll.employees).toEqual([{ kind: "key", hash: "d1".repeat(28) }]);
    expect(json.config.maxTxFee).toBe("1000000");
    expect(json.settleMinLovelace).toBe("2000000");
    expect(json.initialFunds).toEqual([{ unit: "lovelace", amount: "18446744073709551615" }]);

    const written = JSON.stringify(JSON.parse(text));
    expect(createInputFromJson(written, 0)).toEqual(input());
  });

  it("refuses a create input with an unknown field, a number amount or an address on another network", () => {
    const refused: [(json: Json) => unknown, RegExp][] = [
      [(j) => (j.note = "x"), /note is not a field of a create input/],
      [(j) => (j.config.payroll.note = "x"), /config\.payroll\.note is not a field/],
      [(j) => delete j.hotKey, /hotKey is missing/],
      [(j) => (j.config.maxTxFee = 1_000_000), /config\.maxTxFee must be a decimal string/],
      [(j) => (j.initialFunds[0].amount = 5), /initialFunds\[0\]\.amount must be a decimal string/],
      [
        (j) => (j.feeAddress = MAINNET_ADDRESSES.vendor),
        /feeAddress is on network 1, but the account is on network 0/,
      ],
      [
        (j) => (j.config.payees[0] = MAINNET_ADDRESSES.vendor),
        /config\.payees\[0\] is on network 1/,
      ],
      [(j) => (j.config.budgets[1].unit = "c0c0"), /config\.budgets\[1\]\.unit must be "lovelace"/],
      [(j) => (j.config.budgets[1].unit = USDM_UNIT + "0"), /config\.budgets\[1\]\.unit/],
      [(j) => (j.config.budgets[0].asset = {}), /config\.budgets\[0\]\.asset is not a field/],
      [(j) => (j.quorum.threshold = 4), /quorum\.threshold/],
      [(j) => (j.config.payroll.employees[0].kind = "native"), /employees\[0\]\.kind/],
      [(j) => (j.interval = "86400000"), /interval must be a whole number/],
    ];
    for (const [change, message] of refused) {
      expect(() => createInputFromJson(edited(change), 0)).toThrow(message);
    }
    expect(() => createInputFromJson("{", 0)).toThrow(/not valid JSON/);
    expect(() => createInputFromJson("[]", 0)).toThrow(/The create input must be a JSON object/);
  });

  it("never repeats a seed phrase given in place of the input", () => {
    const phrase = "abandon ability able about above absent absorb abstract absurd abuse access";
    expect(() => createInputFromJson(phrase, 0)).toThrow(/^The create input is not valid JSON$/);
  });
});

describe("the policy file", () => {
  it("reads a policy written by hand and writes it back the same", () => {
    const text = `{
      "budgets": [
        { "unit": "lovelace", "amount": "50000000" },
        { "unit": "${USDM_UNIT}", "amount": "100" }
      ],
      "payees": ["${ADDRESSES.vendor}"],
      "payroll": {
        "employees": [{ "kind": "key", "hash": "${"d1".repeat(28)}" }],
        "minDuration": 600000,
        "maxDuration": 86400000,
        "startMargin": 600000,
        "recoveryGrace": 3600000
      },
      "maxTxFee": "2000000",
      "funders": ["${"e1".repeat(28)}"]
    }`;
    const config = policyConfigFromText(text, 0);
    expect(config).toEqual({
      budgets: [
        { asset: ADA, amount: 50_000_000n },
        { asset: USDM, amount: 100n },
      ],
      payees: [ADDRESSES.vendor],
      payroll: {
        employees: [{ kind: "key", hash: "d1".repeat(28) }],
        minDuration: 600_000,
        maxDuration: 86_400_000,
        startMargin: 600_000,
        recoveryGrace: 3_600_000,
      },
      maxTxFee: 2_000_000n,
      funders: ["e1".repeat(28)],
    });
    expect(policyConfigFromText(policyConfigToText(config), 0)).toEqual(config);
    expect(() => policyConfigFromText(text.replace('"funders"', '"funder"'), 0)).toThrow(
      /^funders is missing$/,
    );
    expect(() => policyConfigFromText(text.replace('"payees"', '"note": 1, "payees"'), 0)).toThrow(
      /^note is not a field of a policy$/,
    );
    expect(() => policyConfigFromText(text, 1)).toThrow(/payees\[0\] is on network 0/);
  });
});
