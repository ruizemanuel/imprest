import { describe, expect, it } from "vitest";

import { freezeConfig } from "./account.js";
import { depositProblems, hotKeyProblem, quorumProblems } from "./checks.js";
import { ADA, fixtureConfig, USDM } from "./testing/fixture.js";

const FUNDER = "e1".repeat(28);
const STRANGER = "b3".repeat(28);
const HOT = "d4".repeat(28);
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

describe("a create checked before anything is sent", () => {
  const members = ["a1", "a2", "a3"].map((byte) => byte.repeat(28));
  const quorum = { members, threshold: 2 };

  it("names the members still missing when the wallets given hold fewer than the threshold", () => {
    expect(quorumProblems(quorum, [members[1]!, STRANGER])).toEqual([
      "The quorum signs with 2 of its 3 members, and the wallets given hold 1: give the " +
        `wallets of 1 more of ${members[0]}, ${members[2]}.`,
    ]);
    expect(quorumProblems(quorum, [STRANGER])).toEqual([
      "The quorum signs with 2 of its 3 members, and the wallets given hold 0: give the " +
        `wallets of 2 more of ${members.join(", ")}.`,
    ]);
  });

  it("accepts wallets that hold the threshold, whoever else they hold", () => {
    expect(quorumProblems(quorum, [STRANGER, members[2]!, members[0]!])).toEqual([]);
    expect(quorumProblems(quorum, members)).toEqual([]);
  });
});

describe("a browser wallet checked against the account's WalletConfig", () => {
  it("says when the wallet's key is not the hot key, and when the account is frozen", () => {
    expect(hotKeyProblem({ members: [HOT], threshold: 1 }, HOT)).toBeUndefined();
    expect(hotKeyProblem({ members: [STRANGER, HOT], threshold: 1 }, HOT)).toBeUndefined();
    expect(hotKeyProblem({ members: [HOT], threshold: 1 }, STRANGER)).toBe(
      `This wallet's key ${STRANGER} is not the account's hot key, ${HOT}: connect the ` +
        "wallet that holds the hot key.",
    );
    expect(hotKeyProblem(freezeConfig(), HOT)).toBe(
      "The account is frozen: no key can pay from it until its quorum sets a new hot key.",
    );
    expect(hotKeyProblem({ members: [HOT, STRANGER], threshold: 2 }, HOT)).toBe(
      "A payment from this account needs 2 of its 2 hot keys to sign, and this page signs " +
        "with one wallet.",
    );
  });
});
