"use client";

import type { AccountDeployment } from "imprest-off-chain";
import { useEffect, useState } from "react";

import { AccountReadError, browserProvider, loadAccount } from "@/lib/chain";
import { type StatusView, statusView } from "@/lib/status-view";

export const REFRESH_MS = 20_000;

export type AccountRead = {
  view: StatusView | undefined;
  readAt: number | undefined;
  error: AccountReadError | undefined;
};

const NOTHING_READ: AccountRead = { view: undefined, readAt: undefined, error: undefined };

const asReadError = (error: unknown) =>
  error instanceof AccountReadError ? error : new AccountReadError(String(error), "other");

export function useAccount(d: AccountDeployment): AccountRead {
  const [read, setRead] = useState<AccountRead>(NOTHING_READ);

  useEffect(() => {
    setRead(NOTHING_READ);
    const provider = browserProvider();
    let stopped = false;
    let busy = false;
    const load = async () => {
      if (busy || stopped || document.hidden) return;
      busy = true;
      try {
        const { status, now } = await loadAccount(provider, d);
        if (!stopped) setRead({ view: statusView(status, d, now), readAt: Date.now(), error: undefined });
      } catch (error) {
        if (!stopped) setRead((last) => ({ ...last, error: asReadError(error) }));
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    const onShow = () => void load();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [d]);

  return read;
}

export function useNow(everyMs = 1_000): number | undefined {
  const [now, setNow] = useState<number | undefined>(undefined);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
