import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { YaciProvider } from "@meshsdk/core";
import { afterEach, describe, expect, it } from "vitest";

import { boundHttp } from "./http.js";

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
    const started = Date.now();
    await expect(provider.submitTx(TX)).rejects.toMatch(
      "POST /tx/submit: no answer in 400 ms; the outcome is unknown and a transaction may have " +
        "been accepted, so check the chain before sending it again",
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(seen()).toBe(1);
  });

  it("never sends a POST again that the indexer answered with a server error", async () => {
    const { provider, seen } = await indexer((_n, res) => answer(res, 500, {}));
    await expect(provider.submitTx(TX)).rejects.toMatch('"status":500');
    expect(seen()).toBe(1);
  });
});

describe("a provider without an HTTP client", () => {
  it("is refused, so a renamed Mesh field cannot silently bring the hang back", () => {
    expect(() => boundHttp({})).toThrow("no HTTP client to bound");
  });
});
