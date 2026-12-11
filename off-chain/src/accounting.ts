import type { VestingDatum } from "@contracts-library/meshjs";

import {
  type AssetAmount,
  type AssetClass,
  type BudgetParams,
  canonicalAmounts,
  type PolicyConfig,
  type PolicyState,
} from "./data.js";

export const FEE_SCALE = 10_000n;

const VALIDITY_WINDOW_MS = 600_000;
const ADA: AssetClass = { policyId: "", assetName: "" };

export type Payment =
  | { kind: "vendor"; address: string; assets: AssetAmount[] }
  | { kind: "payroll"; datum: VestingDatum; assets: AssetAmount[] };

export type SpendInput = {
  state: PolicyState;
  config: PolicyConfig;
  params: BudgetParams;
  payments: Payment[];
  walletValue: AssetAmount[];
  networkFee: bigint;
  now: number;
  settleLovelace: bigint;
};

export type SpendPlan = {
  validFrom: number;
  validUntil: number;
  period: number;
  paid: AssetAmount[];
  settlement: AssetAmount[] | null;
  nextState: PolicyState;
  remaining: AssetAmount[];
};

export type BudgetErrorCode = "over-cap" | "no-cap" | "no-threshold" | "empty" | "reserve";

export class BudgetError extends Error {
  constructor(
    readonly code: BudgetErrorCode,
    readonly asset: AssetClass,
    message: string,
  ) {
    super(message);
    this.name = "BudgetError";
  }
}

const label = ({ policyId, assetName }: AssetClass) =>
  policyId === "" ? "lovelace" : `${policyId}.${assetName}`;

const sameAsset = (a: AssetClass, b: AssetClass) =>
  a.policyId === b.policyId && a.assetName === b.assetName;

// The validator reads the first entry of a map that lists an asset twice.
function find(amounts: readonly AssetAmount[], asset: AssetClass): bigint | undefined {
  return amounts.find((entry) => sameAsset(entry.asset, asset))?.amount;
}

export const amountOf = (amounts: readonly AssetAmount[], asset: AssetClass) =>
  find(amounts, asset) ?? 0n;

export const wholeOwed = (owed: readonly AssetAmount[]): AssetAmount[] =>
  canonicalAmounts(owed.map(({ asset, amount }) => ({ asset, amount: amount / FEE_SCALE })));

export const spentInPeriod = (state: PolicyState, period: number): readonly AssetAmount[] =>
  state.period === period ? state.spent : [];

export function budgetLeft(
  budgets: readonly AssetAmount[],
  spent: readonly AssetAmount[],
): AssetAmount[] {
  const budgeted = canonicalAmounts(budgets.map(({ asset }) => ({ asset, amount: 1n })));
  return budgeted.map(({ asset }) => ({
    asset,
    amount: amountOf(budgets, asset) - amountOf(spent, asset),
  }));
}

const bundleValue = (datum: VestingDatum): AssetAmount[] =>
  datum.vesting.map(({ policyId, assetName, total }) => ({
    asset: { policyId, assetName },
    amount: total,
  }));

function sameAmounts(left: readonly AssetAmount[], right: readonly AssetAmount[]): boolean {
  const a = canonicalAmounts(left);
  const b = canonicalAmounts(right);
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i];
      return (
        other !== undefined && sameAsset(entry.asset, other.asset) && entry.amount === other.amount
      );
    })
  );
}

export function periodEnd(time: number, interval: number): number {
  if (!Number.isSafeInteger(time) || !Number.isSafeInteger(interval) || interval <= 0) {
    throw new RangeError(
      `time and interval must be whole numbers and the interval positive, got ${time} and ${interval}`,
    );
  }
  const rest = ((time % interval) + interval) % interval;
  return time - rest + interval;
}

export function feeForCap(paid: bigint, feeBps: number): bigint {
  if (paid < 0n || !Number.isSafeInteger(feeBps) || feeBps < 0) {
    throw new RangeError(
      `paid must not be negative and feeBps must be a non-negative whole number, got ${paid} and ${feeBps}`,
    );
  }
  return (paid * BigInt(feeBps) + FEE_SCALE - 1n) / FEE_SCALE;
}

