import { expect, it } from "vitest";

import type { TxContext } from "./chain.js";
import { publishReferenceScripts } from "./store.js";

it("refuses to publish an empty list of scripts", async () => {
  const untouched = new Proxy(
    {},
    {
      get: (_target, name) => {
        throw new Error(`The chain was read for ${String(name)}`);
      },
    },
  );
  const ctx = { provider: untouched, network: "preprod", payer: untouched } as unknown as TxContext;
  await expect(publishReferenceScripts(ctx, [])).rejects.toThrow(/no scripts to publish/);
});
