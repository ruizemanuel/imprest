import { DEFAULT_PROTOCOL_PARAMETERS } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import type { PolicyConfig } from "../data.js";
import { ADA, fixtureConfig } from "./fixture.js";
import { payingAccount, vendorPayments, vestings } from "./scenarios.js";

const QUORUM = { kind: "script", hash: "a1".repeat(28) } as const;
const token = (k: number) => ({ policyId: "c1".repeat(28), assetName: k.toString(16).padStart(2, "0") });
const withTokens = (n: number): PolicyConfig => ({
  ...fixtureConfig(),
  budgets: [
    { asset: ADA, amount: 100_000_000n },
    ...Array.from({ length: n }, (_, k) => ({ asset: token(k), amount: 1_000_000n })),
  ],
});
const accountOf = (config: PolicyConfig) =>
  payingAccount(config, QUORUM, DEFAULT_PROTOCOL_PARAMETERS);

describe("the scenarios of spec/measurements.md", () => {
  it("refuse a policy with fewer than three budgeted tokens, no payee or no employee, naming each", () => {
    const bare: PolicyConfig = {
      ...fixtureConfig(),
      payees: [],
      payroll: { ...fixtureConfig().payroll, employees: [] },
    };
    expect(() => accountOf(bare)).toThrow(
      "The scenarios of spec/measurements.md need a policy with 3 budgeted tokens, and it budgets 1, " +
        "a payee, an employee: measure an account whose policy has them",
    );
    expect(() => accountOf(withTokens(2))).toThrow("3 budgeted tokens, and it budgets 2:");
  });

  it("pay the last payee and employee of the policy, and its tokens but not ADA", () => {
    const config = withTokens(3);
    const a = accountOf(config);
    expect(a.payee).toBe(config.payees[1]);
    expect(a.employee).toEqual(config.payroll.employees[0]);
    expect(a.tokens).toEqual([token(0), token(1), token(2)]);

    const [settling, plain] = vendorPayments(a, 2, 0, true);
    expect(settling!.assets).toEqual([{ asset: ADA, amount: 600_000_000n }]);
    expect(plain!.assets).toEqual([{ asset: ADA, amount: 2_000_000n }]);
    const [carrying] = vendorPayments(a, 1, 3, false);
    expect(carrying!.assets.slice(1)).toEqual(
      [token(0), token(1), token(2)].map((asset) => ({ asset, amount: 1_000n })),
    );

    const [vesting] = vestings(a, 1, 1_000_000, false);
    expect(vesting).toMatchObject({
      kind: "payroll",
      datum: { beneficiary: config.payroll.employees[0], locker: QUORUM, startTime: 1_600_000 },
    });
  });
});
