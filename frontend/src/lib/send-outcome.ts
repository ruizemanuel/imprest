import { resolveTxHash } from "@meshsdk/core";
import { chainTime, describeError, isNotFound } from "imprest-off-chain";

export type SendFailure = {
  kind: "unknown" | "maybe-landed" | "stale" | "account-changed" | "expired" | "retry";
  message: string;
};

const ACCOUNT_CHANGE = -4;

export const ACCOUNT_CHANGED =
  "The wallet switched to another account while it was signing, so nothing was sent. " +
  "Connect it again, so that this page works with the key of the account it is on now.";

export const MAYBE_LANDED =
  "The transaction's inputs are already spent, so it may have landed: sent from here before, " +
  "or by another member. Look at the Status tab before you build it again.";

export const STALE =
  "Nothing was sent: an output this transaction spends has been spent since it was built, or is " +
  "not on preprod yet. Review it again.";

type Coded = { name?: unknown; code?: unknown; details?: { reason?: unknown; walletCode?: unknown } };

export function isAccountChange(error: unknown): boolean {
  const coded = (error ?? {}) as Coded;
  if (coded.code === ACCOUNT_CHANGE) return true;
  const { reason, walletCode } = coded.details ?? {};
  return coded.code === "SIGNER_FAILED" && (reason === "accountChanged" || walletCode === ACCOUNT_CHANGE);
}

const named = (error: unknown, name: string) => error instanceof Error && error.name === name;

// A form sends a transaction again only after a failure that shows it was not taken, so spent
// inputs mean the chain moved on; a transaction passed between members may have been sent by
// another of them.
export function sendFailure(error: unknown, o: { passed?: boolean } = {}): SendFailure {
  if (isAccountChange(error)) return { kind: "account-changed", message: ACCOUNT_CHANGED };
  if (named(error, "UnknownOutcomeError")) return { kind: "unknown", message: describeError(error) };
  if (named(error, "StaleAccountError")) {
    return o.passed === true ? { kind: "maybe-landed", message: MAYBE_LANDED } : { kind: "stale", message: STALE };
  }
  if (named(error, "TxExpiredError")) return { kind: "expired", message: describeError(error) };
  return { kind: "retry", message: describeError(error) };
}

// A transaction whose outcome is unknown may land yet, and a rebuilt one could then pay twice.
export function afterSend(failure: SendFailure): "disconnect" | "unsure" | "review" | "retry" {
  if (failure.kind === "account-changed") return "disconnect";
  if (failure.kind === "unknown" || failure.kind === "maybe-landed") return "unsure";
  return failure.kind === "stale" ? "review" : "retry";
}

export type UnsureStep<C> = { kind: "unsure"; txHash: string; message: string; chain: C; validUntil?: number };

export function stepAfterFailure<C, Ready extends { kind: "ready" }>(
  failure: SendFailure,
  sent: { unsignedTx: string; chain: C; validUntil?: number | undefined },
  ready: (problem: string) => Ready,
): { kind: "editing"; problem?: string } | UnsureStep<C> | Ready {
  const next = afterSend(failure);
  if (next === "disconnect") return { kind: "editing" };
  if (next === "review") return { kind: "editing", problem: failure.message };
  if (next === "retry") return ready(failure.message);
  const { validUntil } = sent;
  return {
    kind: "unsure",
    txHash: resolveTxHash(sent.unsignedTx),
    message: failure.message,
    chain: sent.chain,
    ...(validUntil === undefined ? {} : { validUntil }),
  };
}

// The ledger takes a transaction only while its slot is below the upper bound.
export const windowClosed = (validUntil: number | undefined, now: number | undefined): boolean =>
  validUntil !== undefined && now !== undefined && now >= validUntil;

export async function txLanded(
  provider: { fetchUTxOs(txHash: string): Promise<unknown[]> },
  txHash: string,
): Promise<boolean> {
  const outputs = await provider
    .fetchUTxOs(txHash)
    .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
  return outputs.length > 0;
}

export type LookProvider = {
  fetchUTxOs(txHash: string): Promise<unknown[]>;
  get(url: string): Promise<unknown>;
};

// The ledger takes a transaction only before its window ends. Preprod's indexer shows one about
// 20 s after its block, so the chain has to pass the end by a margin before its absence counts.
export const GONE_MARGIN_MS = 120_000;

export async function txOutcome(
  provider: LookProvider,
  txHash: string,
  validUntil?: number,
): Promise<"landed" | "pending" | "gone"> {
  const now = validUntil === undefined ? undefined : await chainTime(provider);
  if (await txLanded(provider, txHash)) return "landed";
  if (now === undefined || validUntil === undefined) return "pending";
  return now >= validUntil + GONE_MARGIN_MS ? "gone" : "pending";
}

export function latestOnly(): { begin(): () => boolean; cancel(): void } {
  let current = 0;
  return {
    begin() {
      const mine = ++current;
      return () => current === mine;
    },
    cancel() {
      current += 1;
    },
  };
}
