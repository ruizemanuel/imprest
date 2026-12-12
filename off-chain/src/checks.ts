import type { Credential, WalletConfig } from "@contracts-library/meshjs";
import { core } from "@meshsdk/core";

import type { AssetAmount, PolicyConfig } from "./data.js";
import type { Quorum } from "./quorum.js";
import { adaText, durationText } from "./text.js";

const unitOf = ({ policyId, assetName }: AssetAmount["asset"]) =>
  policyId === "" ? "ADA" : policyId + assetName;

export const FROZEN_KEY = "00".repeat(28);

export function freezeConfig(): WalletConfig {
  return { members: [FROZEN_KEY], threshold: 1 };
}

export const isFrozen = ({ members, threshold }: WalletConfig): boolean =>
  threshold === 1 && members.length === 1 && members[0] === FROZEN_KEY;

export class ConfigInvalidError extends Error {
  override readonly name = "ConfigInvalidError";

  constructor(readonly problems: string[]) {
    super(`The validator would refuse this policy. ${problems.join(" ")}`);
  }
}

function repeated<T>(items: readonly T[], key: (item: T) => string): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) twice.add(k);
    seen.add(k);
  }
  return [...twice];
}

function paidToKey(address: string): boolean {
  try {
    const payment = core.Address.fromBech32(address).getProps().paymentPart;
    return payment?.type === core.CredentialType.KeyHash;
  } catch {
    return false;
  }
}

const credentialText = ({ kind, hash }: Credential) => (kind === "key" ? hash : `script ${hash}`);

// One problem per conjunct of config_valid (on-chain/lib/imprest/config.ak), in its order.
export function configProblems(config: PolicyConfig): string[] {
  const problems: string[] = [];
  const { budgets, payees, payroll, maxTxFee, funders } = config;

  const sameAsset = repeated(budgets, ({ asset }) => unitOf(asset));
  if (sameAsset.length > 0) {
    problems.push(
      `The budgets list ${sameAsset.join(", ")} more than once, and each asset takes one cap.`,
    );
  }
  const negative = budgets.filter(({ amount }) => amount < 0n);
  if (negative.length > 0) {
    const caps = negative.map(({ asset, amount }) => `${unitOf(asset)} is ${amount}`);
    problems.push(`No cap can be negative, and the cap of ${caps.join(", of ")}.`);
  }
  const adaCap = budgets.find(({ asset }) => asset.policyId === "" && asset.assetName === "");
  if (adaCap === undefined) {
    problems.push(
      "The budgets have no ADA cap, and the ADA cap must cover the most a payment's network " +
        `fee may be, ${adaText(maxTxFee)} ADA.`,
    );
  } else if (adaCap.amount < maxTxFee) {
    problems.push(
      `The ADA cap, ${adaText(adaCap.amount)} ADA, is below the most a payment's network fee may ` +
        `be, ${adaText(maxTxFee)} ADA, so no payment could pay its fee.`,
    );
  }
  if (maxTxFee <= 0n) {
    problems.push(
      `The most a payment's network fee may be is ${adaText(maxTxFee)} ADA, and it must be more ` +
        "than 0.",
    );
  }
  const samePayee = repeated(payees, (payee) => payee);
  if (samePayee.length > 0) {
    problems.push(`The payees list ${samePayee.join(", ")} more than once.`);
  }
  const scripts = payees.filter((payee) => !paidToKey(payee));
  if (scripts.length > 0) {
    problems.push(
      `A payee must be an address paid to a key, and ${scripts.join(", ")} ` +
        `${scripts.length === 1 ? "is" : "are"} paid to a script.`,
    );
  }
  const sameEmployee = repeated(payroll.employees, credentialText);
  if (sameEmployee.length > 0) {
    problems.push(`The employees list ${sameEmployee.join(", ")} more than once.`);
  }
  if (payroll.minDuration <= 0) {
    problems.push(`The shortest vesting, ${durationText(payroll.minDuration)}, must be longer than 0.`);
  }
  if (payroll.minDuration > payroll.maxDuration) {
    problems.push(
      `The shortest vesting, ${durationText(payroll.minDuration)}, is longer than the longest, ` +
        `${durationText(payroll.maxDuration)}.`,
    );
  }
  if (payroll.startMargin < 0) {
    problems.push(`The start margin, ${durationText(payroll.startMargin)}, cannot be negative.`);
  }
  if (payroll.recoveryGrace <= 0) {
    problems.push(`The recovery grace, ${durationText(payroll.recoveryGrace)}, must be longer than 0.`);
  }
  const sameFunder = repeated(funders, (funder) => funder);
  if (sameFunder.length > 0) {
    problems.push(`The funders list ${sameFunder.join(", ")} more than once.`);
  }
  return problems;
}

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
