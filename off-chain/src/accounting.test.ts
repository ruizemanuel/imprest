import type { VestingDatum } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  BudgetError,
  budgetLeft,
  FEE_SCALE,
  feeForCap,
  type Payment,
  periodEnd,
  planSpend,
  type SpendInput,
  type SpendPlan,
  spentInPeriod,
  wholeOwed,
} from "./accounting.js";
import { type AssetAmount, type AssetClass, EMPTY_STATE, type PolicyState } from "./data.js";
import {
  ADA,
  ADDRESSES,
  fixtureConfig,
  fixtureParams,
  fixtureState,
  USDM,
} from "./testing/fixture.js";

const DAY = 86_400_000;
const NOW = 172_801_000;
const PERIOD = 259_200_000;

const amount = (asset: AssetClass, quantity: bigint): AssetAmount => ({ asset, amount: quantity });
const ada = (quantity: bigint) => amount(ADA, quantity);
const usdm = (quantity: bigint) => amount(USDM, quantity);

const vendor = (...assets: AssetAmount[]): Payment => ({
  kind: "vendor",
  address: ADDRESSES.vendor,
  assets,
});

const tokenPayment = vendor(ada(2_000_000n), usdm(50_000_000n));

const vestingDatum: VestingDatum = {
  beneficiary: { kind: "key", hash: "d1".repeat(28) },
  locker: { kind: "script", hash: "a4".repeat(28) },
  vesting: [
    { policyId: "", assetName: "", total: 5_000_000n },
    { policyId: USDM.policyId, assetName: USDM.assetName, total: 100_000_000n },
  ],
  startTime: 173_000_000,
  endTime: 2_765_000_000,
  recoveryTime: 2_851_400_000,
};

const payroll: Payment = {
  kind: "payroll",
  datum: vestingDatum,
  assets: [ada(5_000_000n), usdm(100_000_000n)],
};

const FUNDS = [ada(1_000_000_000n), usdm(1_000_000_000n)];

function spend(overrides: Partial<SpendInput> = {}): SpendPlan {
  return planSpend({
    state: fixtureState(),
    config: fixtureConfig(),
    params: fixtureParams(),
    payments: [vendor(ada(10_000_000n))],
    walletValue: FUNDS,
    networkFee: 200_000n,
    now: NOW,
    settleLovelace: 1_200_000n,
    ...overrides,
  });
}

function failure(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the call to throw");
}

function stateAt(period: number, spent: AssetAmount[], owed: AssetAmount[]): PolicyState {
  return { period, spent, owed };
}

function withMargin(startMargin: number) {
  const config = fixtureConfig();
  return { ...config, payroll: { ...config.payroll, startMargin } };
}

describe("periodEnd", () => {
  it("returns the next multiple of the interval", () => {
    expect(periodEnd(0, DAY)).toBe(DAY);
    expect(periodEnd(86_399_999, DAY)).toBe(DAY);
    expect(periodEnd(DAY, DAY)).toBe(2 * DAY);
    expect(periodEnd(NOW, DAY)).toBe(PERIOD);
  });

  it("always lands strictly after the time and less than an interval away", () => {
    for (const interval of [1, 7, 1_000, DAY, 2_592_000_000]) {
      for (const time of [0, 1, interval - 1, interval, interval + 1, 1_800_000_000_123]) {
        const end = periodEnd(time, interval);
        expect(end).toBeGreaterThan(time);
        expect(end - interval).toBeLessThanOrEqual(time);
        expect(end % interval).toBe(0);
      }
    }
  });

  it("rejects an interval that is not a positive whole number", () => {
    expect(() => periodEnd(1, 0)).toThrow(RangeError);
    expect(() => periodEnd(1, -5)).toThrow(RangeError);
    expect(() => periodEnd(1, 1.5)).toThrow(RangeError);
    expect(() => periodEnd(1.5, 10)).toThrow(RangeError);
  });
});

