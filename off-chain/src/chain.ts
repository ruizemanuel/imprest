import { type IFetcher, type NetworkInput, type TxWallet, YaciProvider } from "@meshsdk/core";

import type { ChainProvider } from "./node.js";

export type TxContext = {
  provider: ChainProvider;
  network: NetworkInput;
  payer: TxWallet;
};

// A longer Propose window gives the quorum more time to sign and delays the Apply
// by as much, since the Apply is only valid once the window has closed.
export const PROPOSE_TTL_MS = 600_000;
export const DEVNET_PROPOSE_TTL_MS = 15_000;
export const SLOT_MS = 1_000;

export function proposeTtlMs(ctx: Pick<TxContext, "provider">, ttlMs?: number): number {
  if (ttlMs === undefined) {
    return ctx.provider instanceof YaciProvider ? DEVNET_PROPOSE_TTL_MS : PROPOSE_TTL_MS;
  }
  if (!Number.isInteger(ttlMs) || ttlMs < SLOT_MS) {
    throw new Error(
      `The Propose window ttlMs must be a positive whole number of milliseconds, at least one ` +
        `slot (${SLOT_MS} ms), got ${ttlMs}`,
    );
  }
  return ttlMs;
}

// A validity range built from the latest block never starts ahead of the slot the
// node checks it against, as one built from the local clock can while the next
// block is pending.
export async function chainTime(fetcher: Pick<IFetcher, "get">): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

export function isNotFound(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    return (error as { status?: unknown }).status === 404;
  }
  if (typeof error !== "string") return false;
  try {
    return JSON.parse(error)?.status === 404;
  } catch {
    return false;
  }
}

export async function rewardBalance(
  ctx: Pick<TxContext, "provider">,
  rewardAddress: string,
): Promise<bigint> {
  try {
    const { rewards } = await ctx.provider.fetchAccountInfo(rewardAddress);
    return BigInt(rewards ?? 0);
  } catch (error) {
    if (isNotFound(error)) return 0n;
    throw error;
  }
}

// Yaci drops one of two overlapping accounts/ reads.
export async function rewardBalances(
  ctx: Pick<TxContext, "provider">,
  rewardAddresses: string[],
): Promise<bigint[]> {
  const balances: bigint[] = [];
  for (const address of rewardAddresses) balances.push(await rewardBalance(ctx, address));
  return balances;
}

export async function isRegistered(
  ctx: Pick<TxContext, "provider">,
  rewardAddress: string,
): Promise<boolean> {
  const { provider } = ctx;
  if (provider instanceof YaciProvider) return registeredOnYaci(provider, rewardAddress);
  // Dolos answers `active: false` for a registered credential that delegates to no pool, so
  // `registered` decides when it is sent. Mesh maps `active || active_epoch !== null`, which
  // also holds for a deregistered account.
  try {
    const account = await provider.get(`accounts/${rewardAddress}`);
    return (account?.registered ?? account?.active) === true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

type CertificateRow = { address: string; slot: number; tx_index: number; cert_index: number };

const positionOf = (row: CertificateRow) => [row.slot, row.tx_index, row.cert_index];

function laterRow(a: CertificateRow | undefined, b: CertificateRow): CertificateRow {
  if (a === undefined) return b;
  const [pa, pb] = [positionOf(a), positionOf(b)];
  const k = pa.findIndex((x, i) => x !== pb[i]);
  return k !== -1 && pb[k]! > pa[k]! ? b : a;
}

// Yaci Store's account endpoint answers for any stake address and does not say
// whether it is registered, so the certificates it indexed decide.
async function registeredOnYaci(provider: YaciProvider, rewardAddress: string): Promise<boolean> {
  const latest = async (path: string): Promise<CertificateRow | undefined> => {
    let found: CertificateRow | undefined;
    for (let page = 1; ; page++) {
      const rows: CertificateRow[] = await provider.get(`${path}?page=${page}&count=100`);
      if (!Array.isArray(rows) || rows.length === 0) return found;
      for (const row of rows) if (row.address === rewardAddress) found = laterRow(found, row);
    }
  };
  const [registration, deregistration] = await Promise.all([
    latest("stake/registrations"),
    latest("stake/deregistrations"),
  ]);
  if (registration === undefined) return false;
  return deregistration === undefined || laterRow(deregistration, registration) === registration;
}
