import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { HOT_KEY_FILE } from "./attack-view";
import { publishedKey } from "./published-key";

const KEY = `5820${"7a".repeat(32)}`;
const KEY_FILE = JSON.stringify({ type: "PaymentSigningKeyShelley_ed25519", cborHex: KEY });

describe("the hot key the Break it page is built with", () => {
  const root = mkdtempSync(path.join(tmpdir(), "imprest-published-key-"));
  const frontend = path.join(root, "frontend");
  const deployments = path.join(root, "deployments", "preprod");
  mkdirSync(frontend);
  mkdirSync(deployments, { recursive: true });
  writeFileSync(path.join(deployments, "open.json"), "{}\n");
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("is published once its file is next to the open account's", () => {
    expect(publishedKey(frontend)).toBeUndefined();
    writeFileSync(path.join(deployments, HOT_KEY_FILE), KEY_FILE);
    expect(publishedKey(frontend)).toEqual({ cborHex: KEY, file: KEY_FILE });
  });

  it("stops a build run from another folder, rather than call the key unpublished", () => {
    expect(() => publishedKey(root)).toThrow(
      `${path.join(path.dirname(root), "deployments", "preprod")} holds no open.json, so the page ` +
        "cannot tell whether the hot key is published: build the frontend from its own folder",
    );
  });
});