describe("feeForCap", () => {
  it("rounds the fee up once, as the validator does", () => {
    expect(FEE_SCALE).toBe(10_000n);
    expect(feeForCap(1_000_000n, 20)).toBe(2_000n);
    expect(feeForCap(1n, 20)).toBe(1n);
    expect(feeForCap(0n, 20)).toBe(0n);
    expect(feeForCap(4_999n, 20)).toBe(10n);
    expect(feeForCap(99_500_998n, 20)).toBe(199_002n);
    expect(feeForCap(1_000_000n, 0)).toBe(0n);
    expect(feeForCap(1_000_000n, 100)).toBe(10_000n);
    expect(feeForCap(1n, 100)).toBe(1n);
  });

  it("stays exact past the safe integer range", () => {
    expect(feeForCap(10n ** 18n, 20)).toBe(2_000_000_000_000_000n);
    expect(feeForCap(10n ** 18n + 1n, 20)).toBe(2_000_000_000_000_001n);
  });

  it("rejects a negative amount or a fee that is not a whole number of bps", () => {
    expect(() => feeForCap(-1n, 20)).toThrow(RangeError);
    expect(() => feeForCap(1n, -1)).toThrow(RangeError);
    expect(() => feeForCap(1n, 0.5)).toThrow(RangeError);
  });
});

describe("the figures planSpend and the status share", () => {
  const state: PolicyState = {
    period: PERIOD,
    spent: [ada(40_000_000n), usdm(5n)],
    owed: [ada(25_000n), usdm(9_999n)],
  };

  it("counts the spent amounts only in the period the state is in", () => {
    expect(spentInPeriod(state, PERIOD)).toEqual(state.spent);
    expect(spentInPeriod(state, PERIOD + DAY)).toEqual([]);
    expect(spentInPeriod(state, PERIOD - DAY)).toEqual([]);
  });

  it("rounds the fee owed down to whole units and drops what is left at zero", () => {
    expect(wholeOwed(state.owed)).toEqual([ada(2n)]);
    expect(wholeOwed([ada(20_000n), usdm(10_000n)])).toEqual([ada(2n), usdm(1n)]);
    expect(wholeOwed([])).toEqual([]);
  });

  it("subtracts what was spent from each budget, an asset with no budget not listed", () => {
    const budgets = [ada(100_000_000n), usdm(3n)];
    expect(budgetLeft(budgets, state.spent)).toEqual([ada(60_000_000n), usdm(-2n)]);
    expect(budgetLeft(budgets, [])).toEqual(budgets);
    expect(budgetLeft(budgets, [amount({ policyId: "ab", assetName: "cd" }, 1n)])).toEqual(budgets);
    expect(budgetLeft([], state.spent)).toEqual([]);
  });
});

