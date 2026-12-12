"use client";

import { describeError } from "imprest-off-chain";
import { useState } from "react";

import { NO_WALLET } from "@/lib/browser-wallets";
import { explorer } from "@/lib/format";
import { ACCOUNT_CHANGED, isAccountChange, txLanded } from "@/lib/send-outcome";
import { useWallet } from "@/lib/wallet";

import { Hash } from "./bits";

export function actionText(error: unknown): string {
  return isAccountChange(error) ? ACCOUNT_CHANGED : describeError(error);
}

export function WalletConnect({ asks }: { asks: string }) {
  const { wallets, connected, connecting, error, connect, disconnect } = useWallet();
  if (connected !== undefined) {
    return (
      <div className="wallet wallet-on">
        <p>
          Connected to <strong>{connected.name}</strong>, whose key is <Hash value={connected.key} />.{" "}
          <button type="button" className="button-quiet" onClick={() => disconnect()}>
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

// The same transaction is never offered for sending again: it may land yet, and a rebuilt one
// could then pay twice.
export function Unsure({
  txHash,
  message,
  provider,
  onFound,
  onRefresh,
}: {
  txHash: string;
  message: string;
  provider: { fetchUTxOs(txHash: string): Promise<unknown[]> };
  onFound: (txHash: string) => void;
  onRefresh: () => void;
}) {
  const [looking, setLooking] = useState<"idle" | "busy" | "absent">("idle");
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const look = async () => {
    setLooking("busy");
    setProblem(undefined);
    try {
      if (await txLanded(provider, txHash)) {
        onFound(txHash);
        return;
      }
      setLooking("absent");
    } catch (error) {
      setProblem(describeError(error));
      setLooking("idle");
    }
  };
  return (
    <div className="unsure" role="alert">
      <p className="problem">{message}</p>
      <p>
        Its transaction is <Hash value={txHash} href={explorer.transaction(txHash)} keep={10} />.
      </p>
      {looking === "absent" ? (
        <p className="quiet">Preprod does not show it yet. It may still land; look again in a minute.</p>
      ) : null}
      {problem === undefined ? null : <p className="problem">{problem}</p>}
      <p className="actions">
        <button type="button" className="button" disabled={looking === "busy"} onClick={() => void look()}>
          {looking === "busy" ? "Looking for it…" : "Look for it on preprod"}
        </button>
        <button type="button" className="button-quiet" onClick={onRefresh}>
          Read the account again
        </button>
      </p>
    </div>
  );
}
