import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { HOT_KEY_FILE, hotKeyOf, type PublishedKey } from "./attack-view";

export function publishedKey(frontendDir: string): PublishedKey | undefined {
  const deployments = path.resolve(frontendDir, "..", "deployments", "preprod");
  if (!existsSync(path.join(deployments, "open.json"))) {
    throw new Error(
      `${deployments} holds no open.json, so the page cannot tell whether the hot key is ` +
        "published: build the frontend from its own folder",
    );
  }
  const file = path.join(deployments, HOT_KEY_FILE);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  return { cborHex: hotKeyOf(text), file: text };
}
