import { BlockfrostProvider, CachedFetcher } from "@meshsdk/core";
import {
  type AccountDeployment,
  type AccountStatus,
  type Cip30Api,
  boundHttp,
  chainTime,
  describeError,
  readAccount,
  type TxContext,
  UNKNOWN_OUTCOME,
} from "imprest-off-chain";

type Failure = { status: number | undefined; message: string };
type FailingResponse = { status?: number; data?: unknown; headers?: Record<string, unknown> };
type RequestConfig = { url?: string; method?: string };
type HttpError = { response?: FailingResponse; message?: string; config?: RequestConfig };
type HttpClient = {
  interceptors: {
    request: { use(ok: (config: RequestConfig) => RequestConfig): number };
    response: { use(ok: undefined, fail: (error: HttpError) => unknown): number };
  };
};
type Seen = { failures: Failure[]; submission: "none" | "refused" | "unknown" };

const seenBy = new WeakMap<BlockfrostProvider, Seen>();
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

export class UnknownOutcomeError extends Error {
  override readonly name = "UnknownOutcomeError";
}

const isSubmission = (config: RequestConfig | undefined) =>
  config?.method?.toLowerCase() === "post" && /(?:^|\/)tx\/submit$/.test(config.url ?? "");

function failureOf(error: HttpError): Failure | undefined {
  const { response } = error;
  if (response === undefined) {
    return { status: undefined, message: "The chain proxy did not answer: check your connection" };
  }
  if (response.status === 404) return undefined;
  const said = (response.data as { message?: unknown } | undefined)?.message;
  const message =
    typeof said === "string" && said !== ""
      ? said
      : response.status === 429
        ? response.headers?.["x-vercel-mitigated"] !== undefined
          ? "Too many requests from your connection reached the chain proxy: wait a minute and try again"
          : "The chain provider is over its limit: wait a minute and try again"
        : response.status === 401 || response.status === 403
          ? "The chain provider refused the proxy's key"
          : describeError(JSON.stringify({ status: response.status, data: response.data }));
  return { status: response.status, message };
}

export function browserProvider(origin: string = location.origin): BlockfrostProvider {
  const provider = new BlockfrostProvider(`${origin}/api/chain`);
  boundHttp(provider);
  const seen: Seen = { failures: [], submission: "none" };
  seenBy.set(provider, seen);
  // Mesh answers an empty list when a UTxO query fails, so a refused read would
  // otherwise look like an empty account.
  const http = (provider as unknown as { _axiosInstance: HttpClient })._axiosInstance;
  http.interceptors.request.use((config) => {
    if (isSubmission(config)) seen.submission = "unknown";
    return config;
  });
  http.interceptors.response.use(undefined, (error) => {
    const failure = failureOf(error);
    if (failure !== undefined) seen.failures.push(failure);
    // Only a 4xx answer to the submission itself proves the transaction was not taken; the proxy
    // answers 502 or 504 when it cannot tell.
    const status = error.response?.status;
    if (isSubmission(error.config) && status !== undefined && status >= 400 && status < 500) {
      seen.submission = "refused";
    }
    return Promise.reject(error);
  });
  return provider;
}

function freshSeen(provider: BlockfrostProvider): Seen {
  const seen = seenBy.get(provider) ?? { failures: [], submission: "none" };
  seen.failures.length = 0;
  seen.submission = "none";
  return seen;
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
  const seen = freshSeen(provider);
  try {
    const now = await chainTime(provider);
    const status = await readAccount({ provider, network: "preprod" }, d, now);
    return { status, now };
  } catch (error) {
    throw readError(error, seen.failures);
  }
}

// These errors name the real problem; any other one that follows a refused read most likely
// comes from that read's empty answer, as a stale account does from an empty address.
const EXPLAINED = new Set([
  "BudgetError",
  "PayWindowError",
  "PayLimitError",
  "MaxTxFeeError",
  "RewardsPendingError",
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
  "TxExpiredError",
  "NotAMemberError",
  "NothingToSignError",
  "ConfigInvalidError",
  "EnvelopeMismatchError",
  "TwinRefusedError",
  "ForgeryRefusedError",
]);

function unknownOutcome(failure: Failure | undefined): UnknownOutcomeError {
  const answer = failure?.status === undefined ? "no answer" : `HTTP ${failure.status}`;
  const why =
    failure === undefined
      ? "it has not shown up on the chain yet"
      : `the chain proxy could not confirm it (${answer})`;
  return new UnknownOutcomeError(
    `The transaction was sent, but ${why}, so ${UNKNOWN_OUTCOME}. The account's Status tab ` +
      "shows it once it lands: look there before you send anything again.",
  );
}

// Once a submission went out without a refusal, a rebuilt transaction could pay twice, so no
// error after it may read as one to retry.
export async function throughProxy<T>(provider: BlockfrostProvider, run: () => Promise<T>): Promise<T> {
  const seen = freshSeen(provider);
  try {
    return await run();
  } catch (error) {
    const failure = seen.failures.at(-1);
    if (seen.submission === "unknown") throw unknownOutcome(failure);
    if (failure === undefined || (error instanceof Error && EXPLAINED.has(error.name))) throw error;
    throw proxyError(failure);
  }
}

export type WalletChain = { ctx: TxContext; provider: BlockfrostProvider };

// One provider per connected wallet keeps Mesh's cache of protocol parameters, cost models and
// reference scripts from one build to the next.
export function walletChain(api: Cip30Api, provider: BlockfrostProvider = browserProvider()): WalletChain {
  return { ctx: { provider, network: "preprod", payer: api }, provider };
}

// A send may spend the account's UTxOs even when its outcome is unknown, so none read before
// it can be trusted after it.
export async function sending<T>(
  chain: Pick<WalletChain, "provider">,
  run: () => Promise<T>,
  forget = (provider: BlockfrostProvider) => CachedFetcher.wrap(provider).clearVolatile(),
): Promise<T> {
  try {
    return await throughProxy(chain.provider, run);
  } finally {
    forget(chain.provider);
  }
}
