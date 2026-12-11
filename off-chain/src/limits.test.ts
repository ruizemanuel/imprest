import { TxBuildError } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { Payment } from "./accounting.js";
import {
  assertConfigWithinLimits,
  assertFeeWithinMax,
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
  MaxTxFeeError,
  maxTxFeeErrorOf,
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

  it("reports what the Pay carries and what one transaction fits, so a caller can split it", () => {
    const limits = { vendorPayments: 10, payrollVestings: 4 };
    const refused = (payments: Payment[]): PayLimitError => {
      try {
        assertPayWithinLimits(payments, limits);
      } catch (error) {
        if (error instanceof PayLimitError) return error;
        throw error;
      }
      throw new Error("The Pay was accepted");
    };

    const vendors = refused(some(vendor, 11));
    expect(vendors.bound).toBe("vendor payments");
    expect(vendors.carries).toEqual({ vendorPayments: 11, payrollVestings: 0 });
    expect(vendors.fits).toEqual(limits);
    expect(vendors.share).toBeUndefined();

    const vestings = refused(some(payroll, 5));
    expect(vestings.bound).toBe("payroll vestings");
    expect(vestings.carries).toEqual({ vendorPayments: 0, payrollVestings: 5 });

    const mix = refused([...some(vendor, 6), ...some(payroll, 2)]);
    expect(mix.bound).toBe("vendor payments and payroll vestings");
    expect(mix.carries).toEqual({ vendorPayments: 6, payrollVestings: 2 });
    expect(mix.fits).toEqual(limits);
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

    expect(size.allowed).toBe(HEADROOM);
    expect(size.carries).toBeUndefined();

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
    expect(refusal(used, 0.5).allowed).toBe(0.5);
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
    expect((error as PayLimitError).allowed).toBe(HEADROOM);
  });

  it("turns parts that do not fit in a transaction into a PayLimitError, whatever the headroom", () => {
    const tooLarge = new TxBuildError("TX_TOO_LARGE", "the transaction is too large", {
      details: { size: 20_480, maxTxSize: 16_384, cause: "parts" },
    });
    const error = payLimitErrorOf(tooLarge) as PayLimitError;
    expect(error).toBeInstanceOf(PayLimitError);
    expect(error.bound).toBe("size");
    expect(error.share).toBeCloseTo(1.25, 9);
    expect(error.allowed).toBe(HEADROOM);
    expect(error.message).toMatch(/125\.0% of the size a transaction may use.*split it/);
    expect((payLimitErrorOf(tooLarge, 0.5) as PayLimitError).allowed).toBe(0.5);
  });

  it("leaves a transaction that is too large for its selection or its reference scripts as it was", () => {
    const selection = new TxBuildError("TX_TOO_LARGE", "the selected inputs are too many", {
      details: { size: 20_480, maxTxSize: 16_384, cause: "selection" },
    });
    expect(payLimitErrorOf(selection)).toBe(selection);
    const scripts = new TxBuildError("TX_TOO_LARGE", "the reference scripts are too large", {
      details: { size: 250_000, maxTxSize: 204_800, cause: "referenceScripts" },
    });
    expect(payLimitErrorOf(scripts)).toBe(scripts);
  });

  it("words the three limits the same way", () => {
    const exceeded = new TxBuildError("EXUNITS_EXCEEDED", "the scripts need too much", {
      details: { mem: 33_000_000n, steps: 1n },
    });
    const parts = new TxBuildError("TX_TOO_LARGE", "the transaction is too large", {
      details: { size: 20_480, maxTxSize: 16_384, cause: "parts" },
    });
    const messages = [
      (payLimitErrorOf(exceeded) as PayLimitError).message,
      (payLimitErrorOf(parts) as PayLimitError).message,
      ...[{ size: 14_000 }, { mem: 14_000_000n }, { steps: 9_000_000_000n }].map((used) => {
        try {
          assertTxWithinLimits({ size: 1, mem: 1n, steps: 1n, ...used });
        } catch (error) {
          return (error as PayLimitError).message;
        }
        throw new Error("The transaction was accepted");
      }),
    ];
    for (const message of messages) {
      expect(message).toMatch(/a transaction may use/);
      expect(message).not.toMatch(/may have/);
    }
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

describe("maxTxFeeErrorOf", () => {
  const tooLow = (fee: bigint, minFee: bigint) =>
    new TxBuildError("FEE_TOO_LOW", "the fee is below the minimum", { details: { fee, minFee } });

  it("turns a fee below what the Pay needs, when it is also above maxTxFee, into a MaxTxFeeError", () => {
    const error = maxTxFeeErrorOf(tooLow(1_000_000n, 1_896_633n), 1_000_000n);
    expect(error).toBeInstanceOf(MaxTxFeeError);
    expect((error as MaxTxFeeError).needed).toBe(1_896_633n);
    expect((error as MaxTxFeeError).max).toBe(1_000_000n);
    expect((error as MaxTxFeeError).message).toBe(
      "The Pay needs a network fee of at least 1896633 lovelace, above the policy's maxTxFee " +
        "of 1000000: raise maxTxFee with a policy change, or split the payments",
    );
  });

  it("leaves a minimum fee that maxTxFee covers, and every other error, as it was", () => {
    const covered = tooLow(800_000n, 900_000n);
    expect(maxTxFeeErrorOf(covered, 1_000_000n)).toBe(covered);
    expect(maxTxFeeErrorOf(covered, 900_000n)).toBe(covered);
    const other = new Error("something else");
    expect(maxTxFeeErrorOf(other, 1n)).toBe(other);
  });

  it("reports the fee that makes the Pay build, with the margin the builder adds", () => {
    const margin = 2_000n;
    const error = maxTxFeeErrorOf(tooLow(1_000_000n, 1_894_893n), 1_000_000n, margin);
    expect(error).toBeInstanceOf(MaxTxFeeError);
    expect((error as MaxTxFeeError).needed).toBe(1_896_893n);

    const inTheMargin = tooLow(1_899_000n, 1_900_000n);
    expect((maxTxFeeErrorOf(inTheMargin, 1_901_000n, margin) as MaxTxFeeError).needed).toBe(
      1_902_000n,
    );
    expect(maxTxFeeErrorOf(inTheMargin, 1_902_000n, margin)).toBe(inTheMargin);
  });
});

describe("assertFeeWithinMax", () => {
  it("refuses a fee above maxTxFee with the two amounts, and accepts one that equals it", () => {
    expect(() => assertFeeWithinMax(1_000_000n, 1_000_000n)).not.toThrow();
    expect(() => assertFeeWithinMax(1_000_001n, 1_000_000n)).toThrow(MaxTxFeeError);
    try {
      assertFeeWithinMax(1_002_000n, 1_000_000n);
    } catch (error) {
      expect((error as MaxTxFeeError).needed).toBe(1_002_000n);
      expect((error as MaxTxFeeError).max).toBe(1_000_000n);
      return;
    }
    throw new Error("The fee was accepted");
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
