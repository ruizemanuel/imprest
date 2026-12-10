import { resolveScriptHash } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { findValidator, hasBundledBlueprint } from "./blueprint.js";
import { scriptStoreAddress, scriptStoreScript } from "./scripts.js";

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
