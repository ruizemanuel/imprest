import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

import { redactSecrets, UNKNOWN_OUTCOME } from "imprest-off-chain";

import {
  isAllowed,
  MAX_POST_BYTES,
  PROXY_LIMITS,
  RateLimiter,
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

function connectionEnv(): Env {
  const shared = path.resolve(process.cwd(), "..", ".env");
  const seam = existsSync(shared) ? parseEnv(readFileSync(shared, "utf8")) : {};
  return { ...seam, ...process.env };
}

// Vercel sets x-forwarded-for itself. Elsewhere a client can forge it to get a
// fresh allowance, and the global cap still bounds what the proxy sends upstream.
function clientOf(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip") || "local";
}

function answer(status: number, error: string, message: string, extra: HeadersInit = {}): Response {
  return Response.json(
    { status_code: status, error, message },
    { status, headers: { "cache-control": "no-store", ...extra } },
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
  if (!limiter.take(clientOf(request), method, Date.now())) {
    return answer(
      429,
      "Too Many Requests",
      `The chain proxy is over its request limit (${PROXY_LIMITS.get} reads and ` +
        `${PROXY_LIMITS.post} submissions a minute per visitor): try again in a minute`,
      { "retry-after": "60" },
    );
  }
  const env = connectionEnv();
  let to: Upstream;
  try {
    to = upstream(env);
  } catch (error) {
    return answer(503, "Service Unavailable", failureText(error));
  }
  const secrets = [env.DEMETER_API_KEY ?? "", new URL(to.base).host];
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method === "POST") {
    body = await boundedBody(request);
    if (body === undefined) {
      return answer(413, "Payload Too Large", `A request to the chain proxy holds at most ${MAX_POST_BYTES} bytes`);
    }
  }
  const headers = new Headers(to.headers);
  const type = request.headers.get("content-type");
  if (type !== null) headers.set("content-type", type);

  let reply: Response;
  try {
    reply = await fetch(`${to.base}/${target}`, {
      method,
      headers,
      body,
      cache: "no-store",
      // A followed redirect would carry the key's header to wherever it points.
      redirect: "error",
      signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    const said = redactSecrets(failureText(error), secrets);
    console.error(`chain proxy: ${method} ${url.pathname}: ${said}`);
    if (!timedOut) return answer(502, "Bad Gateway", `The chain provider did not answer: ${said}`);
    const outcome = method === "POST" ? `; ${UNKNOWN_OUTCOME}, so check the chain before sending it again` : "";
    return answer(504, "Gateway Timeout", `The chain provider did not answer in time${outcome}`);
  }
  const replyHeaders = {
    "content-type": reply.headers.get("content-type") ?? "application/json",
    "cache-control": "no-store",
  };
  if (reply.ok) return new Response(reply.body, { status: reply.status, headers: replyHeaders });
  const text = redactSecrets(await reply.text(), secrets);
  return new Response(text, { status: reply.status, headers: replyHeaders });
}

export async function GET(request: Request): Promise<Response> {
  return forward(request);
}

export async function POST(request: Request): Promise<Response> {
  return forward(request);
}