describe("planSpend", () => {
  it("matches pay_one_vendor", () => {
    const plan = spend();
    expect(plan.nextState).toEqual(stateAt(PERIOD, [ada(10_220_000n)], [ada(200_000_000n)]));
    expect(plan.paid).toEqual([ada(10_000_000n)]);
    expect(plan.settlement).toBeNull();
    expect(plan.period).toBe(PERIOD);
  });

  it("matches pay_two_vendors_same_tx", () => {
    const plan = spend({
      payments: [vendor(ada(10_000_001n)), vendor(ada(5_000_001n))],
    });
    expect(plan.nextState).toEqual(stateAt(PERIOD, [ada(15_230_003n)], [ada(300_000_040n)]));
    expect(plan.paid).toEqual([ada(15_000_002n)]);
  });

  it("matches pay_payroll_vesting", () => {
    const plan = spend({ payments: [payroll] });
    expect(plan.nextState).toEqual(
      stateAt(
        PERIOD,
        [ada(5_210_000n), usdm(100_200_000n)],
        [ada(100_000_000n), usdm(2_000_000_000n)],
      ),
    );
    expect(plan.paid).toEqual([ada(5_000_000n), usdm(100_000_000n)]);
  });

  it("matches pay_token_counts_min_ada", () => {
    const plan = spend({ payments: [tokenPayment] });
    expect(plan.nextState).toEqual(
      stateAt(
        PERIOD,
        [ada(2_204_000n), usdm(50_100_000n)],
        [ada(40_000_000n), usdm(1_000_000_000n)],
      ),
    );
  });

  it("matches pay_accumulates_in_same_period", () => {
    const plan = spend({
      state: stateAt(
        PERIOD,
        [ada(30_000_000n), usdm(10_000_000n)],
        [ada(600_000_000n), usdm(200_000_000n)],
      ),
    });
    expect(plan.nextState).toEqual(
      stateAt(
        PERIOD,
        [ada(40_220_000n), usdm(10_000_000n)],
        [ada(800_000_000n), usdm(200_000_000n)],
      ),
    );
  });

  it("matches pay_resets_in_new_period", () => {
    const plan = spend({
      state: stateAt(172_800_000, [ada(90_000_000n), usdm(10_000_000n)], [ada(600_000_000n)]),
    });
    expect(plan.nextState).toEqual(stateAt(PERIOD, [ada(10_220_000n)], [ada(800_000_000n)]));
  });

  it("matches pay_exact_cap", () => {
    const plan = spend({ payments: [vendor(ada(99_500_998n))], networkFee: 300_000n });
    expect(plan.nextState).toEqual(stateAt(PERIOD, [ada(100_000_000n)], [ada(1_990_019_960n)]));
    expect(plan.remaining).toEqual([ada(0n), usdm(500_000_000n)]);
  });

  it("rejects cap plus one", () => {
    const error = failure(() =>
      spend({ payments: [vendor(ada(99_500_999n))], networkFee: 300_000n }),
    );
    expect(error).toBeInstanceOf(BudgetError);
    expect(error).toMatchObject({ code: "over-cap", asset: ADA });
  });

  it("rejects a token payment when ADA is exhausted", () => {
    const error = failure(() =>
      spend({
        state: stateAt(PERIOD, [ada(99_900_000n)], []),
        payments: [tokenPayment],
      }),
    );
    expect(error).toBeInstanceOf(BudgetError);
    expect(error).toMatchObject({ code: "over-cap", asset: ADA });
  });

  it("rejects a token payment that crosses its own cap", () => {
    const error = failure(() =>
      spend({
        state: stateAt(PERIOD, [usdm(449_950_000n)], []),
        payments: [tokenPayment],
      }),
    );
    expect(error).toMatchObject({ code: "over-cap", asset: USDM });
  });

  it("matches pay_settles_when_due", () => {
    const plan = spend({
      state: stateAt(PERIOD, [], [usdm(9_000_000_000n)]),
      payments: [tokenPayment],
    });
    expect(plan.settlement).toEqual([ada(1_200_000n), usdm(1_000_000n)]);
    expect(plan.nextState).toEqual(
      stateAt(PERIOD, [ada(3_400_000n), usdm(50_100_000n)], []),
    );
  });

  it("matches pay_keeps_remainder_after_settlement", () => {
    const plan = spend({
      state: stateAt(PERIOD, [], [ada(123_456_789n), usdm(9_000_012_345n)]),
      payments: [tokenPayment],
      settleLovelace: 1_216_345n,
    });
    expect(plan.settlement).toEqual([ada(1_216_345n), usdm(1_000_001n)]);
    expect(plan.nextState).toEqual(
      stateAt(
        PERIOD,
        [ada(3_404_000n), usdm(50_100_000n)],
        [ada(6_789n), usdm(2_345n)],
      ),
    );
  });

  it("matches pay_settlement_extra_counts_against_cap", () => {
    const state = stateAt(PERIOD, [ada(96_296_000n)], [usdm(9_000_000_000n)]);
    const plan = spend({ state, payments: [tokenPayment], settleLovelace: 1_504_000n });
    expect(plan.settlement).toEqual([ada(1_504_000n), usdm(1_000_000n)]);
    expect(plan.nextState).toEqual(
      stateAt(PERIOD, [ada(100_000_000n), usdm(50_100_000n)], []),
    );
    const over = stateAt(PERIOD, [ada(96_296_001n)], [usdm(9_000_000_000n)]);
    const error = failure(() =>
      spend({ state: over, payments: [tokenPayment], settleLovelace: 1_504_000n }),
    );
    expect(error).toMatchObject({ code: "over-cap", asset: ADA });
  });

  it("settles the whole ADA fee without extra when it covers the settlement output", () => {
    const plan = spend({
      state: stateAt(PERIOD, [], [ada(19_999_000_000n)]),
      settleLovelace: 1_500_000n,
    });
    expect(plan.settlement).toEqual([ada(2_019_900n)]);
    expect(plan.nextState).toEqual(stateAt(PERIOD, [ada(10_220_000n)], []));
  });

  it("accepts a settlement output up to settleMinLovelace above the whole ADA", () => {
    const state = stateAt(PERIOD, [], [ada(123_456_789n), usdm(9_000_012_345n)]);
    const plan = spend({ state, payments: [tokenPayment], settleLovelace: 1_516_345n });
    expect(plan.settlement).toEqual([ada(1_516_345n), usdm(1_000_001n)]);
    expect(() =>
      spend({ state, payments: [tokenPayment], settleLovelace: 1_516_346n }),
    ).toThrow(RangeError);
  });

  it("plans a settlement alone when the fee owed is already due", () => {
    const plan = spend({ state: stateAt(PERIOD, [], [usdm(10_000_000_000n)]), payments: [] });
    expect(plan.paid).toEqual([]);
    expect(plan.settlement).toEqual([ada(1_200_000n), usdm(1_000_000n)]);
    expect(plan.nextState).toEqual(stateAt(PERIOD, [ada(1_400_000n)], []));
  });

  it("ignores settleLovelace when no settlement is due", () => {
    expect(spend({ settleLovelace: 99_000_000n }).settlement).toBeNull();
  });

  it("rejects an empty spend", () => {
    const error = failure(() => spend({ payments: [] }));
    expect(error).toBeInstanceOf(BudgetError);
    expect(error).toMatchObject({ code: "empty", asset: ADA });
    expect(failure(() => spend({ payments: [vendor(ada(0n))] }))).toMatchObject({
      code: "empty",
    });
  });

  it("rejects an asset that has no budget", () => {
    const { budgets, ...rest } = fixtureConfig();
    const config = {
      ...rest,
      budgets: budgets.filter(({ asset }) => asset.assetName !== USDM.assetName),
    };
    const error = failure(() => spend({ config, payments: [tokenPayment] }));
    expect(error).toBeInstanceOf(BudgetError);
    expect(error).toMatchObject({ code: "no-cap", asset: USDM });
  });

  it("rejects a paid asset that has no settle threshold", () => {
    const params = {
      ...fixtureParams(),
      settleThresholds: [ada(1_000_000n)],
    };
    const error = failure(() => spend({ params, payments: [tokenPayment] }));
    expect(error).toBeInstanceOf(BudgetError);
    expect(error).toMatchObject({ code: "no-threshold", asset: USDM });
  });

  it("rejects an owed asset that has no settle threshold", () => {
    const params = { ...fixtureParams(), settleThresholds: [ada(1_000_000n)] };
    const state = stateAt(PERIOD, [], [usdm(5n)]);
    expect(failure(() => spend({ params, state }))).toMatchObject({
      code: "no-threshold",
      asset: USDM,
    });
  });

  it("keeps the continuation at the ADA reserve", () => {
    const reserve = 20_000n + 1_500_000n;
    const exact = spend({ walletValue: [ada(10_000_000n + 200_000n + reserve)] });
    expect(exact.nextState.owed).toEqual([ada(200_000_000n)]);
    const error = failure(() =>
      spend({ walletValue: [ada(10_000_000n + 200_000n + reserve - 1n)] }),
    );
    expect(error).toBeInstanceOf(BudgetError);
    expect(error).toMatchObject({ code: "reserve", asset: ADA });
  });

  it("keeps the continuation at the token reserve", () => {
    const walletValue = (usdmHeld: bigint) => [ada(1_000_000_000n), usdm(usdmHeld)];
    expect(() =>
      spend({ payments: [tokenPayment], walletValue: walletValue(50_100_000n) }),
    ).not.toThrow();
    const error = failure(() =>
      spend({ payments: [tokenPayment], walletValue: walletValue(50_099_999n) }),
    );
    expect(error).toMatchObject({ code: "reserve", asset: USDM });
  });

  it("charges the reserve after the settlement and the network fee leave", () => {
    const state = stateAt(PERIOD, [], [usdm(9_000_012_345n)]);
    const needed = 2_000_000n + 200_000n + 1_200_000n + 1_500_000n;
    const funded = (lovelace: bigint) => [ada(lovelace), usdm(51_000_001n)];
    expect(() =>
      spend({ state, payments: [tokenPayment], walletValue: funded(needed) }),
    ).not.toThrow();
    const error = failure(() =>
      spend({ state, payments: [tokenPayment], walletValue: funded(needed - 1n) }),
    );
    expect(error).toMatchObject({ code: "reserve", asset: ADA });
  });

  it("rejects a wallet that cannot cover the payment", () => {
    expect(
      failure(() => spend({ payments: [tokenPayment], walletValue: [ada(1_000_000_000n)] })),
    ).toMatchObject({ code: "reserve", asset: USDM });
    expect(failure(() => spend({ walletValue: [ada(5_000_000n)] }))).toMatchObject({
      code: "reserve",
      asset: ADA,
    });
  });

  it("clamps validUntil to the period end", () => {
    const plan = spend({ now: PERIOD - 30_000 });
    expect(plan.validFrom).toBe(PERIOD - 30_000);
    expect(plan.validUntil).toBe(PERIOD - 1);
    expect(plan.period).toBe(PERIOD);
  });

  it("opens a ten minute window when the period has room", () => {
    const plan = spend();
    expect(plan.validFrom).toBe(NOW);
    expect(plan.validUntil).toBe(NOW + 600_000);
  });

  it("agrees with the validator on both sides of the period boundary", () => {
    const { interval } = fixtureParams();
    const stale = stateAt(PERIOD, [], []);
    for (const now of [PERIOD - 600_001, PERIOD - 600_000, PERIOD - 2]) {
      const plan = spend({ now, state: stale });
      expect(plan.period).toBe(PERIOD);
      expect(plan.validUntil).toBe(PERIOD - 1);
      expect(plan.validUntil).toBeGreaterThan(plan.validFrom);
      expect(plan.validUntil).toBeLessThan(periodEnd(plan.validFrom, interval));
    }
    const next = spend({ now: PERIOD, state: stale });
    expect(next.period).toBe(PERIOD + DAY);
    expect(next.validUntil).toBe(PERIOD + 600_000);
    expect(next.nextState.spent).toEqual([ada(10_220_000n)]);
  });

  it("rejects a time with no room left for a validity window", () => {
    const stale = stateAt(PERIOD, [], []);
    expect(() => spend({ now: PERIOD - 1, state: stale })).toThrow(RangeError);
    expect(() => spend({ now: PERIOD - 2, state: stale })).not.toThrow();
    expect(() => spend({ now: PERIOD, state: stale })).not.toThrow();
  });

  it("rejects a payroll spend whose start margin leaves no window", () => {
    expect(() => spend({ config: withMargin(0), payments: [payroll] })).toThrow(RangeError);
    expect(() => spend({ config: withMargin(1), payments: [payroll] })).not.toThrow();
    expect(() => spend({ config: withMargin(0) })).not.toThrow();
  });

  it("rejects a settlement output without lovelace", () => {
    const due = stateAt(PERIOD, [], [usdm(10_000_000_000n)]);
    expect(() => spend({ state: due, payments: [], settleLovelace: 0n })).toThrow(RangeError);
    expect(() => spend({ state: due, payments: [], settleLovelace: 1n })).not.toThrow();
  });

  it("accepts a payroll payment whose assets are the bundle value in any order", () => {
    const reordered: Payment = { ...payroll, assets: [usdm(100_000_000n), ada(5_000_000n)] };
    const split: Payment = {
      ...payroll,
      assets: [ada(2_000_000n), ada(3_000_000n), usdm(100_000_000n)],
    };
    const expected = spend({ payments: [payroll] });
    expect(spend({ payments: [reordered] })).toEqual(expected);
    expect(spend({ payments: [split] })).toEqual(expected);
  });

  it("rejects a payroll payment whose assets differ from its vesting bundle", () => {
    const differing = (assets: AssetAmount[]): Payment => ({ ...payroll, assets });
    for (const assets of [
      [ada(5_000_000n), usdm(99_999_999n)],
      [ada(5_000_001n), usdm(100_000_000n)],
      [ada(5_000_000n)],
      [ada(5_000_000n), usdm(100_000_000n), usdm(1n)],
    ]) {
      expect(() => spend({ payments: [differing(assets)] })).toThrow(
        /payroll payment must equal the value of its vesting bundle/,
      );
    }
  });

  it("resets the spent amounts on the first spend of the next period", () => {
    const busy = stateAt(PERIOD, [ada(99_000_000n)], [ada(5_000n)]);
    const plan = spend({ now: PERIOD, state: busy });
    expect(plan.nextState).toEqual(stateAt(PERIOD + DAY, [ada(10_220_000n)], [ada(200_005_000n)]));
  });

  it("rejects a time before the period of the state", () => {
    const state = stateAt(PERIOD + DAY, [], []);
    expect(() => spend({ state })).toThrow(RangeError);
  });

  it("limits a payroll window to the start margin", () => {
    expect(spend({ payments: [payroll] }).validUntil).toBe(NOW + 600_000);
    const narrow = withMargin(300_000);
    expect(spend({ config: narrow, payments: [payroll] }).validUntil).toBe(NOW + 300_000);
    expect(spend({ config: narrow, payments: [vendor(ada(10_000_000n)), payroll] }).validUntil).toBe(
      NOW + 300_000,
    );
  });

  it("leaves the window of a vendor payment alone whatever the start margin", () => {
    expect(spend({ config: withMargin(300_000) }).validUntil).toBe(NOW + 600_000);
  });

  it("keeps the period end ahead of the start margin near the boundary", () => {
    const now = PERIOD - 100_000;
    const plan = spend({ config: withMargin(300_000), payments: [payroll], now });
    expect(plan.validUntil).toBe(PERIOD - 1);
    const early = spend({ config: withMargin(50_000), payments: [payroll], now });
    expect(early.validUntil).toBe(now + 50_000);
  });

  it("reports what is left of every budget after the spend", () => {
    expect(spend().remaining).toEqual([ada(89_780_000n), usdm(500_000_000n)]);
    expect(spend({ payments: [tokenPayment] }).remaining).toEqual([
      ada(97_796_000n),
      usdm(449_900_000n),
    ]);
    const later = spend({ state: stateAt(PERIOD, [ada(30_000_000n)], []) });
    expect(later.remaining).toEqual([ada(59_780_000n), usdm(500_000_000n)]);
  });

  it("sorts the paid and spent amounts in the validator's order", () => {
    const plan = spend({ payments: [vendor(usdm(50_000_000n), ada(2_000_000n))] });
    expect(plan.paid).toEqual([ada(2_000_000n), usdm(50_000_000n)]);
    expect(plan.nextState.spent).toEqual([ada(2_204_000n), usdm(50_100_000n)]);
  });

  it("does not touch its inputs", () => {
    const input: SpendInput = {
      state: EMPTY_STATE,
      config: fixtureConfig(),
      params: fixtureParams(),
      payments: [tokenPayment, payroll],
      walletValue: FUNDS,
      networkFee: 200_000n,
      now: NOW,
      settleLovelace: 1_200_000n,
    };
    const before = structuredClone(input);
    const plan = planSpend(input);
    expect(input).toEqual(before);
    expect(plan.nextState.spent).not.toBe(EMPTY_STATE.spent);
    expect(plan.nextState.period).toBe(PERIOD);
  });

  it("rejects a negative fee or a negative settlement lovelace", () => {
    expect(() => spend({ networkFee: -1n })).toThrow(RangeError);
    expect(() => spend({ settleLovelace: -1n })).toThrow(RangeError);
  });
});
