import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { YaciProvider } from "@meshsdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { boundHttp, createProvider, loadEnv } from "./node.js";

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

const STAKE = "stake_test17q47p4u2au0xy2sndx05q0tvf5r394rn7t8z2n7xs8u9srg7sryv0";
const ACCOUNT = { pool_id: null, active: false, active_epoch: null, withdrawable_amount: 7 };

const servers: ReturnType<typeof createServer>[] = [];

async function indexer(
  behave: (request: number, res: ServerResponse) => void,
): Promise<{ provider: YaciProvider; seen: () => number }> {
  let seen = 0;
  const server = createServer((_req, res) => behave(++seen, res));
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const provider = new YaciProvider(`http://127.0.0.1:${port}/api/v1/`);
  boundHttp(provider, 150, 3);
  return { provider, seen: () => seen };
}

const answer = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

describe("the bounded reads of the providers", () => {
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  it("asks again for a read that never got an answer", async () => {
    const { provider, seen } = await indexer((n, res) => {
      if (n > 1) answer(res, 200, ACCOUNT);
    });
    expect((await provider.fetchAccountInfo(STAKE)).rewards).toBe(7);
    expect(seen()).toBe(2);
  });

  it("gives up with a message that names the read once every try went unanswered", async () => {
    const { provider, seen } = await indexer(() => {});
    await expect(provider.fetchAccountInfo(STAKE)).rejects.toMatch(
      `GET accounts/${STAKE}: no answer in 150 ms after 3 tries`,
    );
    expect(seen()).toBe(3);
  });

  it("asks again for a read the indexer answered with a server error", async () => {
    const { provider, seen } = await indexer((n, res) =>
      n === 1 ? answer(res, 500, {}) : answer(res, 200, ACCOUNT),
    );
    expect((await provider.fetchAccountInfo(STAKE)).rewards).toBe(7);
    expect(seen()).toBe(2);
  });

  it("does not ask again for a read the indexer answered with a client error", async () => {
    const { provider, seen } = await indexer((_n, res) => answer(res, 404, {}));
    await expect(provider.fetchAccountInfo(STAKE)).rejects.toMatch('"status":404');
    expect(seen()).toBe(1);
  });

  it("gives every provider that createProvider builds a request timeout", () => {
    const timeouts = (provider: unknown) =>
      Object.values(provider as Record<string, { defaults?: { timeout?: number } } | undefined>)
        .map((value) => value?.defaults?.timeout)
        .filter((timeout) => timeout !== undefined);
    const adminUrl = "http://localhost:10000";
    expect(timeouts(createProvider({ kind: "yaci", url: INDEXER_URL, adminUrl }))).toEqual([
      15_000, 15_000,
    ]);
    expect(timeouts(createProvider({ kind: "yaci", url: INDEXER_URL }))).toEqual([15_000]);
    expect(timeouts(createProvider({ kind: "blockfrost", url: "http://localhost:3000" }))).toEqual([
      15_000,
    ]);
  });
});
