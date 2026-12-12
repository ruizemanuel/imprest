import { BlockfrostProvider } from "@meshsdk/core";
import {
  type AccountDeployment,
  type AccountStatus,
  boundHttp,
  chainTime,
  describeError,
  readAccount,
} from "imprest-off-chain";

type Failure = { status: number | undefined; message: string };
type FailingResponse = { status?: number; data?: unknown };
type HttpClient = {
  interceptors: {
    response: {
      use(ok: undefined, fail: (error: { response?: FailingResponse; message?: string }) => unknown): number;
    };
  };
};

const failures = new WeakMap<BlockfrostProvider, Failure[]>();
const ACCOUNT_GONE = /^No (?:Settings )?UTxO at \S+ holds/;

export class AccountReadError extends Error {
  override readonly name = "AccountReadError";

  constructor(
    message: string,
    readonly kind: "proxy" | "gone" | "other",
    readonly status?: number,
  ) {
    super(message);
  }
}

function failureOf(error: { response?: FailingResponse; message?: string }): Failure | undefined {
  const { response } = error;
  if (response === undefined) {
    return { status: undefined, message: "The chain proxy did not answer: check your connection" };
  }
  if (response.status === 404) return undefined;
  const said = (response.data as { message?: unknown } | undefined)?.message;
  const message =
    typeof said === "string" && said !== ""
      ? said
      : response.status === 401 || response.status === 403
        ? "The chain provider refused the proxy's key"
        : describeError(JSON.stringify({ status: response.status, data: response.data }));
  return { status: response.status, message };
}

export function browserProvider(origin: string = location.origin): BlockfrostProvider {
  const provider = new BlockfrostProvider(`${origin}/api/chain`);
  boundHttp(provider);
  const seen: Failure[] = [];
  failures.set(provider, seen);
  // Mesh answers an empty list when a UTxO query fails, so a refused read would
  // otherwise look like an empty account.
  const http = (provider as unknown as { _axiosInstance: HttpClient })._axiosInstance;
  http.interceptors.response.use(undefined, (error) => {
    const failure = failureOf(error);
    if (failure !== undefined) seen.push(failure);
    return Promise.reject(error);
  });
  return provider;
}

function proxyError(failure: Failure): AccountReadError {
  const code = failure.status === undefined ? "" : ` (HTTP ${failure.status})`;
  return new AccountReadError(`${failure.message}${code}`, "proxy", failure.status);
}

function readError(error: unknown, seen: Failure[]): AccountReadError {
  const failure = seen.at(-1);
  if (failure !== undefined) return proxyError(failure);
  const text = describeError(error);
  if (ACCOUNT_GONE.test(text)) {
    return new AccountReadError(
      "No UTxO on preprod holds this account's wallet NFT or Settings: the account was closed " +
        "or migrated, or it was never created on this network.",
      "gone",
    );
  }
  return new AccountReadError(text, "other");
}

export async function loadAccount(
  provider: BlockfrostProvider,
  d: AccountDeployment,
): Promise<{ status: AccountStatus; now: number }> {
  const seen = failures.get(provider) ?? [];
  seen.length = 0;
  try {
    const now = await chainTime(provider);
    const status = await readAccount({ provider, network: "preprod" }, d, now);
    return { status, now };
  } catch (error) {
    throw readError(error, seen);
  }
}

// These errors name the real problem; any other one that follows a refused read most likely
// comes from that read's empty answer.
const EXPLAINED = new Set([
  "BudgetError",
  "PayWindowError",
  "PayLimitError",
  "MaxTxFeeError",
  "RewardsPendingError",
  "StaleAccountError",
  "HotKeyError",
  "DepositRefusedError",
  "NoUtxosError",
  "WrongNetworkError",
  "OtherTestnetError",
  "NoCollateralError",
  "SignDeclinedError",
  "TxBuildError",
  "TxPlanError",
  "TxPartError",
]);

export async function throughProxy<T>(provider: BlockfrostProvider, run: () => Promise<T>): Promise<T> {
  const seen = failures.get(provider) ?? [];
  seen.length = 0;
  try {
    return await run();
  } catch (error) {
    const failure = seen.at(-1);
    if (failure === undefined || (error instanceof Error && EXPLAINED.has(error.name))) throw error;
    throw proxyError(failure);
  }
}
