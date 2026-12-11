import { TxBuildError } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { Payment } from "./accounting.js";
import {
  assertConfigWithinLimits,
  assertPayWithinLimits,
  assertSettleThresholdsWithinLimits,
  assertTxWithinLimits,
  CONFIG_LIMITS,
  HEADROOM,
  MAX_BUDGETS,
  MAX_EMPLOYEES,
  MAX_FUNDERS,
  MAX_PAYEES,
  MAX_PAYROLL_VESTINGS,
  MAX_SETTLE_THRESHOLDS,
  MAX_VENDOR_PAYMENTS,
  NETWORK_LIMITS,
  PAY_LIMITS,
  PayLimitError,
  payLimitErrorOf,
  withHeadroom,
} from "./limits.js";
import { ADA, ADDRESSES, fixtureConfig, keyAddress, keyHash } from "./testing/fixture.js";

const vendor: Payment = {
  kind: "vendor",
  address: ADDRESSES.vendor,
  assets: [{ asset: ADA, amount: 2_000_000n }],
};

const payroll: Payment = {
  kind: "payroll",
  datum: {
    beneficiary: { kind: "key", hash: keyHash("employee", 0) },
    locker: { kind: "script", hash: "a4".repeat(28) },
    vesting: [{ policyId: "", assetName: "", total: 3_000_000n }],
    startTime: 173_000_000,
    endTime: 2_765_000_000,
    recoveryTime: 2_851_400_000,
  },
  assets: [{ asset: ADA, amount: 3_000_000n }],
};

const some = (payment: Payment, count: number): Payment[] =>
  Array.from({ length: count }, () => payment);

describe("the limits of the network", () => {
  it("hold a share of each ledger limit", () => {
    expect(HEADROOM).toBe(0.8);
    expect(withHeadroom(NETWORK_LIMITS.maxTxSize)).toBe(13_107);
    expect(withHeadroom(NETWORK_LIMITS.maxTxMem)).toBe(13_200_000n);
    expect(withHeadroom(NETWORK_LIMITS.maxTxSteps)).toBe(8_000_000_000n);
    expect(withHeadroom(NETWORK_LIMITS.maxTxSize, 0.5)).toBe(8_192);
  });

  it("are frozen, and the pinned counts are the ones the limits hold", () => {
    expect(Object.isFrozen(NETWORK_LIMITS)).toBe(true);
    expect(Object.isFrozen(PAY_LIMITS)).toBe(true);
    expect(Object.isFrozen(CONFIG_LIMITS)).toBe(true);
    expect(PAY_LIMITS).toEqual({
      vendorPayments: MAX_VENDOR_PAYMENTS,
      payrollVestings: MAX_PAYROLL_VESTINGS,
      headroom: HEADROOM,
    });
    expect(CONFIG_LIMITS).toEqual({
      payees: MAX_PAYEES,
      employees: MAX_EMPLOYEES,
      funders: MAX_FUNDERS,
      budgets: MAX_BUDGETS,
      settleThresholds: MAX_SETTLE_THRESHOLDS,
    });
  });
});

