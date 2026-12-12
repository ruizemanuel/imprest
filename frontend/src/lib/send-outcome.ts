import { describeError, isNotFound } from "imprest-off-chain";

export type SendFailure = {
  kind: "unknown" | "maybe-landed" | "account-changed" | "expired" | "retry";
  message: string;
};

const ACCOUNT_CHANGE = -4;

export const ACCOUNT_CHANGED =
  "The wallet switched to another account while it was signing, so nothing was sent. " +
  "Connect it again, so that this page works with the key of the account it is on now.";

export const MAYBE_LANDED =
  "The transaction's inputs are already spent, so it may have landed: sent from here before, " +
  "or by another member. Look at the Status tab before you build it again.";

type Coded = { name?: unknown; code?: unknown; details?: { reason?: unknown; walletCode?: unknown } };

export function isAccountChange(error: unknown): boolean {
  const coded = (error ?? {}) as Coded;
  if (coded.code === ACCOUNT_CHANGE) return true;
  const { reason, walletCode } = coded.details ?? {};
  return coded.code === "SIGNER_FAILED" && (reason === "accountChanged" || walletCode === ACCOUNT_CHANGE);
}

const named = (error: unknown, name: string) => error instanceof Error && error.name === name;

export function sendFailure(error: unknown): SendFailure {
  if (isAccountChange(error)) return { kind: "account-changed", message: ACCOUNT_CHANGED };
  if (named(error, "UnknownOutcomeError")) return { kind: "unknown", message: describeError(error) };
  if (named(error, "StaleAccountError")) return { kind: "maybe-landed", message: MAYBE_LANDED };
  if (named(error, "TxExpiredError")) return { kind: "expired", message: describeError(error) };
  return { kind: "retry", message: describeError(error) };
}

export async function txLanded(
  provider: { fetchUTxOs(txHash: string): Promise<unknown[]> },
  txHash: string,
): Promise<boolean> {
  const outputs = await provider
    .fetchUTxOs(txHash)
    .catch((error: unknown) => (isNotFound(error) ? [] : Promise.reject(error)));
  return outputs.length > 0;
}
