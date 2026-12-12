"use client";

import { assertTestnet, type Cip30Api, describeError, walletKeyHash } from "imprest-off-chain";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from "react";

import { type BrowserWallet, browserWallets, connectionError } from "./browser-wallets";
import { type WalletChain, walletChain } from "./chain";

export type ConnectedWallet = { id: string; name: string; api: Cip30Api; key: string; chain: WalletChain };

export type WalletState = {
  wallets: BrowserWallet[] | undefined;
  connected: ConnectedWallet | undefined;
  connecting: string | undefined;
  error: string | undefined;
  connect: (id: string) => Promise<void>;
  disconnect: (why?: string) => void;
};

// Extensions add themselves to window.cardano at their own pace, some after the page loads.
const SCANS_MS = [0, 500, 1_500, 4_000];

const WalletContext = createContext<WalletState | undefined>(undefined);

export function WalletProvider({ children }: { children: ReactNode }) {
  const [wallets, setWallets] = useState<BrowserWallet[] | undefined>(undefined);
  const [connected, setConnected] = useState<ConnectedWallet | undefined>(undefined);
  const [connecting, setConnecting] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    const timers = SCANS_MS.map((ms, k) =>
      setTimeout(() => {
        const found = browserWallets((window as { cardano?: unknown }).cardano);
        if (found.length > 0 || k === SCANS_MS.length - 1) setWallets(found);
      }, ms),
    );
    return () => timers.forEach(clearTimeout);
  }, []);

  const connect = useCallback(
    async (id: string) => {
      const wallet = wallets?.find((entry) => entry.id === id);
      if (wallet === undefined) return;
      setConnecting(id);
      setError(undefined);
      let api: Cip30Api;
      try {
        api = await wallet.enable();
      } catch (refused) {
        setError(connectionError(refused));
        setConnecting(undefined);
        return;
      }
      try {
        await assertTestnet(api);
        setConnected({ id, name: wallet.name, api, key: await walletKeyHash(api), chain: walletChain(api) });
      } catch (failed) {
        setConnected(undefined);
        setError(describeError(failed));
      } finally {
        setConnecting(undefined);
      }
    },
    [wallets],
  );

  const disconnect = useCallback((why?: string) => {
    setConnected(undefined);
    setError(why);
  }, []);

  const state = useMemo(
    () => ({ wallets, connected, connecting, error, connect, disconnect }),
    [wallets, connected, connecting, error, connect, disconnect],
  );
  return <WalletContext.Provider value={state}>{children}</WalletContext.Provider>;
}

export function useWallet(): WalletState {
  const state = useContext(WalletContext);
  if (state === undefined) throw new Error("useWallet needs a WalletProvider above it");
  return state;
}
