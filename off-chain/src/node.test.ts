import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deserializeAddress, MeshWallet } from "@meshsdk/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { READ_TIMEOUT_MS } from "./http.js";
import {
  createProvider,
  loadEnv,
  walletFromFile,
  writeSigningKeyFile,
} from "./node.js";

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

describe("the wallet files the CLI signs with", () => {
  const dir = mkdtempSync(join(tmpdir(), "imprest-wallets-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const provider = createProvider({ kind: "yaci", url: INDEXER_URL });

  it("reads a seed phrase or a cardano-cli signing key, and writes a new key only once, readable by its owner alone", async () => {
    const words = MeshWallet.brew() as string[];
    const seedPath = join(dir, "seed");
    writeFileSync(seedPath, `${words.join("\n")}\n`);
    const fromSeed = await walletFromFile(seedPath, 0, provider);
    const expected = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
    expect(await fromSeed.getChangeAddress()).toBe(await expected.getChangeAddress());

    const keyPath = join(dir, "hot.skey");
    const { keyHash, address } = await writeSigningKeyFile(keyPath, 0);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    const file = JSON.parse(readFileSync(keyPath, "utf-8"));
    expect(file.type).toBe("PaymentSigningKeyShelley_ed25519");
    expect(file.cborHex).toMatch(/^5820[0-9a-f]{64}$/);
    expect(deserializeAddress(address)).toMatchObject({
      pubKeyHash: keyHash,
      stakeCredentialHash: "",
    });
    const fromKey = await walletFromFile(keyPath, 0, provider);
    expect(await fromKey.getChangeAddress()).toBe(address);
    expect(address.startsWith("addr_test1")).toBe(true);

    await expect(writeSigningKeyFile(keyPath, 0)).rejects.toThrow(`${keyPath} already exists`);
    expect(JSON.parse(readFileSync(keyPath, "utf-8"))).toEqual(file);
  });

  it("refuses a file that is neither, without repeating what it holds", async () => {
    const contents = [
      "sentinel mnemonic words that must never be printed",
      Array(24).fill("abandon").join(" "),
      '{ "type": "PaymentSigningKeyShelley_ed25519", "cborHex": "5820sentinel" }',
      '{ "sentinel": true',
    ];
    for (const [k, content] of contents.entries()) {
      const path = join(dir, `broken-${k}`);
      writeFileSync(path, content);
      const refused = await walletFromFile(path, 0, provider).catch((error: Error) => error);
      expect(refused).toBeInstanceOf(Error);
      expect((refused as Error).message).toMatch(
        `${path} holds neither a seed phrase nor a cardano-cli payment signing key`,
      );
      for (const word of content.split(/[^a-z0-9]+/i).filter((w) => w.length > 2)) {
        expect((refused as Error).message).not.toMatch(new RegExp(`\\b${word}\\b`));
      }
    }
    await expect(walletFromFile(join(dir, "absent"), 0, provider)).rejects.toThrow(
      `Cannot read the wallet file ${join(dir, "absent")}`,
    );
  });
});
