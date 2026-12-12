import { type AccountStatus, freezeConfig, periodEnd } from "imprest-off-chain";
import { describe, expect, it } from "vitest";

import { DEPLOYED } from "./deployments";
import { statusView } from "./status-view";

const d = DEPLOYED.demo;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 12, 15, 30);
const HOT = d.hotKey;
const NEW_HOT = "0123456789abcdef0123456789abcdef0123456789abcdef01234567";
const TEST_USD = {
  policyId: "4cc66b8013dcbe41d30feb1326b9e2a39b746488a8b4cb10a97edf7f",
  assetName: "54657374555344",
};
const ADA = { policyId: "", assetName: "" };
const NFT = { policyId: d.wallet.scriptHash, assetName: d.wallet.tokenName };

function status(overrides: Partial<AccountStatus> = {}): AccountStatus {
  return {
    walletUtxo: {
      input: { txHash: "c166a75b6c9463c69c721d1308e9a1ab6abe9467d62d36fd0d666063a06b07cc", outputIndex: 0 },
      output: {
        address: d.wallet.address,
        amount: [
          { unit: "lovelace", quantity: "1484250000" },
          { unit: NFT.policyId + NFT.assetName, quantity: "1" },
          { unit: TEST_USD.policyId + TEST_USD.assetName, quantity: "9990" },
        ],
      },
    },
    balance: [
      { asset: ADA, amount: 1_484_250_000n },
      { asset: NFT, amount: 1n },
      { asset: TEST_USD, amount: 9_990n },
    ],
    state: {
      period: periodEnd(NOW, DAY),
      spent: [
        { asset: ADA, amount: 15_750_000n },
        { asset: TEST_USD, amount: 10n },
      ],
      owed: [{ asset: ADA, amount: 300_000_000n }],
    },
    config: {
      budgets: [
        { asset: ADA, amount: 500_000_000n },
        { asset: TEST_USD, amount: 2_000n },
      ],
      payees: ["addr_test1qryem3e0dqm98yn0macgt084mypdkdvuk7j46pm8xupzhdntcahqva96t6rlwvhy0k5nu34n9lusw7l2gaafau4x7x0s2rhlz7"],
      payroll: {
        employees: [{ kind: "key", hash: "04ab9c3c3a5800466cbcd71ba55a5022551ec48848c837ad0771cbb8" }],
        minDuration: 600_000,
        maxDuration: 31 * DAY,
        startMargin: 600_000,
        recoveryGrace: 31 * DAY,
      },
      maxTxFee: 2_000_000n,
      funders: ["31ad8aac013f6ce72461759a9f5f18e4058b64e7f770779f9984d278"],
    },
    walletConfig: { members: [HOT], threshold: 1 },
    frozen: false,
    remaining: [
      { asset: ADA, amount: 484_250_000n },
      { asset: TEST_USD, amount: 1_990n },
    ],
    owedWhole: [{ asset: ADA, amount: 30_000n }],
    pendingAccountConfig: null,
    pendingPolicy: null,
    ...overrides,
  };
}

describe("statusView", () => {
  it("leaves the wallet NFT out of the balance", () => {
    const view = statusView(status(), d, NOW);
    expect(view.balance).toEqual([
      { unit: "lovelace", asset: "ADA", policyId: "", quantity: "1,484.25" },
      { unit: TEST_USD.policyId + TEST_USD.assetName, asset: "TestUSD", policyId: TEST_USD.policyId, quantity: "9,990" },
    ]);
  });

  it("shows each budget's cap, what this period spent and what is left", () => {
    const view = statusView(status(), d, NOW);
    expect(view.periodEnd).toBe(Date.UTC(2026, 11, 13));
    expect(view.budgets.map(({ asset, cap, spent, remaining, usedShare }) => ({ asset, cap, spent, remaining, usedShare }))).toEqual([
      { asset: "ADA", cap: "500", spent: "15.75", remaining: "484.25", usedShare: 0.0315 },
      { asset: "TestUSD", cap: "2,000", spent: "10", remaining: "1,990", usedShare: 0.005 },
    ]);
    expect(view.feeOwed).toEqual([{ unit: "lovelace", asset: "ADA", policyId: "", quantity: "0.03" }]);

    const lastPeriod = statusView(status(), d, NOW + DAY);
    expect(lastPeriod.budgets.map(({ spent, remaining }) => [spent, remaining])).toEqual([
      ["0", "500"],
      ["0", "2,000"],
    ]);
  });

  it("shows a frozen account and its pending change", () => {
    const view = statusView(
      status({
        walletConfig: freezeConfig(),
        frozen: true,
        pendingAccountConfig: { value: { members: [NEW_HOT], threshold: 1 }, applyAfter: NOW + 600_000 },
      }),
      d,
      NOW,
    );
    expect(view.frozen).toBe(true);
    expect(view.signers).toEqual({ frozen: true, members: [], threshold: 0 });
    expect(view.pending).toEqual([
      {
        kind: "account",
        applyAfter: NOW + 600_000,
        signers: { frozen: false, members: [NEW_HOT], threshold: 1 },
      },
    ]);
  });

  it("lists the payees, employees and funders, and a pending policy", () => {
    const next = { ...status().config, payees: [], funders: [] };
    const view = statusView(status({ pendingPolicy: { value: next, applyAfter: NOW + 1 } }), d, NOW);
    expect(view.policy.payees).toEqual(status().config.payees);
    expect(view.policy.employees).toEqual(["key 04ab9c3c3a5800466cbcd71ba55a5022551ec48848c837ad0771cbb8"]);
    expect(view.policy.funders).toEqual(["31ad8aac013f6ce72461759a9f5f18e4058b64e7f770779f9984d278"]);
    expect(view.policy.maxTxFee).toBe("2");
    expect(view.quorum).toEqual({ members: d.quorum.members, threshold: 2 });
    expect(view.pending).toMatchObject([{ kind: "policy", applyAfter: NOW + 1, policy: { payees: [], funders: [] } }]);
  });
});
