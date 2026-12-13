import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { YaciProvider } from "@meshsdk/core";
import { afterEach, describe, expect, it } from "vitest";

import { boundHttp, describeError, httpStatus, redactSecrets, UNKNOWN_OUTCOME } from "./http.js";

const STAKE = "stake_test17q47p4u2au0xy2sndx05q0tvf5r394rn7t8z2n7xs8u9srg7sryv0";
const ACCOUNT = { pool_id: null, active: false, active_epoch: null, withdrawable_amount: 7 };
const TX = "84a0";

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
  boundHttp(provider, { readTimeoutMs: 150, tries: 3, writeTimeoutMs: 400 });
  return { provider, seen: () => seen };
}

const answer = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe("the bounded reads of a provider", () => {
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
});

describe("the bounded writes of a provider", () => {
  it("never sends a POST again, and waits for it longer than for a read", async () => {
    const { provider, seen } = await indexer(() => {});
    const started = performance.now();
    await expect(provider.submitTx(TX)).rejects.toMatch(
      "POST /tx/submit: no answer in 400 ms; the outcome is unknown and a transaction may have " +
        "been accepted, so check the chain before sending it again",
    );
    expect(performance.now() - started).toBeGreaterThanOrEqual(350);
    expect(seen()).toBe(1);
  });

  it("says of a POST other than a submission only that it got no answer, not that a transaction may have landed", async () => {
    const { provider, seen } = await indexer(() => {});
    const timedOut = await provider.evaluateTx(TX).catch((e: unknown) => e);
    expect(describeError(timedOut)).toBe("POST utils/txs/evaluate: no answer in 400 ms");
    expect(seen()).toBe(1);
  });

  it("never sends a POST again that the indexer answered with a server error", async () => {
    const { provider, seen } = await indexer((_n, res) => answer(res, 500, {}));
    await expect(provider.submitTx(TX)).rejects.toMatch('"status":500');
    expect(seen()).toBe(1);
  });
});

describe("an error shown to a person", () => {
  it("redacts the API key from a Demeter host and from a bare key", () => {
    const rest = ".cardano-preprod.blockfrost-m1.demeter.run";
    expect(redactSecrets(`getaddrinfo ENOTFOUND dmtr_blockfrost1abc${rest}`)).toBe(
      `getaddrinfo ENOTFOUND ***${rest}`,
    );
    expect(redactSecrets(`GET https://k3y${rest}/api/v0/blocks/latest`)).toBe(
      `GET https://***${rest}/api/v0/blocks/latest`,
    );
    expect(redactSecrets("key dmtr_blockfrost1xyz9 rejected")).toBe("key dmtr_*** rejected");
    expect(redactSecrets("a dmtr_utxorpc1q on a.b.demeter.run, and dmtr_x9 again")).toBe(
      "a dmtr_*** on ***.b.demeter.run, and dmtr_*** again",
    );
    const untouched = "No UTxO at addr_test1qz... holds the wallet NFT";
    expect(redactSecrets(untouched)).toBe(untouched);
    expect(redactSecrets("GET https://demeter.run/docs failed")).toBe(
      "GET https://demeter.run/docs failed",
    );
  });

  it("redacts the secrets it is given wherever they appear, and ignores one under eight characters", () => {
    const key = "blockfrostAbC123xyz9";
    expect(redactSecrets(`GET failed, project_id ${key} invalid`, [key])).toBe(
      "GET failed, project_id *** invalid",
    );
    expect(redactSecrets(`${key}/a?k=${key}`, [key])).toBe("***/a?k=***");
    expect(redactSecrets("a+b.c*d? failed, a+b.c*d?", [" a+b.c*d? "])).toBe("*** failed, ***");
    expect(redactSecrets("key abcdefgh12 inside abcdefgh", ["abcdefgh", "abcdefgh12"])).toBe(
      "key *** inside ***",
    );
    expect(redactSecrets("key abcdefg and ", ["abcdefg", ""])).toBe("key abcdefg and ");
    expect(redactSecrets(`project_id ${key} invalid`)).toBe(`project_id ${key} invalid`);
  });

  it("reads the status and the message of an HTTP error that Mesh throws as JSON text", async () => {
    const { provider } = await indexer((_n, res) =>
      answer(res, 400, { status_code: 400, error: "Bad Request", message: "Mempool full" }),
    );
    const refused = await provider.submitTx(TX).catch((error: unknown) => error);
    expect(describeError(refused)).toBe("HTTP 400: Mempool full");

    const timedOut = await (await indexer(() => {})).provider.submitTx(TX).catch((e: unknown) => e);
    expect(describeError(timedOut)).toMatch(/^POST \/tx\/submit: no answer in 400 ms; /);
    expect(describeError(timedOut)).toContain(UNKNOWN_OUTCOME);

    expect(describeError(JSON.stringify({ data: "", headers: {}, status: 401 }))).toBe("HTTP 401");
    expect(describeError(JSON.stringify({ data: "busy", status: 503 }))).toBe("HTTP 503: busy");
    expect(describeError(new Error("plain"))).toBe("plain");
    expect(describeError("not json")).toBe("not json");
  });

  it("describes an error that JSON cannot hold instead of throwing", () => {
    const circular: { message: string; self?: unknown } = { message: "socket hang up" };
    circular.self = circular;
    expect(describeError(circular)).toBe("socket hang up");
    expect(describeError({ amount: 5n })).toBe("[object Object]");
    expect(describeError(undefined)).toBe("undefined");
  });

  it("reads the HTTP status of an error, and none from one that never got an answer", async () => {
    const { provider } = await indexer((_n, res) => answer(res, 403, { status_code: 403 }));
    expect(httpStatus(await provider.fetchUTxOs("ab".repeat(32)).catch((e: unknown) => e))).toBe(
      403,
    );
    const timedOut = await (await indexer(() => {})).provider.submitTx(TX).catch((e: unknown) => e);
    expect(httpStatus(timedOut)).toBeUndefined();
    expect(httpStatus(new Error(JSON.stringify({ data: "", status: 404 })))).toBe(404);
    expect(httpStatus({ status: 502 })).toBe(502);
    expect(httpStatus(new Error("plain"))).toBeUndefined();
    expect(httpStatus("not json")).toBeUndefined();
  });
});

describe("a provider without an HTTP client", () => {
  it("is refused, so a renamed Mesh field cannot silently bring the hang back", () => {
    expect(() => boundHttp({})).toThrow("no HTTP client to bound");
  });
});
