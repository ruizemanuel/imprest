import type { Payment } from "./accounting.js";
import type { PolicyConfig } from "./data.js";

export const NETWORK_LIMITS = {
  maxTxSize: 16_384,
  maxTxMem: 16_500_000n,
  maxTxSteps: 10_000_000_000n,
} as const;

export const HEADROOM = 0.8;

export const MAX_VENDOR_PAYMENTS = 36;
export const MAX_PAYROLL_VESTINGS = 27;
export const MAX_PAYEES = 50;
export const MAX_EMPLOYEES = 30;

export type PayLimits = { vendorPayments: number; payrollVestings: number };
export type ConfigLimits = { payees: number; employees: number };

export const PAY_LIMITS: PayLimits = {
  vendorPayments: MAX_VENDOR_PAYMENTS,
  payrollVestings: MAX_PAYROLL_VESTINGS,
};

export const CONFIG_LIMITS: ConfigLimits = { payees: MAX_PAYEES, employees: MAX_EMPLOYEES };

// The shares add up in floating point; a mix that fits exactly must not be refused.
const SHARE_TOLERANCE = 1e-9;

export function assertPayWithinLimits(
  payments: readonly Payment[],
  limits: PayLimits = PAY_LIMITS,
): void {
  const vendors = payments.filter(({ kind }) => kind === "vendor").length;
  const vestings = payments.length - vendors;
  const room = vendors / limits.vendorPayments + vestings / limits.payrollVestings;
  if (room <= 1 + SHARE_TOLERANCE) return;

  const split = "split it across transactions";
  if (vestings === 0) {
    throw new Error(
      `A Pay carries ${vendors} vendor payments, and one transaction was measured to fit at ` +
        `most ${limits.vendorPayments}: ${split}`,
    );
  }
  if (vendors === 0) {
    throw new Error(
      `A Pay carries ${vestings} payroll vestings, and one transaction was measured to fit at ` +
        `most ${limits.payrollVestings}: ${split}`,
    );
  }
  throw new Error(
    `A Pay carries ${vendors} vendor payments and ${vestings} payroll vestings, which take ` +
      `more than one transaction holds: ${limits.vendorPayments} vendor payments, or ` +
      `${limits.payrollVestings} payroll vestings, or a mix whose shares of each add up to ` +
      `one: ${split}`,
  );
}

export function assertConfigWithinLimits(
  config: PolicyConfig,
  limits: ConfigLimits = CONFIG_LIMITS,
): void {
  const lists = [
    ["payees", config.payees.length, limits.payees],
    ["employees", config.payroll.employees.length, limits.employees],
  ] as const;
  for (const [name, count, max] of lists) {
    if (count > max) {
      throw new Error(
        `The policy lists ${count} ${name}, and at most ${max} fit within the network's ` +
          "limits: creating or changing the policy checks every entry against the others, " +
          "and every Pay reads the whole policy",
      );
    }
  }
}

export function withHeadroom(limit: number): number;
export function withHeadroom(limit: bigint): bigint;
export function withHeadroom(limit: number | bigint): number | bigint {
  const percent = Math.round(HEADROOM * 100);
  return typeof limit === "bigint"
    ? (limit * BigInt(percent)) / 100n
    : Math.floor((limit * percent) / 100);
}
