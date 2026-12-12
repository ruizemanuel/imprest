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
import { boundHttp } from "../http.js";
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
): Promise<{ wallet: MeshWallet; address: string; keyHash: string; words: string[] }> {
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
  await fund(provider, address, topupsAda);

  const { pubKeyHash } = deserializeAddress(address);
  return { wallet, address, keyHash: pubKeyHash, words };
}

export async function fund(
  provider: YaciProvider,
  address: string,
  topupsAda: string[],
): Promise<void> {
  const before = (await provider.fetchAddressUTxOs(address)).length;
  for (const ada of topupsAda) await topup(provider, address, ada);
  await waitForUtxos(provider, address, before + topupsAda.length);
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
