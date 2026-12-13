import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

import { redactSecrets, UNKNOWN_OUTCOME } from "imprest-off-chain";

import {
  EVALUATE_PATH,
  evaluateBody,
  isAllowed,
  limitText,
  MAX_POST_BYTES,
  MAX_TX_BYTES,
  PROXY_LIMITS,
  RateLimiter,
  SUBMIT_PATH,
  type Upstream,
  upstream,
} from "@/lib/proxy-policy";

const PREFIX = "/api/chain/";
// Shorter than the browser's own timeouts (boundHttp), so the browser gets the
// proxy's answer instead of giving up first.
const READ_TIMEOUT_MS = 12_000;
const WRITE_TIMEOUT_MS = 50_000;

const limiter = new RateLimiter(PROXY_LIMITS);

type Env = Record<string, string | undefined>;

let shared: { file: string; mtimeMs: number; seam: Env } | undefined;

// The devnet's dev recipe writes INDEXER_URL into this file while the server may be running.
function connectionEnv(): Env {
  const file = path.resolve(process.cwd(), "..", ".env");
  const mtimeMs = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if (mtimeMs === undefined) shared = undefined;
  else if (shared?.file !== file || shared.mtimeMs !== mtimeMs) {
    shared = { file, mtimeMs, seam: parseEnv(readFileSync(file, "utf8")) };
  }
  return { ...shared?.seam, ...process.env };
}

// Vercel sets x-forwarded-for itself. Elsewhere a client can forge it to get a
// fresh allowance, and the global cap still bounds what the proxy sends upstream.
function clientOf(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip") || "local";
}

const SENT_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

function answer(status: number, error: string, message: string, extra: HeadersInit = {}): Response {
  return Response.json(
    { status_code: status, error, message },
    { status, headers: { ...SENT_HEADERS, ...extra } },
  );
}

async function boundedBody(request: Request): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_POST_BYTES) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > MAX_POST_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(part.value);
    }
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

function failureText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

async function forward(request: Request): Promise<Response> {
  const { method } = request;
  const url = new URL(request.url);
  const target = url.pathname.slice(PREFIX.length) + url.search;
  if (!url.pathname.startsWith(PREFIX) || !isAllowed(method, target)) {
    return answer(403, "Forbidden", "The chain proxy forwards only the requests this app makes");
  }
  const refusal = limiter.take(clientOf(request), method, Date.now());
  if (refusal !== undefined) {
    return answer(429, "Too Many Requests", limitText(refusal), { "retry-after": "60" });
  }
  const env = connectionEnv();
  const secrets = [env.DEMETER_API_KEY ?? ""];
  let to: Upstream;
  try {
    to = upstream(env);
    secrets.push(new URL(to.base).host);
  } catch (error) {
    return answer(503, "Service Unavailable", redactSecrets(failureText(error), secrets));
  }
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method === "POST") {
    body = await boundedBody(request);
    if (body === undefined) {
      return answer(413, "Payload Too Large", `A request to the chain proxy holds at most ${MAX_POST_BYTES} bytes`);
    }
  }
  const evaluates = target === EVALUATE_PATH;
  let sent: BodyInit | undefined = body;
  if (evaluates) {
    sent = body === undefined ? undefined : evaluateBody(body);
    if (sent === undefined) {
      return answer(
        400,
        "Bad Request",
        `The chain proxy evaluates a transaction of at most ${MAX_TX_BYTES} bytes alone: a JSON object of ` +
          "its cbor in hex and an empty additionalUtxoSet",
      );
    }
  }
  const headers = new Headers(to.headers);
  const type = evaluates ? "application/json" : request.headers.get("content-type");
  if (type !== null) headers.set("content-type", type);

  try {
    const reply = await fetch(`${to.base}/${target}`, {
      method,
      headers,
      body: sent,
      cache: "no-store",
      // A followed redirect would carry the key's header to wherever it points.
      redirect: "error",
      signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
    });
    const replyHeaders = {
      "content-type": reply.headers.get("content-type") ?? "application/json",
      ...SENT_HEADERS,
    };
    if (reply.ok) return new Response(reply.body, { status: reply.status, headers: replyHeaders });
    const text = redactSecrets(await reply.text(), secrets);
    return new Response(text, { status: reply.status, headers: replyHeaders });
  } catch (error) {
    // The network detail (addresses, ports, certificate names) is for the operator's log only.
    console.error(`chain proxy: ${method} ${url.pathname}: ${redactSecrets(failureText(error), secrets)}`);
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    const outcome = target === SUBMIT_PATH ? `; ${UNKNOWN_OUTCOME}, so check the chain before sending it again` : "";
    if (timedOut) return answer(504, "Gateway Timeout", `The chain provider did not answer in time${outcome}`);
    return answer(502, "Bad Gateway", `The chain provider did not answer${outcome}`);
  }
}

export async function GET(request: Request): Promise<Response> {
  return forward(request);
}

export async function POST(request: Request): Promise<Response> {
  return forward(request);
}
