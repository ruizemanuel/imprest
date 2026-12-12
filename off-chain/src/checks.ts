import type { WalletConfig } from "@contracts-library/meshjs";

import { isFrozen } from "./account.js";
import type { AssetAmount, PolicyConfig } from "./data.js";
import type { Quorum } from "./quorum.js";

const unitOf = ({ policyId, assetName }: AssetAmount["asset"]) =>
  policyId === "" ? "ADA" : policyId + assetName;

// spec §7.5: funded_deposit needs a funder's signature and lets only budgeted tokens change in
// the wallet; ADA is never checked, so a deposit of ADA needs no budget for it.
export function depositProblems(
  config: PolicyConfig,
  funderKey: string,
  assets: readonly AssetAmount[],
): string[] {
  if (assets.length === 0) return ["The deposit lists no assets."];
  const problems: string[] = [];
  if (!config.funders.includes(funderKey)) {
    problems.push(
      `The key ${funderKey} is not one of the policy's funders, and funded_deposit only ` +
        "accepts a deposit a funder signs.",
    );
  }
  const budgeted = new Set(config.budgets.map(({ asset }) => unitOf(asset)));
  for (const { asset } of assets) {
    const unit = unitOf(asset);
    if (unit !== "ADA" && !budgeted.has(unit)) {
      problems.push(
        `${unit} has no budget in the policy, and a deposit can only add ADA and budgeted tokens.`,
      );
    }
  }
  for (const { asset, amount } of assets) {
    if (amount <= 0n) {
      problems.push(
        `The deposit of ${unitOf(asset)} is ${amount}, and every amount must be positive.`,
      );
    }
  }
  return problems;
}

export function quorumProblems(quorum: Quorum, keys: readonly string[]): string[] {
  const held = quorum.members.filter((member) => keys.includes(member));
  if (held.length >= quorum.threshold) return [];
  const others = quorum.members.filter((member) => !keys.includes(member));
  return [
    `The quorum signs with ${quorum.threshold} of its ${quorum.members.length} members, and ` +
      `the wallets given hold ${held.length}: give the wallets of ` +
      `${quorum.threshold - held.length} more of ${others.join(", ")}.`,
  ];
}

export function hotKeyProblem(config: WalletConfig, key: string): string | undefined {
  if (isFrozen(config)) {
    return "The account is frozen: no key can pay from it until its quorum sets a new hot key.";
  }
  if (!config.members.includes(key)) {
    const hot = config.members.length === 1 ? "the account's hot key" : "one of its hot keys";
    return (
      `This wallet's key ${key} is not ${hot}, ${config.members.join(", ")}: connect the ` +
      "wallet that holds the hot key."
    );
  }
  if (config.threshold > 1) {
    return (
      `A payment from this account needs ${config.threshold} of its ${config.members.length} ` +
      "hot keys to sign, and this page signs with one wallet."
    );
  }
  return undefined;
}