export function planSpend(input: SpendInput): SpendPlan {
  const { state, config, params, payments, walletValue, networkFee, now, settleLovelace } = input;
  if (networkFee < 0n) throw new RangeError(`networkFee must not be negative, got ${networkFee}`);
  if (settleLovelace < 0n) {
    throw new RangeError(`settleLovelace must not be negative, got ${settleLovelace}`);
  }

  // The validator requires a payroll output to hold exactly the totals of its bundle.
  for (const payment of payments) {
    if (payment.kind === "payroll" && !sameAmounts(payment.assets, bundleValue(payment.datum))) {
      throw new Error("The assets of a payroll payment must equal the value of its vesting bundle");
    }
  }

  const validFrom = now;
  const period = periodEnd(validFrom, params.interval);
  if (period < state.period) {
    throw new RangeError(
      `Time ${now} is in the period ending at ${period}, before the period ${state.period} of the state`,
    );
  }
  // Ending one before the period end keeps the range inside the period whether the
  // ledger treats the upper bound as inclusive or exclusive.
  let validUntil = Math.min(validFrom + VALIDITY_WINDOW_MS, period - 1);
  if (payments.some((payment) => payment.kind === "payroll")) {
    validUntil = Math.min(validUntil, validFrom + config.payroll.startMargin);
  }
  if (validUntil <= validFrom) {
    throw new RangeError(
      `No validity window fits after ${validFrom}: the range would end at ${validUntil}`,
    );
  }

  const paid = canonicalAmounts(payments.flatMap((payment) => payment.assets));
  const accrued = canonicalAmounts([
    ...state.owed,
    ...paid.map(({ asset, amount }) => ({ asset, amount: amount * BigInt(params.feeBps) })),
  ]);

  const thresholdOf = (asset: AssetClass): bigint => {
    const threshold = find(params.settleThresholds, asset);
    if (threshold === undefined) {
      throw new BudgetError(
        "no-threshold",
        asset,
        `${label(asset)} has no settle threshold, so it cannot be paid or owed`,
      );
    }
    return threshold;
  };
  // The validator fails on any owed asset without a threshold, due or not.
  for (const { asset } of [...paid, ...accrued]) thresholdOf(asset);
  const due = accrued.some(({ asset, amount }) => amount / FEE_SCALE >= thresholdOf(asset));

  if (paid.length === 0 && !due) {
    throw new BudgetError("empty", ADA, "The spend pays nothing and settles nothing");
  }

  let settlement: AssetAmount[] | null = null;
  let owed = accrued;
  let extra = 0n;
  if (due) {
    const whole = wholeOwed(accrued);
    const wholeAda = amountOf(whole, ADA);
    const lovelace = settleLovelace > wholeAda ? settleLovelace : wholeAda;
    if (lovelace <= 0n) {
      throw new RangeError("A settlement output must carry lovelace, but settleLovelace is 0");
    }
    if (lovelace > wholeAda + params.settleMinLovelace) {
      throw new RangeError(
        `A settlement of ${lovelace} lovelace exceeds the ${wholeAda} owed in ADA by more than ` +
          `settleMinLovelace (${params.settleMinLovelace})`,
      );
    }
    extra = lovelace - wholeAda;
    settlement = canonicalAmounts([...whole, { asset: ADA, amount: extra }]);
    owed = canonicalAmounts(
      accrued.map(({ asset, amount }) => ({ asset, amount: amount % FEE_SCALE })),
    );
  }

  const charge = canonicalAmounts([
    ...paid.map(({ asset, amount }) => ({
      asset,
      amount: amount + feeForCap(amount, params.feeBps),
    })),
    { asset: ADA, amount: networkFee + extra },
  ]);
  const spent = canonicalAmounts([...spentInPeriod(state, period), ...charge]);
  for (const { asset } of charge) {
    const cap = find(config.budgets, asset);
    if (cap === undefined) {
      throw new BudgetError("no-cap", asset, `${label(asset)} has no budget in the policy`);
    }
    if (amountOf(spent, asset) > cap) {
      throw new BudgetError(
        "over-cap",
        asset,
        `Spending ${amountOf(spent, asset)} of ${label(asset)} in this period exceeds its cap of ${cap}`,
      );
    }
  }

  const held = canonicalAmounts(walletValue);
  const outflow = canonicalAmounts([
    ...paid,
    ...(settlement ?? []),
    { asset: ADA, amount: networkFee },
  ]);
  const left = (asset: AssetClass) => amountOf(held, asset) - amountOf(outflow, asset);
  for (const { asset } of outflow) {
    if (left(asset) < 0n) {
      throw new BudgetError(
        "reserve",
        asset,
        `The wallet holds ${amountOf(held, asset)} of ${label(asset)}, less than the ` +
          `${amountOf(outflow, asset)} that leave it`,
      );
    }
  }
  const adaReserve = amountOf(owed, ADA) / FEE_SCALE + params.settleMinLovelace;
  if (left(ADA) < adaReserve) {
    throw new BudgetError(
      "reserve",
      ADA,
      `The wallet would keep ${left(ADA)} lovelace, below the ${adaReserve} reserved for the fee`,
    );
  }
  for (const { asset, amount } of owed) {
    if (left(asset) < amount / FEE_SCALE) {
      throw new BudgetError(
        "reserve",
        asset,
        `The wallet would keep ${left(asset)} of ${label(asset)}, below the ` +
          `${amount / FEE_SCALE} reserved for the fee`,
      );
    }
  }

  return {
    validFrom,
    validUntil,
    period,
    paid,
    settlement,
    nextState: { period, spent, owed },
    remaining: budgetLeft(config.budgets, spent),
  };
}
