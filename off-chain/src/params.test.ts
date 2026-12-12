import { core } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { BudgetParams } from "./data.js";
import {
  assertParamsValid,
  MAX_FEE_BPS,
  MAX_SETTLE_MIN_LOVELACE,
  type ParamsField,
  ParamsInvalidError,
} from "./params.js";
import { ADA, fixtureParams, USDM } from "./testing/fixture.js";

const WALLET_HASH = "a2".repeat(28);
const VESTING_HASH = "a3".repeat(28);
const STAKE_HASH = "b1".repeat(28);

const withParams = (changes: Partial<BudgetParams>): BudgetParams => ({
  ...fixtureParams(),
  ...changes,
});

function refusal(changes: Partial<BudgetParams>): ParamsInvalidError {
  try {
    assertParamsValid(withParams(changes));
  } catch (error) {
    if (error instanceof ParamsInvalidError) return error;
    throw error;
  }
  throw new Error("expected params_valid's mirror to refuse the parameters");
}

function expectRefused(changes: Partial<BudgetParams>, field: ParamsField, reason: RegExp) {
  const error = refusal(changes);
  expect(error.name).toBe("ParamsInvalidError");
  expect(error.field).toBe(field);
  expect(error.message).toMatch(reason);
}

describe("budget_policy's params_valid, mirrored off-chain", () => {
  it("accepts the fixture's parameters and every bound at its limit", () => {
    expect([MAX_FEE_BPS, MAX_SETTLE_MIN_LOVELACE]).toEqual([100, 3_000_000n]);
    for (const changes of [
      {},
      { interval: 1 },
      { feeBps: 0 },
      { feeBps: MAX_FEE_BPS },
      { settleMinLovelace: 0n },
      { settleMinLovelace: MAX_SETTLE_MIN_LOVELACE },
      { settleThresholds: [{ asset: ADA, amount: 1n }] },
      { feeAddress: core.buildEnterpriseAddress(0, WALLET_HASH as never).toAddress().toBech32() },
    ]) {
      expect(() => assertParamsValid(withParams(changes))).not.toThrow();
    }
  });

  it("refuses an interval that is not above 0", () => {
    expectRefused({ interval: 0 }, "interval", /interval .* above 0, got 0/);
    expectRefused({ interval: -86_400_000 }, "interval", /got -86400000/);
  });

  it("refuses a negative feeBps", () => {
    expectRefused({ feeBps: -1 }, "feeBps", /at least 0, got -1/);
  });

  it("refuses a feeBps above 100", () => {
    expectRefused({ feeBps: 101 }, "feeBps", /at most 100 \(1%\), got 101/);
  });

  it("refuses a settle threshold listed twice", () => {
    const thresholds = [
      { asset: ADA, amount: 1_000_000n },
      { asset: USDM, amount: 1_000_000n },
      { asset: USDM, amount: 2_000_000n },
    ];
    expectRefused({ settleThresholds: thresholds }, "settleThresholds", /lists (c0){28}\.5553444d more than once/);
  });

  it("refuses a settle threshold of 0", () => {
    const thresholds = [
      { asset: ADA, amount: 1_000_000n },
      { asset: USDM, amount: 0n },
    ];
    expectRefused({ settleThresholds: thresholds }, "settleThresholds", /above 0, got 0 for c0/);
  });

  it("refuses settle thresholds without one for ADA", () => {
    const thresholds = [{ asset: USDM, amount: 1_000_000n }];
    expectRefused({ settleThresholds: thresholds }, "settleThresholds", /ADA a threshold/);
  });

  it("refuses a negative settleMinLovelace", () => {
    expectRefused({ settleMinLovelace: -1n }, "settleMinLovelace", /at least 0, got -1/);
  });

  it("refuses a settleMinLovelace above 3 ADA", () => {
    expectRefused(
      { settleMinLovelace: MAX_SETTLE_MIN_LOVELACE + 1n },
      "settleMinLovelace",
      /at most 3000000, got 3000001/,
    );
  });

  it("refuses a fee address at the wallet's payment credential, whatever its stake part", () => {
    for (const feeAddress of [
      core.scriptHashToBech32(WALLET_HASH, undefined, 0),
      core.scriptHashToBech32(WALLET_HASH, STAKE_HASH, 0, true),
    ]) {
      expectRefused({ feeAddress }, "feeAddress", /wallet's own credential/);
    }
  });

  it("refuses a fee address at the linear_vesting script", () => {
    const feeAddress = core.scriptHashToBech32(VESTING_HASH, undefined, 0);
    expectRefused({ feeAddress }, "feeAddress", /linear_vesting script/);
    expect(withParams({}).vestingHash).toBe(VESTING_HASH);
  });
});
