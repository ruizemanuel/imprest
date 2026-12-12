import { describe, expect, it } from "vitest";

import { depositProblems } from "./checks.js";
import { ADA, fixtureConfig, USDM } from "./testing/fixture.js";

const FUNDER = "e1".repeat(28);
const STRANGER = "b3".repeat(28);
const UNBUDGETED = { policyId: "c1".repeat(28), assetName: "4e4f" };

describe("a deposit checked before it is built", () => {
  it("lists every reason a deposit would be refused", () => {
    const config = fixtureConfig();
    expect(
      depositProblems(config, STRANGER, [
        { asset: ADA, amount: 0n },
        { asset: UNBUDGETED, amount: 5n },
      ]),
    ).toEqual([
      `The key ${STRANGER} is not one of the policy's funders, and funded_deposit only ` +
        "accepts a deposit a funder signs.",
      `${UNBUDGETED.policyId}${UNBUDGETED.assetName} has no budget in the policy, and a ` +
        "deposit can only add ADA and budgeted tokens.",
      "The deposit of ADA is 0, and every amount must be positive.",
    ]);

    expect(
      depositProblems(config, FUNDER, [
        { asset: ADA, amount: 50_000_000n },
        { asset: USDM, amount: 7n },
      ]),
    ).toEqual([]);
  });

  it("accepts ADA without a budget for it, as the validator does, and refuses an empty deposit", () => {
    const tokensOnly = { ...fixtureConfig(), budgets: [{ asset: USDM, amount: 100n }] };
    expect(depositProblems(tokensOnly, FUNDER, [{ asset: ADA, amount: 1n }])).toEqual([]);
    expect(depositProblems(tokensOnly, FUNDER, [])).toEqual(["The deposit lists no assets."]);
  });
});
