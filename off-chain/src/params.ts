import type { Credential } from "@contracts-library/meshjs";
import { deserializeAddress } from "@meshsdk/core";

import type { AssetClass, BudgetParams } from "./data.js";

export const MAX_FEE_BPS = 100;
export const MAX_SETTLE_MIN_LOVELACE = 3_000_000n;

export type ParamsField = keyof Pick<
  BudgetParams,
  "interval" | "feeBps" | "feeAddress" | "settleThresholds" | "settleMinLovelace"
>;

export class ParamsInvalidError extends Error {
  override readonly name = "ParamsInvalidError";

  constructor(
    readonly field: ParamsField,
    message: string,
  ) {
    super(message);
  }
}

function paymentCredentialOf(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  return scriptHash !== ""
    ? { kind: "script", hash: scriptHash }
    : { kind: "key", hash: pubKeyHash };
}

const sameCredential = (a: Credential, b: Credential) => a.kind === b.kind && a.hash === b.hash;

const assetLabel = ({ policyId, assetName }: AssetClass) =>
  policyId === "" && assetName === "" ? "ADA" : `${policyId}.${assetName}`;

// budget_policy's registration runs params_valid, so a swap to parameters that fail it would be
// refused only after their instance's reference script was already published and paid for.
export function assertParamsValid(p: BudgetParams): void {
  if (!Number.isSafeInteger(p.interval) || p.interval <= 0) {
    throw new ParamsInvalidError(
      "interval",
      `interval must be a whole number of milliseconds above 0, got ${p.interval}`,
    );
  }
  if (!Number.isSafeInteger(p.feeBps) || p.feeBps < 0) {
    throw new ParamsInvalidError(
      "feeBps",
      `feeBps must be a whole number of at least 0, got ${p.feeBps}`,
    );
  }
  if (p.feeBps > MAX_FEE_BPS) {
    throw new ParamsInvalidError(
      "feeBps",
      `feeBps must be at most ${MAX_FEE_BPS} (1%), got ${p.feeBps}`,
    );
  }
  const keys = p.settleThresholds.map(({ asset }) => `${asset.policyId}.${asset.assetName}`);
  const repeated = keys.findIndex((key, k) => keys.indexOf(key) !== k);
  if (repeated !== -1) {
    throw new ParamsInvalidError(
      "settleThresholds",
      `settleThresholds lists ${assetLabel(p.settleThresholds[repeated]!.asset)} more than once`,
    );
  }
  const nonPositive = p.settleThresholds.find(({ amount }) => amount <= 0n);
  if (nonPositive !== undefined) {
    throw new ParamsInvalidError(
      "settleThresholds",
      `Every settle threshold must be above 0, got ${nonPositive.amount} for ` +
        assetLabel(nonPositive.asset),
    );
  }
  if (!p.settleThresholds.some(({ asset }) => asset.policyId === "" && asset.assetName === "")) {
    throw new ParamsInvalidError(
      "settleThresholds",
      "settleThresholds must give ADA a threshold, since every output carries ADA",
    );
  }
  if (p.settleMinLovelace < 0n) {
    throw new ParamsInvalidError(
      "settleMinLovelace",
      `settleMinLovelace must be at least 0, got ${p.settleMinLovelace}`,
    );
  }
  if (p.settleMinLovelace > MAX_SETTLE_MIN_LOVELACE) {
    throw new ParamsInvalidError(
      "settleMinLovelace",
      `settleMinLovelace must be at most ${MAX_SETTLE_MIN_LOVELACE}, got ${p.settleMinLovelace}`,
    );
  }
  const fee = paymentCredentialOf(p.feeAddress);
  if (sameCredential(fee, p.wallet)) {
    throw new ParamsInvalidError(
      "feeAddress",
      `feeAddress ${p.feeAddress} pays to the wallet's own credential, where no settlement ` +
        "could be made",
    );
  }
  if (sameCredential(fee, { kind: "script", hash: p.vestingHash })) {
    throw new ParamsInvalidError(
      "feeAddress",
      `feeAddress ${p.feeAddress} pays to the linear_vesting script, where a settlement, which ` +
        "carries no datum, would be locked for good",
    );
  }
}