describe("assertPayWithinLimits", () => {
  it("accepts the most vendor payments, or the most payroll vestings, a Pay was measured with", () => {
    expect(() => assertPayWithinLimits(some(vendor, MAX_VENDOR_PAYMENTS))).not.toThrow();
    expect(() => assertPayWithinLimits(some(payroll, MAX_PAYROLL_VESTINGS))).not.toThrow();
  });

  it("refuses one vendor payment or one payroll vesting more, with a PayLimitError", () => {
    const tooManyVendors = () => assertPayWithinLimits(some(vendor, MAX_VENDOR_PAYMENTS + 1));
    expect(tooManyVendors).toThrow(PayLimitError);
    expect(tooManyVendors).toThrow(
      new RegExp(`${MAX_VENDOR_PAYMENTS + 1} vendor payments.*at most ${MAX_VENDOR_PAYMENTS}`),
    );
    expect(() => assertPayWithinLimits(some(payroll, MAX_PAYROLL_VESTINGS + 1))).toThrow(
      new RegExp(`${MAX_PAYROLL_VESTINGS + 1} payroll vestings.*at most ${MAX_PAYROLL_VESTINGS}`),
    );
  });

  it("weighs a mix by the share of the room each kind takes", () => {
    const limits = { vendorPayments: 10, payrollVestings: 4 };
    const mix = (vendors: number, vestings: number) =>
      assertPayWithinLimits([...some(vendor, vendors), ...some(payroll, vestings)], limits);
    expect(() => mix(5, 2)).not.toThrow();
    expect(() => mix(10, 0)).not.toThrow();
    expect(() => mix(0, 4)).not.toThrow();
    expect(() => mix(6, 2)).toThrow(/6 vendor payments and 2 payroll vestings/);
    expect(() => mix(5, 3)).toThrow(/5 vendor payments and 3 payroll vestings/);
    expect(() => mix(10, 1)).toThrow(/split it across transactions/);
  });

  it("takes the limits as an argument, so a measurement can go past the pinned ones", () => {
    const unlimited = { vendorPayments: Infinity, payrollVestings: Infinity };
    expect(() =>
      assertPayWithinLimits(some(vendor, MAX_VENDOR_PAYMENTS + 50), unlimited),
    ).not.toThrow();
  });
});

describe("assertTxWithinLimits", () => {
  const edge = {
    size: withHeadroom(NETWORK_LIMITS.maxTxSize),
    mem: withHeadroom(NETWORK_LIMITS.maxTxMem),
    steps: withHeadroom(NETWORK_LIMITS.maxTxSteps),
  };

  function refusal(used: typeof edge, headroom?: number): PayLimitError {
    try {
      assertTxWithinLimits(used, headroom);
    } catch (error) {
      if (error instanceof PayLimitError) return error;
      throw error;
    }
    throw new Error("The transaction was accepted");
  }

  it("accepts a transaction that uses exactly the headroom of every limit", () => {
    expect(() => assertTxWithinLimits(edge)).not.toThrow();
  });

  it("refuses one unit over the headroom of the size, the memory or the steps, and names it", () => {
    const size = refusal({ ...edge, size: edge.size + 1 });
    expect(size.bound).toBe("size");
    expect(size.message).toMatch(/80\.0% of the size a transaction may use.*most allowed is 80\.0%/);

    const memory = refusal({ ...edge, mem: edge.mem + 1n });
    expect(memory.bound).toBe("memory");
    expect(memory.share).toBeCloseTo(0.8, 6);

    const steps = refusal({ ...edge, steps: edge.steps + 1n });
    expect(steps.bound).toBe("steps");
    expect(steps.message).toMatch(/CPU steps.*split it across transactions/);
  });

  it("names the limit that is the most over when several are", () => {
    const error = refusal({ size: 14_000, mem: 14_000_000n, steps: 9_000_000_000n });
    expect(error.bound).toBe("steps");
    expect(error.share).toBeCloseTo(0.9, 9);
    expect(error.message).toMatch(/90\.0% of the CPU steps/);
  });

  it("takes the share as an argument, and checks nothing when it is not finite", () => {
    const used = { size: 10_000, mem: 1n, steps: 1n };
    expect(() => assertTxWithinLimits(used)).not.toThrow();
    expect(refusal(used, 0.5).bound).toBe("size");
    expect(() => assertTxWithinLimits({ ...edge, mem: 99_000_000n }, Infinity)).not.toThrow();
  });
});

