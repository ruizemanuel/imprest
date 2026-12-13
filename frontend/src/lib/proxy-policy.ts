export const MAX_POST_BYTES = 65_536;
export const MAX_TX_BYTES = 16_384;
export const EVALUATE_PATH = "utils/txs/evaluate/utxos";
export const SUBMIT_PATH = "tx/submit";
export const PROXY_LIMITS = Object.freeze({ get: 120, post: 10, global: 1_200 });
export const DEMETER_PREPROD = "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0";

export type Upstream = { base: string; headers: Record<string, string> };
export type Refusal = "visitor" | "global";
type PerMinute = { get: number; post: number; global: number };
type Route = { method: "GET" | "POST"; path: RegExp; query: readonly string[] };

const ADDRESS = "addr_test1[02-9ac-hj-np-z]{40,120}";
const REWARD_ADDRESS = "stake_test1[02-9ac-hj-np-z]{53}";
const UNIT = "[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}";
const ROUTES: readonly Route[] = [
  { method: "GET", path: /^blocks\/latest$/, query: [] },
  { method: "GET", path: new RegExp(`^addresses/${ADDRESS}/utxos(?:/${UNIT})?$`), query: ["page"] },
  { method: "GET", path: /^epochs\/latest\/parameters$/, query: [] },
  { method: "GET", path: new RegExp(`^accounts/${REWARD_ADDRESS}$`), query: [] },
  { method: "GET", path: /^txs\/[0-9a-f]{64}\/utxos$/, query: [] },
  { method: "GET", path: /^scripts\/[0-9a-f]{56}(?:\/cbor|\/json)?$/, query: [] },
  { method: "POST", path: /^tx\/submit$/, query: [] },
  { method: "POST", path: /^utils\/txs\/evaluate\/utxos$/, query: [] },
];
const TX_HEX = /^(?:[0-9a-fA-F]{2})+$/;
const SAFE_PATH = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\?[A-Za-z0-9=&]+)?$/;
const QUERY_VALUE = /^[1-9][0-9]{0,4}$/;
const MAX_PATH_LENGTH = 512;
const WINDOW_MS = 60_000;

function queryAllowed(query: string, keys: readonly string[]): boolean {
  const seen = new Set<string>();
  return query.split("&").every((pair) => {
    const [key, value, ...rest] = pair.split("=");
    if (key === undefined || value === undefined || rest.length > 0) return false;
    if (!keys.includes(key) || seen.has(key) || !QUERY_VALUE.test(value)) return false;
    seen.add(key);
    return true;
  });
}

export function isAllowed(method: string, path: string): boolean {
  if (path.length > MAX_PATH_LENGTH || !SAFE_PATH.test(path)) return false;
  const [route = "", query] = path.split("?");
  const entry = ROUTES.find((r) => r.method === method && r.path.test(route));
  if (entry === undefined) return false;
  return query === undefined || queryAllowed(query, entry.query);
}

// The page evaluates only transactions whose inputs are on chain, so a body that brings its own
// UTxOs would only spend the operator's key on someone else's evaluation. The body sent on is
// rebuilt from the checked values, since a parser upstream may keep another duplicated key.
export function evaluateBody(body: Uint8Array): string | undefined {
  let given: unknown;
  try {
    given = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return undefined;
  }
  if (typeof given !== "object" || given === null || Array.isArray(given)) return undefined;
  const keys = Object.keys(given);
  if (keys.length !== 2 || !keys.includes("cbor") || !keys.includes("additionalUtxoSet")) return undefined;
  const { cbor, additionalUtxoSet } = given as { cbor: unknown; additionalUtxoSet: unknown };
  const allowed =
    typeof cbor === "string" &&
    cbor.length <= 2 * MAX_TX_BYTES &&
    TX_HEX.test(cbor) &&
    Array.isArray(additionalUtxoSet) &&
    additionalUtxoSet.length === 0;
  return allowed ? JSON.stringify({ cbor, additionalUtxoSet: [] }) : undefined;
}

const recent = (times: number[], now: number) => times.filter((time) => time > now - WINDOW_MS);

export class RateLimiter {
  private readonly byClient = new Map<string, { get: number[]; post: number[] }>();
  private global: number[] = [];
  private sweptAt = 0;

  constructor(private readonly perMinute: PerMinute) {}

  get clients(): number {
    return this.byClient.size;
  }

  // A refused request leaves no entry, since a forged x-forwarded-for would otherwise grow the
  // map with every request.
  take(client: string, method: string, now: number): Refusal | undefined {
    this.sweep(now);
    const kind = method === "POST" ? "post" : "get";
    const known = this.byClient.get(client);
    const mine = recent(known?.[kind] ?? [], now);
    this.global = recent(this.global, now);
    if (known !== undefined) known[kind] = mine;
    if (mine.length >= this.perMinute[kind]) return "visitor";
    if (this.global.length >= this.perMinute.global) return "global";
    const counts = known ?? { get: [], post: [] };
    counts[kind].push(now);
    this.global.push(now);
    this.byClient.set(client, counts);
    return undefined;
  }

  private sweep(now: number): void {
    if (now - this.sweptAt < WINDOW_MS) return;
    this.sweptAt = now;
    for (const [client, counts] of this.byClient) {
      if (recent(counts.get, now).length === 0 && recent(counts.post, now).length === 0) {
        this.byClient.delete(client);
      }
    }
  }
}

const grouped = (n: number) => n.toLocaleString("en-US");

export function limitText(refusal: Refusal, limits: PerMinute = PROXY_LIMITS): string {
  const over =
    refusal === "visitor"
      ? `for this visitor (${grouped(limits.get)} reads and ${grouped(limits.post)} submissions a minute)`
      : `for all visitors together (${grouped(limits.global)} requests a minute)`;
  return `The chain proxy is over its limit ${over}: try again in a minute`;
}

// The network is fixed to preprod whatever CARDANO_NETWORK says, so the operator's
// key never serves another network.
export function upstream(env: Record<string, string | undefined>): Upstream {
  const indexer = env.INDEXER_URL?.trim() ?? "";
  if (indexer !== "") return { base: indexer.replace(/\/+$/, ""), headers: {} };
  const key = env.DEMETER_API_KEY?.trim() ?? "";
  if (key !== "") return { base: DEMETER_PREPROD, headers: { project_id: key } };
  throw new Error(
    "The chain proxy has no provider: set DEMETER_API_KEY to a Demeter API key for Cardano " +
      "preprod (in frontend/.env.local when running locally), or start a local devnet, which " +
      "writes INDEXER_URL to the root .env",
  );
}
