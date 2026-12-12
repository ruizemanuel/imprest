"use client";

import type { BlockfrostProvider } from "@meshsdk/core";
import { type Cip30Api, describeError, type TxContext } from "imprest-off-chain";

import { NO_WALLET } from "@/lib/browser-wallets";
import { browserProvider } from "@/lib/chain";
import { explorer } from "@/lib/format";
import { useWallet } from "@/lib/wallet";

import { Hash } from "./bits";

const ACCOUNT_CHANGE = -4;

export type WalletChain = { ctx: TxContext; provider: BlockfrostProvider };

export function walletContext(api: Cip30Api): WalletChain {
  const provider = browserProvider();
  return { ctx: { provider, network: "preprod", payer: api }, provider };
}

export function actionText(error: unknown): string {
  if ((error as { code?: unknown } | null)?.code === ACCOUNT_CHANGE) {
    return "The wallet changed accounts: connect it again.";
  }
  return describeError(error);
}

export function WalletConnect({ asks }: { asks: string }) {
  const { wallets, connected, connecting, error, connect, disconnect } = useWallet();
  if (connected !== undefined) {
    return (
      <div className="wallet wallet-on">
        <p>
          Connected to <strong>{connected.name}</strong>, whose key is <Hash value={connected.key} />.{" "}
          <button type="button" className="button-quiet" onClick={disconnect}>
            Disconnect
          </button>
        </p>
      </div>
    );
  }
  return (
    <div className="wallet">
      <p>{asks}</p>
      {wallets === undefined ? (
        <p className="quiet" role="status">
          Looking for a wallet extension…
        </p>
      ) : wallets.length === 0 ? (
        <p className="problem" role="alert">
          {NO_WALLET}
        </p>
      ) : (
        <ul className="wallet-list">
          {wallets.map((wallet) => (
            <li key={wallet.id}>
              <button
                type="button"
                className="button wallet-button"
                disabled={connecting !== undefined}
                onClick={() => void connect(wallet.id)}
              >
                {wallet.icon === undefined ? null : <img src={wallet.icon} alt="" width={20} height={20} />}
                {connecting === wallet.id ? `Connecting to ${wallet.name}…` : `Connect ${wallet.name}`}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error === undefined ? null : (
        <p className="problem" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function Landed({ txHash, what }: { txHash: string; what: string }) {
  return (
    <div className="landed" role="status">
      <p>
        <strong>{what} is on preprod</strong> in transaction{" "}
        <Hash value={txHash} href={explorer.transaction(txHash)} keep={10} />.
      </p>
      <p className="quiet">The account is read again now, so its figures show it.</p>
    </div>
  );
}
