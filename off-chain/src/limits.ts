import { TxBuildError } from "@meshsdk/core";

import type { Payment } from "./accounting.js";
import type { AssetAmount, PolicyConfig } from "./data.js";

export const NETWORK_LIMITS = Object.freeze({
  maxTxSize: 16_384,
  maxTxMem: 16_500_000n,
  maxTxSteps: 10_000_000_000n,
});

export const HEADROOM = 0.8;

export const MAX_VENDOR_PAYMENTS = 35;
export const MAX_PAYROLL_VESTINGS = 26;
export const MAX_PAYEES = 50;
export const MAX_EMPLOYEES = 30;
export const MAX_FUNDERS = 10;
export const MAX_BUDGETS = 8;
export const MAX_SETTLE_THRESHOLDS = 8;

export type PayCounts = { vendorPayments: number; payrollVestings: number };
export type PayLimits = PayCounts & { headroom: number };
export type ConfigLimits = {
  payees: number;
  employees: number;
  funders: number;
  budgets: number;
  settleThresholds: number;
};
export type TxUsage = { size: number; mem: bigint; steps: bigint };

export const PAY_LIMITS: Readonly<PayLimits> = Object.freeze({
  vendorPayments: MAX_VENDOR_PAYMENTS,
  payrollVestings: MAX_PAYROLL_VESTINGS,
  headroom: HEADROOM,
});

export const CONFIG_LIMITS: Readonly<ConfigLimits> = Object.freeze({
  payees: MAX_PAYEES,
  employees: MAX_EMPLOYEES,
  funders: MAX_FUNDERS,
  budgets: MAX_BUDGETS,
  settleThresholds: MAX_SETTLE_THRESHOLDS,
});

export type PayLimitBound =
  | "vendor payments"
  | "payroll vestings"
  | "vendor payments and payroll vestings"
  | "size"
  | "memory"
  | "steps";

export class PayLimitError extends Error {
  override readonly name = "PayLimitError";

  constructor(
    readonly bound: PayLimitBound,
    message: string,
    readonly share?: number,
  ) {
    super(message);
  }
}

export function withHeadroom(limit: number, share?: number): number;
export function withHeadroom(limit: bigint, share?: number): bigint;
export function withHeadroom(limit: number | bigint, share = HEADROOM): number | bigint {
  const percent = Math.round(share * 100);
  return typeof limit === "bigint"
    ? (limit * BigInt(percent)) / 100n
    : Math.floor((limit * percent) / 100);
}

// The shares add up in floating point; a mix that fits exactly must not be refused.
const SHARE_TOLERANCE = 1e-9;

const SPLIT = "split it across transactions";

export function assertPayWithinLimits(
  payments: readonly Payment[],
  limits: PayCounts = PAY_LIMITS,
): void {
  const vendors = payments.filter(({ kind }) => kind === "vendor").length;
  const vestings = payments.length - vendors;
  const room = vendors / limits.vendorPayments + vestings / limits.payrollVestings;
  if (room <= 1 + SHARE_TOLERANCE) return;

  if (vestings === 0) {
    throw new PayLimitError(
      "vendor payments",
      `A Pay carries ${vendors} vendor payments, and one transaction was measured to fit at ` +
        `most ${limits.vendorPayments}: ${SPLIT}`,
    );
  }
  if (vendors === 0) {
    throw new PayLimitError(
      "payroll vestings",
      `A Pay carries ${vestings} payroll vestings, and one transaction was measured to fit at ` +
        `most ${limits.payrollVestings}: ${SPLIT}`,
    );
  }
  throw new PayLimitError(
    "vendor payments and payroll vestings",
    `A Pay carries ${vendors} vendor payments and ${vestings} payroll vestings, which take ` +
      `more than one transaction holds: ${limits.vendorPayments} vendor payments, or ` +
      `${limits.payrollVestings} payroll vestings, or a mix whose shares of each add up to ` +
      `one: ${SPLIT}`,
  );
}

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

export function assertTxWithinLimits(used: TxUsage, headroom: number = HEADROOM): void {
  if (!Number.isFinite(headroom)) return;
  const measured = [
    {
      bound: "size",
      what: "the size",
      share: used.size / NETWORK_LIMITS.maxTxSize,
      over: used.size > withHeadroom(NETWORK_LIMITS.maxTxSize, headroom),
    },
    {
      bound: "memory",
      what: "the memory",
      share: Number(used.mem) / Number(NETWORK_LIMITS.maxTxMem),
      over: used.mem > withHeadroom(NETWORK_LIMITS.maxTxMem, headroom),
    },
    {
      bound: "steps",
      what: "the CPU steps",
      share: Number(used.steps) / Number(NETWORK_LIMITS.maxTxSteps),
      over: used.steps > withHeadroom(NETWORK_LIMITS.maxTxSteps, headroom),
    },
  ] as const;
  const binding = measured
    .filter(({ over }) => over)
    .reduce<(typeof measured)[number] | undefined>(
      (a, b) => (a === undefined || b.share > a.share ? b : a),
      undefined,
    );
  if (binding === undefined) return;
  throw new PayLimitError(
    binding.bound,
    `The Pay takes ${percent(binding.share)} of ${binding.what} a transaction may use, and the ` +
      `most allowed is ${percent(headroom)}: ${SPLIT}`,
    binding.share,
  );
}

// Mesh stops at the ledger's limit before it reports what a Pay needs.
export function payLimitErrorOf(error: unknown): unknown {
  if (!TxBuildError.is(error, "EXUNITS_EXCEEDED")) return error;
  const { mem, steps } = error.details as { mem: bigint; steps: bigint };
  const memory = Number(mem) / Number(NETWORK_LIMITS.maxTxMem);
  const cpu = Number(steps) / Number(NETWORK_LIMITS.maxTxSteps);
  const [bound, what, share] =
    memory >= cpu ? (["memory", "the memory", memory] as const) : (["steps", "the CPU steps", cpu] as const);
  return new PayLimitError(
    bound,
    `The scripts of the Pay need ${percent(share)} of ${what} a transaction may use: ${SPLIT}`,
    share,
  );
}

export function assertConfigWithinLimits(
  config: PolicyConfig,
  limits: ConfigLimits = CONFIG_LIMITS,
): void {
  const lists = [
    ["payees", config.payees.length, limits.payees],
    ["employees", config.payroll.employees.length, limits.employees],
    ["funders", config.funders.length, limits.funders],
    ["budgets", config.budgets.length, limits.budgets],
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

export function assertSettleThresholdsWithinLimits(
  thresholds: readonly AssetAmount[],
  limits: ConfigLimits = CONFIG_LIMITS,
): void {
  if (thresholds.length > limits.settleThresholds) {
    throw new Error(
      `The instance lists ${thresholds.length} settle thresholds, and at most ` +
        `${limits.settleThresholds} fit within the network's limits: they are part of the ` +
        "parameters of budget_policy, so each one makes the script, and the transaction " +
        "that publishes it, larger",
    );
  }
}
