import { deserializeAddress, resolveScriptHash } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { findValidator, hasBundledBlueprint } from "./blueprint.js";
import {
  budgetPolicyScript,
  fundedDepositScript,
  policySettingsScript,
  scriptHash,
  scriptRewardAddress,
  scriptStoreAddress,
  scriptStoreScript,
} from "./scripts.js";
import { fixtureDepositParams, fixtureParams } from "./testing/fixture.js";

describe("script_store", () => {
  it.runIf(hasBundledBlueprint())("script_store hash matches the blueprint", () => {
    expect(resolveScriptHash(scriptStoreScript().code, "V3")).toBe(
      findValidator("script_store.script_store.else").hash,
    );
  });

  it.runIf(hasBundledBlueprint())("lives at a script address on each network", () => {
    expect(scriptStoreAddress(0).startsWith("addr_test1")).toBe(true);
    expect(scriptStoreAddress(1).startsWith("addr1")).toBe(true);
  });

  it.runIf(hasBundledBlueprint())("rejects a title the blueprint does not have", () => {
    expect(() => findValidator("script_store")).toThrow(/not found/);
  });
});

const settingsParams = {
  seedUtxo: { txHash: "01".repeat(32), outputIndex: 0 },
  proposeAuth: { kind: "script", hash: "a4".repeat(28) },
  applyAuth: { kind: "script", hash: "a4".repeat(28) },
  applyDelay: 86_400_000,
  settingsTokenName: "73657474696e6773",
} as const;

describe.runIf(hasBundledBlueprint())("parameterized scripts", () => {
  it("policy_settings spend and mint share one hash", () => {
    expect(findValidator("policy_settings.policy_settings.spend").hash).toBe(
      findValidator("policy_settings.policy_settings.mint").hash,
    );
  });

  it("parameterized budget policy hash changes with fee_bps", () => {
    const base = fixtureParams();
    const same = scriptHash(budgetPolicyScript({ ...base }));
    expect(scriptHash(budgetPolicyScript(base))).toBe(same);
    expect(scriptHash(budgetPolicyScript({ ...base, feeBps: base.feeBps + 1 }))).not.toBe(same);
  });

  it("the parameters, not the blueprint, decide the budget policy hash", () => {
    const hash = scriptHash(budgetPolicyScript(fixtureParams()));
    expect(hash).not.toBe(findValidator("budget_policy.budget_policy.withdraw").hash);
    expect(hash).toMatch(/^[0-9a-f]{56}$/);
  });

  it("funded deposit hash changes with the wallet it is pinned to", () => {
    const base = fixtureDepositParams();
    const other = { ...base, wallet: { kind: "script", hash: "b2".repeat(28) } } as const;
    expect(scriptHash(fundedDepositScript(other))).not.toBe(scriptHash(fundedDepositScript(base)));
  });

  it("policy settings hash changes with the seed UTxO", () => {
    const other = { ...settingsParams, seedUtxo: { txHash: "02".repeat(32), outputIndex: 0 } };
    expect(scriptHash(policySettingsScript(other))).not.toBe(
      scriptHash(policySettingsScript(settingsParams)),
    );
  });

  it("budget policy hash with the fixture params is the one Mesh gives", () => {
    expect(scriptHash(budgetPolicyScript(fixtureParams()))).toBe(
      "a8e5cf217db271b38ff4fee5b2a4de2c1e30160535dbefcfdfea5981",
    );
  });

  it("funded deposit hash with the fixture params is pinned", () => {
    expect(scriptHash(fundedDepositScript(fixtureDepositParams()))).toBe(
      "b820eab67c9a8efe08a2023e715b48dd57d8818784806921fa02764b",
    );
  });

  it("policy settings hash with the test params is pinned", () => {
    expect(scriptHash(policySettingsScript(settingsParams))).toBe(
      "540df1ddf2268d8d0aa64d36a8653d4f4ad8266bd51cfb63328419b0",
    );
  });

  it("instantiates the three scripts as Plutus V3", () => {
    for (const script of [
      budgetPolicyScript(fixtureParams()),
      fundedDepositScript(fixtureDepositParams()),
      policySettingsScript(settingsParams),
    ]) {
      expect(script.version).toBe("V3");
      expect(resolveScriptHash(script.code, script.version)).toBe(scriptHash(script));
    }
  });

  it("a script's reward address is a script stake address on each network", () => {
    const script = budgetPolicyScript(fixtureParams());
    const test = scriptRewardAddress(script, 0);
    const main = scriptRewardAddress(script, 1);
    expect(test.startsWith("stake_test17")).toBe(true);
    expect(main.startsWith("stake17")).toBe(true);
    expect(deserializeAddress(test).scriptHash).toBe(scriptHash(script));
    expect(deserializeAddress(main).scriptHash).toBe(scriptHash(script));
  });
});
