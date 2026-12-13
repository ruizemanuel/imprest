import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GET, POST } from "./route";

const KEY = "blockfrostExampleKey0123456789";
const HOST = "cardano-preprod.blockfrost-m1.dmtr.host";

let visitor = 0;

function call(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost:3000/api/chain/${path}`, {
    ...init,
    headers: { "x-forwarded-for": `10.1.0.${visitor}`, ...init.headers },
  });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function expectNoUpstream(text: string): void {
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(HOST);
  expect(text).not.toContain("dmtr");
}

beforeEach(() => {
  visitor += 1;
  vi.stubEnv("DEMETER_API_KEY", KEY);
  vi.stubEnv("INDEXER_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("chain proxy route", () => {
  it("answers 403 for a path outside the list and 429 past the limit, with no upstream host in the body", async () => {
    const upstreamFetch = vi.fn(async () => json({ time: 1_765_000_000 }));
    vi.stubGlobal("fetch", upstreamFetch);

    const refused = await GET(call("pools"));
    expect(refused.status).toBe(403);
    expectNoUpstream(await refused.text());
    expect(upstreamFetch).not.toHaveBeenCalled();

    for (let k = 0; k < 120; k++) expect((await GET(call("blocks/latest"))).status).toBe(200);
    const limited = await GET(call("blocks/latest"));
    expect(limited.status).toBe(429);
    const said = await limited.text();
    expectNoUpstream(said);
    expect(JSON.parse(said).message).toContain("over its limit for this visitor");
    expect(upstreamFetch).toHaveBeenCalledTimes(120);
  });

  it("sends the key in a header to Demeter preprod, never in the URL", async () => {
    const upstreamFetch = vi.fn(async (_url: string, _init?: RequestInit) => json([]));
    vi.stubGlobal("fetch", upstreamFetch);

    const answer = await GET(call("blocks/latest"));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual([]);
    const [url, init] = upstreamFetch.mock.calls[0]!;
    expect(url).toBe(`https://${HOST}/api/v0/blocks/latest`);
    expect(url).not.toContain(KEY);
    expect(new Headers(init?.headers).get("project_id")).toBe(KEY);
    expect(answer.headers.get("content-type")).toBe("application/json");
  });

  it("keeps the key and the upstream host out of a failed call's body and log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: new Error(`getaddrinfo ENOTFOUND ${HOST} (project_id ${KEY})`),
        });
      }),
    );
    const answer = await GET(call("blocks/latest"));
    expect(answer.status).toBe(502);
    const text = await answer.text();
    expectNoUpstream(text);
    expect(JSON.parse(text)).toMatchObject({ status_code: 502 });
    expect(log).toHaveBeenCalledTimes(1);
    expectNoUpstream(String(log.mock.calls[0]?.[0]));
    log.mockRestore();
  });

  it("tells the browser only that the provider did not answer, and a submission alone that its outcome is unknown", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: new Error(`connect ECONNREFUSED 203.0.113.7:443, Host: ${HOST}. is not in the cert's altnames`),
        });
      }),
    );
    const read = await GET(call("blocks/latest"));
    expect(read.status).toBe(502);
    expect(await read.json()).toEqual({
      status_code: 502,
      error: "Bad Gateway",
      message: "The chain provider did not answer",
    });
    const sent = await POST(
      call("tx/submit", { method: "POST", headers: { "content-type": "application/cbor" }, body: "84a4" }),
    );
    expect(sent.status).toBe(502);
    expect((await sent.json()).message).toBe(
      "The chain provider did not answer; the outcome is unknown, so check the chain before " +
        "sending it again",
    );
    const evaluated = await POST(
      call("utils/txs/evaluate/utxos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cbor: "84a4", additionalUtxoSet: [] }),
      }),
    );
    expect(evaluated.status).toBe(502);
    expect((await evaluated.json()).message).toBe("The chain provider did not answer");
    expect(log).toHaveBeenCalledTimes(3);
    for (const [line] of log.mock.calls) {
      expect(String(line)).toContain("ECONNREFUSED 203.0.113.7:443");
      expectNoUpstream(String(line));
    }
    log.mockRestore();
  });

  it("answers in JSON when the provider's error body breaks off or the indexer URL is not a URL", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error(`socket closed by ${HOST} for ${KEY}`));
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(broken, { status: 500 })));
    const answer = await GET(call("blocks/latest"));
    expect(answer.status).toBe(502);
    const text = await answer.text();
    expectNoUpstream(text);
    expect(JSON.parse(text)).toMatchObject({ status_code: 502 });
    expectNoUpstream(String(log.mock.calls[0]?.[0]));

    vi.stubEnv("INDEXER_URL", "not a url");
    const misread = await GET(call("blocks/latest"));
    expect(misread.status).toBe(503);
    expect(await misread.json()).toMatchObject({ status_code: 503, error: "Service Unavailable" });
    log.mockRestore();
  });

  it("follows the INDEXER_URL a devnet writes into the root .env while the server runs", async () => {
    const root = mkdtempSync(join(tmpdir(), "imprest-env-"));
    const app = join(root, "frontend");
    mkdirSync(app);
    vi.spyOn(process, "cwd").mockReturnValue(app);
    vi.stubEnv("INDEXER_URL", undefined);
    const upstreamFetch = vi.fn(async (_url: string, _init?: RequestInit) => json({ time: 1 }));
    vi.stubGlobal("fetch", upstreamFetch);
    const urlNow = async () => {
      await GET(call("blocks/latest"));
      return upstreamFetch.mock.calls.at(-1)![0];
    };
    try {
      expect(await urlNow()).toBe(`https://${HOST}/api/v0/blocks/latest`);
      writeFileSync(join(root, ".env"), "INDEXER_URL=http://localhost:8080/api/v1\n");
      expect(await urlNow()).toBe("http://localhost:8080/api/v1/blocks/latest");
      writeFileSync(join(root, ".env"), "INDEXER_URL=http://localhost:9090/api/v1\n");
      utimesSync(join(root, ".env"), new Date(), new Date(Date.now() + 60_000));
      expect(await urlNow()).toBe("http://localhost:9090/api/v1/blocks/latest");
      rmSync(join(root, ".env"));
      expect(await urlNow()).toBe(`https://${HOST}/api/v0/blocks/latest`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forwards a submission's content type and refuses a body over 64 KiB", async () => {
    const upstreamFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      json("4b1d7e2a00000000000000000000000000000000000000000000000000000000"),
    );
    vi.stubGlobal("fetch", upstreamFetch);
    const cbor = { "content-type": "application/cbor" };

    const sent = await POST(call("tx/submit", { method: "POST", headers: cbor, body: new Uint8Array(65_536) }));
    expect(sent.status).toBe(200);
    const [url, init] = upstreamFetch.mock.calls[0]!;
    expect(url).toBe(`https://${HOST}/api/v0/tx/submit`);
    expect(new Headers(init?.headers).get("content-type")).toBe("application/cbor");
    expect((init?.body as Uint8Array).byteLength).toBe(65_536);

    const tooLarge = await POST(
      call("tx/submit", { method: "POST", headers: cbor, body: new Uint8Array(65_537) }),
    );
    expect(tooLarge.status).toBe(413);
    expectNoUpstream(await tooLarge.text());
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it("forwards a rejected submission's whole error body", async () => {
    const rejection = JSON.stringify({
      status_code: 400,
      error: "Bad Request",
      message: `ConwayUtxowFailure ${"ab".repeat(40_000)}`,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(rejection, { status: 400, headers: { "content-type": "application/json" } })),
    );
    const answer = await POST(
      call("tx/submit", { method: "POST", headers: { "content-type": "application/cbor" }, body: "84a4" }),
    );
    expect(answer.status).toBe(400);
    expect(await answer.text()).toBe(rejection);
  });

  it("forwards a transaction to evaluate as JSON, and counts it with the submissions against the visitor's limit", async () => {
    const upstreamFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ result: { EvaluationResult: { "spend:0": { memory: 1, steps: 2 } } } }),
    );
    vi.stubGlobal("fetch", upstreamFetch);
    const body = JSON.stringify({ cbor: "84a4", additionalUtxoSet: [] });
    const evaluate = () =>
      POST(call("utils/txs/evaluate/utxos", { method: "POST", headers: { "content-type": "application/json" }, body }));

    const answer = await evaluate();
    expect(answer.status).toBe(200);
    const [url, init] = upstreamFetch.mock.calls[0]!;
    expect(url).toBe(`https://${HOST}/api/v0/utils/txs/evaluate/utxos`);
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.body).toBe(body);

    const cbor = { "content-type": "application/cbor" };
    for (let k = 0; k < 9; k++) {
      expect((await POST(call("tx/submit", { method: "POST", headers: cbor, body: "84a4" }))).status).toBe(200);
    }
    expect((await evaluate()).status).toBe(429);
  });

  it("evaluates only a transaction in hex with an empty additionalUtxoSet, and refuses any other body before it reaches the provider", async () => {
    const upstreamFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ result: { EvaluationResult: {} } }),
    );
    vi.stubGlobal("fetch", upstreamFetch);
    let caller = 0;
    const evaluate = (body: string, type = "application/json") =>
      POST(
        call("utils/txs/evaluate/utxos", {
          method: "POST",
          headers: { "content-type": type, "x-forwarded-for": `10.2.${visitor}.${caller++}` },
          body,
        }),
      );
    const utxo = {
      transaction: { id: "ab".repeat(32) },
      index: 0,
      address: "addr_test1",
      value: { ada: { lovelace: 1 } },
    };
    const refused = [
      "not json",
      "[]",
      "null",
      JSON.stringify({ cbor: "84a4" }),
      JSON.stringify({ cbor: "84a4", additionalUtxoSet: [utxo] }),
      JSON.stringify({ cbor: "84a4", additionalUtxoSet: {} }),
      JSON.stringify({ cbor: "84a4", additionalUtxoSet: [], extra: 1 }),
      JSON.stringify({ cbor: 84, additionalUtxoSet: [] }),
      JSON.stringify({ cbor: "84a", additionalUtxoSet: [] }),
      JSON.stringify({ cbor: "zz", additionalUtxoSet: [] }),
      JSON.stringify({ cbor: "", additionalUtxoSet: [] }),
      JSON.stringify({ cbor: "ab".repeat(16_385), additionalUtxoSet: [] }),
    ];
    for (const body of refused) {
      const answer = await evaluate(body);
      expect(answer.status, body.slice(0, 60)).toBe(400);
      expect((await answer.json()).message).toBe(
        "The chain proxy evaluates a transaction of at most 16384 bytes alone: a JSON object of its cbor " +
          "in hex and an empty additionalUtxoSet",
      );
    }
    expect(upstreamFetch).not.toHaveBeenCalled();

    const largest = JSON.stringify({ cbor: "ab".repeat(16_384), additionalUtxoSet: [] });
    expect((await evaluate(largest, "text/plain")).status).toBe(200);
    const [, init] = upstreamFetch.mock.calls[0]!;
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.body).toBe(largest);
  });

  it("sends on the evaluate body it checked, so a duplicated key cannot carry UTxOs past the check", async () => {
    const upstreamFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ result: { EvaluationResult: {} } }),
    );
    vi.stubGlobal("fetch", upstreamFetch);
    const utxos = JSON.stringify([{ transaction: { id: "ab".repeat(32) }, index: 0 }]);
    const duplicated = `{"additionalUtxoSet":${utxos},"cbor":"84a4","additionalUtxoSet":[]}`;

    const answer = await POST(
      call("utils/txs/evaluate/utxos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: duplicated,
      }),
    );
    expect(answer.status).toBe(200);
    expect(upstreamFetch.mock.calls[0]![1]?.body).toBe(JSON.stringify({ cbor: "84a4", additionalUtxoSet: [] }));
  });

  it("tells the browser not to sniff any answer, whether it forwards it or makes it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const missing = `txs/${"ab".repeat(32)}/utxos`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (url.endsWith(missing) ? json({ status_code: 404 }, 404) : json({ time: 1 }))),
    );
    const cbor = { "content-type": "application/cbor" };
    const answers = [
      await GET(call("blocks/latest")),
      await GET(call(missing)),
      await GET(call("pools")),
      await POST(call("tx/submit", { method: "POST", headers: cbor, body: new Uint8Array(65_537) })),
      await POST(call("utils/txs/evaluate/utxos", { method: "POST", body: "not json" })),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    answers.push(await GET(call("blocks/latest")));
    vi.stubEnv("DEMETER_API_KEY", "");
    answers.push(await GET(call("blocks/latest")));
    let limited = answers.at(-1)!;
    for (let k = 0; k < 120; k++) limited = await GET(call("blocks/latest"));
    answers.push(limited);

    expect(answers.map(({ status }) => status)).toEqual([200, 404, 403, 413, 400, 502, 503, 429]);
    for (const answer of answers) expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    log.mockRestore();
  });

  it("says what is missing when no provider is configured", async () => {
    vi.stubEnv("DEMETER_API_KEY", "");
    vi.stubGlobal("fetch", vi.fn());
    const answer = await GET(call("blocks/latest"));
    expect(answer.status).toBe(503);
    expect(await answer.text()).toContain("DEMETER_API_KEY");
  });
});