describe("payLimitErrorOf", () => {
  it("turns the build error of scripts over the ledger's limits into a PayLimitError", () => {
    const exceeded = new TxBuildError("EXUNITS_EXCEEDED", "the scripts need too much", {
      details: { mem: 33_000_000n, steps: 5_000_000_000n },
    });
    const error = payLimitErrorOf(exceeded);
    expect(error).toBeInstanceOf(PayLimitError);
    expect((error as PayLimitError).bound).toBe("memory");
    expect((error as PayLimitError).share).toBeCloseTo(2, 9);
    expect((error as PayLimitError).message).toMatch(/200\.0% of the memory/);
  });

  it("leaves every other error as it was", () => {
    const other = new Error("something else");
    expect(payLimitErrorOf(other)).toBe(other);
    const unrelated = new TxBuildError("OUTPUT_BELOW_MIN_COIN", "too small", {
      details: { coin: 1n, minCoin: 2n },
    });
    expect(payLimitErrorOf(unrelated)).toBe(unrelated);
  });
});

describe("assertConfigWithinLimits", () => {
  const config = fixtureConfig();
  const withPayees = (count: number) => ({
    ...config,
    payees: Array.from({ length: count }, (_, k) => keyAddress(k)),
  });
  const withEmployees = (count: number) => ({
    ...config,
    payroll: {
      ...config.payroll,
      employees: Array.from({ length: count }, (_, k) => ({
        kind: "key" as const,
        hash: keyHash("employee", k),
      })),
    },
  });
  const withFunders = (count: number) => ({
    ...config,
    funders: Array.from({ length: count }, (_, k) => keyHash("funder", k)),
  });
  const withBudgets = (count: number) => ({
    ...config,
    budgets: Array.from({ length: count }, (_, k) => ({
      asset: k === 0 ? ADA : { policyId: keyHash("funder", 0), assetName: k.toString(16).padStart(2, "0") },
      amount: 1_000_000n,
    })),
  });
  const withThresholds = (count: number) =>
    Array.from({ length: count }, (_, k) => ({
      asset: { policyId: "", assetName: k.toString(16).padStart(2, "0") },
      amount: 1n,
    }));

  it("accepts as many of each as a policy was measured with", () => {
    expect(() => assertConfigWithinLimits(withPayees(MAX_PAYEES))).not.toThrow();
    expect(() => assertConfigWithinLimits(withEmployees(MAX_EMPLOYEES))).not.toThrow();
    expect(() => assertConfigWithinLimits(withFunders(MAX_FUNDERS))).not.toThrow();
    expect(() => assertConfigWithinLimits(withBudgets(MAX_BUDGETS))).not.toThrow();
    expect(() => assertSettleThresholdsWithinLimits(withThresholds(MAX_SETTLE_THRESHOLDS))).not.toThrow();
  });

  it("refuses one more of each", () => {
    const cases = [
      [withPayees(MAX_PAYEES + 1), `${MAX_PAYEES + 1} payees.*at most ${MAX_PAYEES}`],
      [withEmployees(MAX_EMPLOYEES + 1), `${MAX_EMPLOYEES + 1} employees.*at most ${MAX_EMPLOYEES}`],
      [withFunders(MAX_FUNDERS + 1), `${MAX_FUNDERS + 1} funders.*at most ${MAX_FUNDERS}`],
      [withBudgets(MAX_BUDGETS + 1), `${MAX_BUDGETS + 1} budgets.*at most ${MAX_BUDGETS}`],
    ] as const;
    for (const [policy, message] of cases) {
      expect(() => assertConfigWithinLimits(policy)).toThrow(new RegExp(message));
    }
    expect(() => assertSettleThresholdsWithinLimits(withThresholds(MAX_SETTLE_THRESHOLDS + 1))).toThrow(
      new RegExp(`${MAX_SETTLE_THRESHOLDS + 1} settle thresholds.*at most ${MAX_SETTLE_THRESHOLDS}`),
    );
  });

  it("takes the limits as an argument", () => {
    expect(() =>
      assertConfigWithinLimits(withFunders(MAX_FUNDERS + 1), { ...CONFIG_LIMITS, funders: MAX_FUNDERS + 1 }),
    ).not.toThrow();
  });
});
