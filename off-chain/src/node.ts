import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import type { AccountDeployment } from "./account.js";
import { chainTime } from "./chain.js";
import { accountFromJson, accountToJson } from "./deployment.js";

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

export type ChainProvider = BlockfrostProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string };

export type ReadEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
};

export type ImprestEnv = ReadEnv & { mnemonic: string[] };

export type EnvResult<E extends ReadEnv = ImprestEnv> =
  | { ok: true; env: E }
  | { ok: false; missing: string[] };

const ENV_FILES = ["../.env", ".env.local", ".env"];

export function loadEnv(o: { signing: false; envFiles?: string[] }): EnvResult<ReadEnv>;
export function loadEnv(o?: { signing?: true; envFiles?: string[] }): EnvResult;
export function loadEnv({
  signing = true,
  envFiles = ENV_FILES,
}: { signing?: boolean; envFiles?: string[] } = {}): EnvResult<ReadEnv> {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else {
    const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
    if (!apiKey) missing.push("DEMETER_API_KEY (or start a local devnet: INDEXER_URL)");
    provider = {
      kind: "blockfrost",
      url: demeterUrl(network in NETWORK_IDS ? network : "preview", apiKey),
    };
  }

  const mnemonicRaw = signing ? (process.env.MNEMONIC ?? "").trim() : "";
  if (signing && !mnemonicRaw) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  const read: ReadEnv = { network, networkId: NETWORK_IDS[network], provider };
  if (!signing) return { ok: true, env: read };
  const env: ImprestEnv = { ...read, mnemonic: mnemonicRaw.split(/\s+/) };
  return { ok: true, env };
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

// Yaci answers 500, or never answers, when two account reads overlap, and Mesh's HTTP client
// has no timeout, so a lost read waited forever. A failed GET is asked again.
// Mesh's error parser cannot read a request object under Node, so the final error drops it.
export function boundHttp(provider: ChainProvider, timeoutMs = 15_000, tries = 3): void {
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

export function createProvider(config: ProviderConfig): ChainProvider {
  const provider: ChainProvider =
    config.kind === "yaci"
      ? config.adminUrl
        ? new YaciProvider(config.url, config.adminUrl)
        : new YaciProvider(config.url)
      : new BlockfrostProvider(config.url);
  boundHttp(provider);
  return provider;
}

export async function resolveNetwork(
  env: Pick<ImprestEnv, "network" | "provider">,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // Yaci Store serves no genesis endpoint.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

export const DEPLOYMENT_FILE = "account.json";

export function loadDeployment(path = DEPLOYMENT_FILE): AccountDeployment | null {
  if (!existsSync(path)) return null;
  try {
    return accountFromJson(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function saveDeployment(deployment: AccountDeployment, path = DEPLOYMENT_FILE): void {
  writeFileSync(path, `${accountToJson(deployment)}\n`);
}

export async function createWalletFromEnv(env: ImprestEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // MeshWallet reads its UTxOs through the provider's cache (kept for 10 s) and
  // a submit clears it, so the wallet and the builders must share this provider
  // or the next build spends UTxOs the last one already spent.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // The indexer answers 404 until the tx is included.
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

export async function waitUntil(
  provider: ChainProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
