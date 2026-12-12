"use client";

import type { AccountDeployment, AccountStatus } from "imprest-off-chain";
import { useCallback, useEffect, useRef, useState } from "react";

import { AccountReadError, browserProvider, loadAccount } from "@/lib/chain";
import { readIsDue, REFRESH_MS } from "@/lib/format";
import { type StatusView, statusView } from "@/lib/status-view";

export type AccountRead = {
  view: StatusView | undefined;
  status: AccountStatus | undefined;
  chainNow: number | undefined;
  readAt: number | undefined;
  error: AccountReadError | undefined;
};

const NOTHING_READ: AccountRead = {
  view: undefined,
  status: undefined,
  chainNow: undefined,
  readAt: undefined,
  error: undefined,
};

const asReadError = (error: unknown) =>
  error instanceof AccountReadError ? error : new AccountReadError(String(error), "other");

export function useAccount(d: AccountDeployment): AccountRead & { refresh: () => void } {
  const [read, setRead] = useState<AccountRead>(NOTHING_READ);
  const reload = useRef<() => void>(() => undefined);

  useEffect(() => {
    setRead(NOTHING_READ);
    const provider = browserProvider();
    let stopped = false;
    let busy = false;
    let again = false;
    let askedAt: number | undefined;
    const load = async () => {
      if (stopped || document.hidden) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      askedAt = Date.now();
      try {
        const { status, now } = await loadAccount(provider, d);
        if (!stopped) {
          setRead({ view: statusView(status, d, now), status, chainNow: now, readAt: Date.now(), error: undefined });
        }
      } catch (error) {
        if (!stopped) setRead((last) => ({ ...last, error: asReadError(error) }));
      } finally {
        busy = false;
      }
      if (again) {
        again = false;
        void load();
      }
    };
    reload.current = () => void load();
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    const onShow = () => {
      if (readIsDue(askedAt, Date.now())) void load();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      stopped = true;
      reload.current = () => undefined;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [d]);

  const refresh = useCallback(() => reload.current(), []);
  return { ...read, refresh };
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
