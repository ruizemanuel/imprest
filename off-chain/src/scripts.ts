import { applyCborEncoding, type PlutusScript, serializePlutusScript } from "@meshsdk/core";

import { findValidator } from "./blueprint.js";

export function scriptStoreScript(): PlutusScript {
  return {
    version: "V3",
    code: applyCborEncoding(findValidator("script_store.script_store.else").compiledCode),
  };
}

export function scriptStoreAddress(networkId: 0 | 1): string {
  return serializePlutusScript(scriptStoreScript(), undefined, networkId).address;
}
