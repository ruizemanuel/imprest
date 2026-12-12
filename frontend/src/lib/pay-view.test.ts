import type { SpendPlan } from "imprest-off-chain";
import { describe, expect, it } from "vitest";

import { bundleOf, durationOf, ordersOf, parseQuantity, planView, type Row, splitDuration } from "./pay-view";

const ADA = { policyId: "", assetName: "" };
const TEST_USD = {
  policyId: "4cc66b8013dcbe41d30feb1326b9e2a39b746488a8b4cb10a97edf7f",
  assetName: "54657374555344",
};
const UNTIL = Date.UTC(2026, 11, 12, 16, 0);

describe("a payment's plan, shown before it is signed", () => {
  it("shows what is paid, the operator's fee, a settlement, the network fee and what is left", () => {
    const plan: SpendPlan = {
      validFrom: UNTIL - 600_000,
      validUntil: UNTIL,
      period: Date.UTC(2026, 11, 13),
      paid: [
        { asset: ADA, amount: 12_500_000n },
        { asset: TEST_USD, amount: 40n },
      ],
      settlement: [{ asset: ADA, amount: 2_000_000n }],
      nextState: { period: Date.UTC(2026, 11, 13), spent: [], owed: [] },
      remaining: [
        { asset: ADA, amount: 480_000_000n },
        { asset: TEST_USD, amount: 1_960n },
      ],
    };
    const view = planView({ plan, fee: 412_345n }, 20);
    const shown = (amounts: { quantity: string; asset: string }[]) =>
      amounts.map(({ quantity, asset }) => `${quantity} ${asset}`);
    expect(shown(view.paid)).toEqual(["12.5 ADA", "40 TestUSD"]);
    expect(shown(view.operatorFee)).toEqual(["0.025 ADA", "1 TestUSD"]);
    expect(view.feePercent).toBe("0.2%");
    expect(shown(view.settlement)).toEqual(["2 ADA"]);
    expect(view.networkFee).toBe("0.412345");
    expect(shown(view.remaining)).toEqual(["480 ADA", "1,960 TestUSD"]);
    expect(view.validUntil).toBe(UNTIL);

    expect(planView({ plan: { ...plan, settlement: null }, fee: 1n }, 20).settlement).toEqual([]);
  });

  it("reads ADA with up to six decimals and tokens as whole numbers", () => {
    expect(parseQuantity(ADA, "12.5")).toBe(12_500_000n);
    expect(parseQuantity(ADA, " 1,000 ")).toBe(1_000_000_000n);
    expect(parseQuantity(ADA, "")).toBe(0n);
    expect(parseQuantity(TEST_USD, "40")).toBe(40n);
    expect(() => parseQuantity(ADA, "1.1234567")).toThrow(
      "1.1234567 is not an amount of ADA: write it with at most six decimals",
    );
    expect(() => parseQuantity(TEST_USD, "2.5")).toThrow("2.5 is not an amount of TestUSD: write a whole number");
    expect(() => parseQuantity(ADA, "-3")).toThrow("-3 is not an amount of ADA");
  });

  it("drops the fields left empty or at zero from a bundle", () => {
    expect(
      bundleOf([
        { asset: ADA, text: "10" },
        { asset: TEST_USD, text: "" },
      ]),
    ).toEqual([{ asset: ADA, amount: 10_000_000n }]);
    expect(bundleOf([{ asset: TEST_USD, text: "0" }])).toEqual([]);
  });

  it("reads a duration in minutes, hours or days", () => {
    expect(durationOf("10", "minutes")).toBe(600_000);
    expect(durationOf("2", "hours")).toBe(7_200_000);
    expect(durationOf("31", "days")).toBe(2_678_400_000);
    expect(() => durationOf("1.5", "days")).toThrow("1.5 is not a whole number of days");
    expect(() => durationOf("0", "minutes")).toThrow("0 is not a whole number of minutes");
  });
});

describe("the rows of the pay form", () => {
  const units = ["lovelace", TEST_USD.policyId + TEST_USD.assetName];
  const PAYEE = "addr_test1qryem3e0dqm98yn0macgt084mypdkdvuk7j46pm8xupzhdntcahqva96t6rlwvhy0k5nu34n9lusw7l2gaafau4x7x0s2rhlz7";
  const EMPLOYEE = "04ab9c3c3a5800466cbcd71ba55a5022551ec48848c837ad0771cbb8";

  it("turns each row into the payment it asks for", () => {
    const rows: Row[] = [
      { id: 1, kind: "payee", address: PAYEE, amounts: { lovelace: "12.5" } },
      {
        id: 2,
        kind: "payroll",
        employee: `key ${EMPLOYEE}`,
        amounts: { lovelace: "10", [units[1]!]: "25" },
        duration: "10",
        durationUnit: "minutes",
        grace: "31",
        graceUnit: "days",
      },
    ];
    expect(ordersOf(rows, units)).toEqual([
      { kind: "vendor", address: PAYEE, assets: [{ asset: ADA, amount: 12_500_000n }] },
      {
        kind: "payroll",
        employee: { kind: "key", hash: EMPLOYEE },
        assets: [
          { asset: ADA, amount: 10_000_000n },
          { asset: TEST_USD, amount: 25n },
        ],
        durationMs: 600_000,
        recoveryGraceMs: 2_678_400_000,
      },
    ]);
  });

  it("names the row that pays nothing or has no one to pay", () => {
    expect(() => ordersOf([{ id: 1, kind: "payee", address: PAYEE, amounts: { lovelace: "0" } }], units)).toThrow(
      "Payment 1 pays nothing: fill in at least one amount.",
    );
    expect(() => ordersOf([{ id: 1, kind: "payee", address: "", amounts: { lovelace: "1" } }], units)).toThrow(
      "Payment 1 has no payee: choose one.",
    );
    expect(() => ordersOf([], units)).toThrow("Add a payment first.");
  });

  it("writes a policy's duration in the largest unit that divides it", () => {
    expect(splitDuration(600_000, "up")).toEqual({ text: "10", unit: "minutes" });
    expect(splitDuration(2_678_400_000, "down")).toEqual({ text: "31", unit: "days" });
    expect(splitDuration(7_200_000, "up")).toEqual({ text: "2", unit: "hours" });
    expect(splitDuration(90_000, "up")).toEqual({ text: "2", unit: "minutes" });
    expect(splitDuration(90_000, "down")).toEqual({ text: "1", unit: "minutes" });
  });
});
