import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  deserializeAddress,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";
import { describe, it } from "vitest";

import { periodEnd } from "../accounting.js";
import { hasBundledBlueprint } from "../blueprint.js";
import { chainTime } from "../chain.js";
import { resolveNetwork, waitForTx } from "../node.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

export const canRunDevnet = indexerUrl !== "" && hasBundledBlueprint();

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

// The devnet's 600-slot epochs and 300-slot safe zone let the node translate
// slots to time as few as 301 slots ahead (PastHorizon past that), so a Pay's
// 10-minute validity range starts this far back to end inside the horizon.
export const DEVNET_PAY_BACKDATE_MS = 400_000;

// A start backdated before the current period's would plan the previous period,
// whose end has passed.
export async function devnetPayTime(provider: YaciProvider, interval: number): Promise<number> {
  for (;;) {
    const tip = await chainTime(provider);
    const ready = periodEnd(tip, interval) - interval + DEVNET_PAY_BACKDATE_MS;
    if (tip >= ready) return tip - DEVNET_PAY_BACKDATE_MS;
    await new Promise((r) => setTimeout(r, ready - tip));
  }
}

export function devnetProvider(): YaciProvider {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  boundHttp(provider);
  return provider;
}

type HttpConfig = { method?: string; url?: string; tries?: number };
type HttpError = {
  code?: string;
  config?: HttpConfig;
  response?: { status: number };
  request?: unknown;
  message: string;
};
type HttpClient = {
  defaults: { timeout?: number };
  interceptors: {
    response: { use(ok: undefined, fail: (error: HttpError) => Promise<unknown>): number };
  };
  request(config: HttpConfig): Promise<unknown>;
};

// Yaci's account lookup answers 500, or never answers, when two overlap, and Mesh's HTTP client
// has no timeout, so a lost read waited until the test's own timeout. A failed read is asked again.
// Mesh's error parser cannot read a request object under Node, so the final error drops it.
export function boundHttp(provider: YaciProvider, timeoutMs = 15_000, tries = 3): void {
  const { _axiosInstance, _adminAxiosInstance } = provider as unknown as Record<
    string,
    HttpClient | undefined
  >;
  for (const http of [_axiosInstance, _adminAxiosInstance]) {
    if (http === undefined) continue;
    http.defaults.timeout = timeoutMs;
    http.interceptors.response.use(undefined, (error) => {
      const { config } = error;
      const timedOut = error.code === "ECONNABORTED" || error.code === "ETIMEDOUT";
      const serverError = (error.response?.status ?? 0) >= 500;
      if (config === undefined || !(timedOut || serverError)) return Promise.reject(error);
      const attempt = (config.tries ?? 1) + 1;
      if (config.method?.toLowerCase() === "get" && attempt <= tries) {
        return http.request({ ...config, tries: attempt });
      }
      if (timedOut) {
        const read = `${config.method?.toUpperCase()} ${config.url}`;
        error.message = `${read}: no answer in ${timeoutMs} ms after ${attempt - 1} tries`;
        error.request = undefined;
      }
      return Promise.reject(error);
    });
  }
}

export type NodeEvaluation = Record<string, { memory: number; steps: number }>;

// Mesh's YaciProvider.evaluateTx rejects Ogmios' `withdraw:` redeemer key.
export async function evaluateAtNode(txHex: string): Promise<NodeEvaluation> {
  const response = await fetch(`${indexerUrl.replace(/\/?$/, "/")}utils/txs/evaluate`, {
    method: "POST",
    headers: { "Content-Type": "application/cbor" },
    body: txHex,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`The node answered ${response.status}: ${text}`);
  const evaluation = (
    JSON.parse(text) as { result?: { EvaluationResult?: NodeEvaluation } }
  ).result?.EvaluationResult;
  if (evaluation === undefined) throw new Error(`The node did not evaluate: ${text}`);
  return evaluation;
}

export function devnetNetwork(provider: YaciProvider): Promise<NetworkInput> {
  return resolveNetwork(
    { network: "preview", provider: { kind: "yaci", url: indexerUrl, adminUrl } },
    provider,
  );
}

export async function freshWallet(
  provider: YaciProvider,
  topupsAda: string[],
): Promise<{ wallet: MeshWallet; address: string; keyHash: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();

  for (const ada of topupsAda) await topup(provider, address, ada);
  await waitForUtxos(provider, address, topupsAda.length);

  const { pubKeyHash } = deserializeAddress(address);
  return { wallet, address, keyHash: pubKeyHash };
}

// Two suites topping up at once make Yaci's faucet spend the same input twice:
// the second answers 500 "Topup failed" and a later try goes through.
async function topup(provider: YaciProvider, address: string, ada: string, tries = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      await provider.addressTopup(address, ada);
      return;
    } catch (error) {
      if (attempt >= tries) throw error;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

async function waitForUtxos(
  provider: YaciProvider,
  address: string,
  count: number,
  tries = 60,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if ((await provider.fetchAddressUTxOs(address)).length >= count) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`the faucet did not fund ${address} in time`);
}

export async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

export function waitTx(provider: YaciProvider, txHash: string): Promise<void> {
  return waitForTx(provider, txHash);
}
