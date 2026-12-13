import { describe, expect, it } from "vitest";

import { configProblems, depositProblems, hotKeyProblem, quorumProblems } from "./checks.js";
import type { PolicyConfig } from "./data.js";
import { freezeConfig } from "./governance.js";
import { ADA, ADDRESSES, fixtureConfig, USDM } from "./testing/fixture.js";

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

describe("a policy checked against config_valid before it is proposed", () => {
  const config = fixtureConfig;
  const withPayroll = (payroll: Partial<PolicyConfig["payroll"]>): PolicyConfig => ({
    ...config(),
    payroll: { ...config().payroll, ...payroll },
  });
  const usdmBudget = { asset: USDM, amount: 500_000_000n };

  it("mirrors config_valid on every vector the Aiken tests use", () => {
    const valid: Record<string, PolicyConfig> = {
      fixture: config(),
      "ADA cap equal to the max tx fee": {
        ...config(),
        budgets: [{ asset: ADA, amount: config().maxTxFee }, usdmBudget],
      },
      "zero cap": {
        ...config(),
        budgets: [
          { asset: ADA, amount: 100_000_000n },
          { asset: USDM, amount: 0n },
        ],
      },
      "equal min and max duration": withPayroll({ minDuration: config().payroll.maxDuration }),
      "zero start margin": withPayroll({ startMargin: 0 }),
    };
    const invalid: Record<string, PolicyConfig> = {
      "duplicate budget asset": {
        ...config(),
        budgets: [...config().budgets, { asset: USDM, amount: 1n }],
      },
      "negative cap": {
        ...config(),
        budgets: [
          { asset: ADA, amount: 100_000_000n },
          { asset: USDM, amount: -1n },
        ],
      },
      "missing ADA budget": { ...config(), budgets: [usdmBudget] },
      "ADA cap below max tx fee": {
        ...config(),
        budgets: [{ asset: ADA, amount: config().maxTxFee - 1n }, usdmBudget],
      },
      "script payee": { ...config(), payees: [...config().payees, ADDRESSES.script] },
      "duplicate payee": { ...config(), payees: [...config().payees, config().payees[0]!] },
      "duplicate employee": withPayroll({
        employees: [...config().payroll.employees, ...config().payroll.employees],
      }),
      "zero min duration": withPayroll({ minDuration: 0 }),
      "min above max duration": withPayroll({ minDuration: config().payroll.maxDuration + 1 }),
      "negative start margin": withPayroll({ startMargin: -1 }),
      "zero recovery grace": withPayroll({ recoveryGrace: 0 }),
      "zero max tx fee": { ...config(), maxTxFee: 0n },
      "duplicate funder": { ...config(), funders: [...config().funders, ...config().funders] },
    };
    for (const [name, policy] of Object.entries(valid)) {
      expect(configProblems(policy), name).toEqual([]);
    }
    for (const [name, policy] of Object.entries(invalid)) {
      expect(configProblems(policy), name).toHaveLength(1);
    }
  });

  it("names each problem of an invalid policy", () => {
    const employee = config().payroll.employees[0]!;
    const usdm = USDM.policyId + USDM.assetName;
    const broken: PolicyConfig = {
      budgets: [
        { asset: ADA, amount: 500_000n },
        { asset: USDM, amount: -5n },
        { asset: USDM, amount: 7n },
      ],
      payees: [ADDRESSES.vendor, ADDRESSES.vendor, ADDRESSES.script],
      payroll: {
        employees: [employee, employee],
        minDuration: 0,
        maxDuration: 60_000,
        startMargin: -1,
        recoveryGrace: 0,
      },
      maxTxFee: 1_000_000n,
      funders: [FUNDER, FUNDER],
    };
    expect(configProblems(broken)).toEqual([
      `The budgets list ${usdm} more than once, and each asset takes one cap.`,
      `No cap can be negative, and the cap of ${usdm} is -5.`,
      "The ADA cap, 0.5 ADA, is below the most a payment's network fee may be, " +
        "1 ADA, so no payment could pay its fee.",
      `The payees list ${ADDRESSES.vendor} more than once.`,
      `A payee must be an address paid to a key, and ${ADDRESSES.script} is paid to a script.`,
      `The employees list ${employee.hash} more than once.`,
      "The shortest vesting, 0 ms, must be longer than 0.",
      "The start margin, -1 ms, cannot be negative.",
      "The recovery grace, 0 ms, must be longer than 0.",
      `The funders list ${FUNDER} more than once.`,
    ]);

    expect(
      configProblems({
        ...config(),
        budgets: [usdmBudget],
        maxTxFee: 0n,
        payroll: { ...config().payroll, minDuration: 5_000, maxDuration: 4_000 },
      }),
    ).toEqual([
      "The budgets have no ADA cap, and the ADA cap must cover the most a payment's network " +
        "fee may be, 0 ADA.",
      "The most a payment's network fee may be is 0 ADA, and it must be more than 0.",
      "The shortest vesting, 5 seconds, is longer than the longest, 4 seconds.",
    ]);
  });
});
