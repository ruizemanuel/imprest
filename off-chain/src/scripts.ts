import { paramsToData, type SettingsParams } from "@contracts-library/meshjs";
import {
  applyCborEncoding,
  applyParamsToScript,
  type Data,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  serializeRewardAddress,
} from "@meshsdk/core";

import { findValidator } from "./blueprint.js";
import {
  type BudgetParams,
  budgetParamsToData,
  type DepositParams,
  depositParamsToData,
} from "./data.js";

export function scriptStoreScript(): PlutusScript {
  return {
    version: "V3",
    code: applyCborEncoding(findValidator("script_store.script_store.else").compiledCode),
  };
}

export function scriptStoreAddress(networkId: 0 | 1): string {
  return serializePlutusScript(scriptStoreScript(), undefined, networkId).address;
}

// Mesh writes a map parameter with an indefinite length. Only budget_policy has one
// (settle_thresholds), so only its hash differs from `aiken blueprint apply`'s.
function parameterized(title: string, params: Data[]): PlutusScript {
  return {
    version: "V3",
    code: applyParamsToScript(findValidator(title).compiledCode, params, "Mesh"),
  };
}

export function budgetPolicyScript(p: BudgetParams): PlutusScript {
  return parameterized("budget_policy.budget_policy.else", [budgetParamsToData(p)]);
}

export function fundedDepositScript(p: DepositParams): PlutusScript {
  return parameterized("funded_deposit.funded_deposit.else", [depositParamsToData(p)]);
}

export function policySettingsScript(p: SettingsParams): PlutusScript {
  return parameterized("policy_settings.policy_settings.else", paramsToData(p));
}

export function scriptHash(s: PlutusScript): string {
  return resolveScriptHash(s.code, s.version);
}

export function scriptRewardAddress(s: PlutusScript, networkId: 0 | 1): string {
  return serializeRewardAddress(scriptHash(s), true, networkId);
}
