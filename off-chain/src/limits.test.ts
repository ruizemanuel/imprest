import { describe, expect, it } from "vitest";

import type { Payment } from "./accounting.js";
import {
  assertConfigWithinLimits,
  assertPayWithinLimits,
  HEADROOM,
  MAX_EMPLOYEES,
  MAX_PAYEES,
  MAX_PAYROLL_VESTINGS,
  MAX_VENDOR_PAYMENTS,
  NETWORK_LIMITS,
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
  });

  it("pin counts a Pay was measured to carry", () => {
    for (const max of [MAX_VENDOR_PAYMENTS, MAX_PAYROLL_VESTINGS, MAX_PAYEES, MAX_EMPLOYEES]) {
      expect(Number.isSafeInteger(max) && max > 0).toBe(true);
    }
  });
});

describe("assertPayWithinLimits", () => {
  it("accepts the most vendor payments, or the most payroll vestings, a Pay was measured with", () => {
    expect(() => assertPayWithinLimits(some(vendor, MAX_VENDOR_PAYMENTS))).not.toThrow();
    expect(() => assertPayWithinLimits(some(payroll, MAX_PAYROLL_VESTINGS))).not.toThrow();
  });

  it("refuses one vendor payment or one payroll vesting more", () => {
    expect(() => assertPayWithinLimits(some(vendor, MAX_VENDOR_PAYMENTS + 1))).toThrow(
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

  it("accepts as many payees and employees as a Pay was measured with", () => {
    expect(() => assertConfigWithinLimits(withPayees(MAX_PAYEES))).not.toThrow();
    expect(() => assertConfigWithinLimits(withEmployees(MAX_EMPLOYEES))).not.toThrow();
  });

  it("refuses one payee or one employee more", () => {
    expect(() => assertConfigWithinLimits(withPayees(MAX_PAYEES + 1))).toThrow(
      new RegExp(`${MAX_PAYEES + 1} payees.*at most ${MAX_PAYEES}`),
    );
    expect(() => assertConfigWithinLimits(withEmployees(MAX_EMPLOYEES + 1))).toThrow(
      new RegExp(`${MAX_EMPLOYEES + 1} employees.*at most ${MAX_EMPLOYEES}`),
    );
  });
});
