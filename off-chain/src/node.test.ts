import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { READ_TIMEOUT_MS } from "./http.js";
import { createProvider, loadEnv } from "./node.js";

const INDEXER_URL = "http://localhost:8080/api/v1";
const MNEMONIC = "sentinel mnemonic words that must never be printed";
const NO_FILES = { envFiles: [] };

function environment(values: Record<string, string>) {
  for (const name of [
    "CARDANO_NETWORK",
    "INDEXER_URL",
    "YACI_ADMIN_URL",
    "DEMETER_API_KEY",
    "MNEMONIC",
  ]) {
    vi.stubEnv(name, values[name] ?? "");
  }
}

describe("the environment of the node helpers", () => {
  beforeEach(() => environment({ CARDANO_NETWORK: "preprod", INDEXER_URL }));
  afterEach(() => vi.unstubAllEnvs());

  it("reads the chain without a mnemonic", () => {
    const result = loadEnv({ signing: false, ...NO_FILES });
    expect(result).toEqual({
      ok: true,
      env: {
        network: "preprod",
        networkId: 0,
        provider: { kind: "yaci", url: INDEXER_URL },
      },
    });
    expect(result.ok && "mnemonic" in result.env).toBe(false);
  });

  it("names the mnemonic as the one thing a signing caller is missing", () => {
    expect(loadEnv(NO_FILES)).toEqual({ ok: false, missing: ["MNEMONIC"] });
    expect(loadEnv({ signing: true, ...NO_FILES })).toEqual({ ok: false, missing: ["MNEMONIC"] });
  });

  it("gives a signing caller the words of the mnemonic and a reading one nothing of it", () => {
    vi.stubEnv("MNEMONIC", `  ${MNEMONIC}\n`);
    const signing = loadEnv(NO_FILES);
    expect(signing.ok && signing.env.mnemonic).toEqual(MNEMONIC.split(" "));

    const reading = loadEnv({ signing: false, ...NO_FILES });
    expect(reading.ok).toBe(true);
    expect(JSON.stringify(reading)).not.toContain("sentinel");
  });

  it("names a missing provider key and a network that does not exist, and never the mnemonic of a reader", () => {
    environment({ CARDANO_NETWORK: "nowhere", MNEMONIC });
    const reading = loadEnv({ signing: false, ...NO_FILES });
    expect(reading).toEqual({
      ok: false,
      missing: [
        "CARDANO_NETWORK (one of preview|preprod|mainnet)",
        "DEMETER_API_KEY (or start a local devnet: INDEXER_URL)",
      ],
    });
    expect(JSON.stringify(reading)).not.toContain("sentinel");

    environment({ CARDANO_NETWORK: "mainnet" });
    expect(loadEnv({ signing: false, ...NO_FILES })).toEqual({
      ok: false,
      missing: ["DEMETER_API_KEY (or start a local devnet: INDEXER_URL)"],
    });
    expect(loadEnv(NO_FILES)).toEqual({
      ok: false,
      missing: ["DEMETER_API_KEY (or start a local devnet: INDEXER_URL)", "MNEMONIC"],
    });
  });
});

describe("the providers the node helpers build", () => {
  it("gives every provider that createProvider builds a request timeout", () => {
    const timeouts = (provider: unknown) =>
      Object.values(provider as Record<string, { defaults?: { timeout?: number } } | undefined>)
        .map((value) => value?.defaults?.timeout)
        .filter((timeout) => timeout !== undefined);
    const adminUrl = "http://localhost:10000";
    expect(timeouts(createProvider({ kind: "yaci", url: INDEXER_URL, adminUrl }))).toEqual([
      READ_TIMEOUT_MS,
      READ_TIMEOUT_MS,
    ]);
    expect(timeouts(createProvider({ kind: "yaci", url: INDEXER_URL }))).toEqual([
      READ_TIMEOUT_MS,
    ]);
    expect(timeouts(createProvider({ kind: "blockfrost", url: "http://localhost:3000" }))).toEqual([
      READ_TIMEOUT_MS,
    ]);
  });
});
