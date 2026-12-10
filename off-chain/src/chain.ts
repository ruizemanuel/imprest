import type { IFetcher, NetworkInput, TxWallet } from "@meshsdk/core";

import type { ChainProvider } from "./node.js";

export type TxContext = {
  provider: ChainProvider;
  network: NetworkInput;
  payer: TxWallet;
};

/** Apply waits for the propose window to end, so a short one keeps devnet tests fast. */
export const DEVNET_PROPOSE_TTL_MS = 15_000;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}
