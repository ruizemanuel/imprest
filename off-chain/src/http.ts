export const READ_TIMEOUT_MS = 15_000;
export const READ_TRIES = 3;
export const WRITE_TIMEOUT_MS = 60_000;
export const UNKNOWN_OUTCOME = "the outcome is unknown";

export type HttpLimits = { readTimeoutMs: number; tries: number; writeTimeoutMs: number };

// A Demeter key can be the first label of the provider's host, and a network error repeats it.
const DEMETER_HOST = /(?<![\w.-])[\w-]+((?:\.[\w-]+)*\.demeter\.run)(?![\w-])/gi;
const DEMETER_KEY = /dmtr_[A-Za-z0-9]+/g;
// A shorter secret would also match inside ordinary words.
const MIN_SECRET_LENGTH = 8;

export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  const known = secrets
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
  return known
    .reduce((rest, secret) => rest.replaceAll(secret, "***"), text)
    .replace(DEMETER_HOST, "***$1")
    .replace(DEMETER_KEY, "dmtr_***");
}

type HttpConfig = { method?: string; url?: string; tries?: number; timeout?: number };
type HttpError = {
  code?: string;
  config?: HttpConfig;
  response?: { status: number };
  request?: unknown;
  message: string;
};
type HttpClient = {
  defaults: { timeout?: number };
  interceptors: {
    request: { use(ok: (config: HttpConfig) => HttpConfig): number };
    response: { use(ok: undefined, fail: (error: HttpError) => Promise<unknown>): number };
  };
  request(config: HttpConfig): Promise<unknown>;
};

const isSubmission = (url: string | undefined) => /(?:^|\/)tx\/submit$/.test(url ?? "");

// Yaci answers 500, or never answers, when two account reads overlap; Mesh's client has no timeout.
// A timed-out POST has an unknown outcome, so it is never repeated.
// Mesh's error parser cannot read a request object under Node, so the final error drops it.
export function boundHttp(provider: object, limits: Partial<HttpLimits> = {}): void {
  const {
    readTimeoutMs = READ_TIMEOUT_MS,
    tries = READ_TRIES,
    writeTimeoutMs = WRITE_TIMEOUT_MS,
  } = limits;
  const { _axiosInstance, _adminAxiosInstance } = provider as Record<
    string,
    HttpClient | undefined
  >;
  const clients = [_axiosInstance, _adminAxiosInstance].filter(
    (client): client is HttpClient => client !== undefined,
  );
  if (clients.length === 0) {
    throw new Error(
      "The provider has no HTTP client to bound: Mesh may have renamed its _axiosInstance",
    );
  }
  for (const http of clients) {
    http.defaults.timeout = readTimeoutMs;
    http.interceptors.request.use((config) => {
      if (config.method?.toLowerCase() !== "get") config.timeout = writeTimeoutMs;
      return config;
    });
    http.interceptors.response.use(undefined, (error) => {
      const { config } = error;
      const timedOut = error.code === "ECONNABORTED" || error.code === "ETIMEDOUT";
      const serverError = (error.response?.status ?? 0) >= 500;
      if (config === undefined || !(timedOut || serverError)) return Promise.reject(error);
      const attempt = (config.tries ?? 1) + 1;
      const isRead = config.method?.toLowerCase() === "get";
      if (isRead && attempt <= tries) return http.request({ ...config, tries: attempt });
      if (timedOut) {
        const call = `${config.method?.toUpperCase()} ${config.url}`;
        const made = attempt - 1;
        error.message = isRead
          ? `${call}: no answer in ${readTimeoutMs} ms after ${made} ${made === 1 ? "try" : "tries"}`
          : isSubmission(config.url)
            ? `${call}: no answer in ${writeTimeoutMs} ms; ${UNKNOWN_OUTCOME} and a transaction ` +
              "may have been accepted, so check the chain before sending it again"
            : `${call}: no answer in ${writeTimeoutMs} ms`;
        error.request = undefined;
      }
      return Promise.reject(error);
    });
  }
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function httpStatus(error: unknown): number | undefined {
  const parsed =
    typeof error === "string"
      ? jsonOf(error)
      : error instanceof Error
        ? (jsonOf(error.message) ?? error)
        : error;
  const status = (parsed as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : undefined;
}

// Mesh's providers throw the JSON text of an HTTP error, response headers included.
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    const said = (error as { message?: unknown }).message;
    return typeof said === "string" ? said : String(error);
  }
}

export function describeError(error: unknown): string {
  const text = errorText(error);
  const parsed = jsonOf(text);
  if (typeof parsed !== "object" || parsed === null) return text;
  const { status, data, message } = parsed as Record<string, unknown>;
  if (typeof status === "number") {
    if (typeof data === "string" && data !== "") return `HTTP ${status}: ${data}`;
    if (typeof data === "object" && data !== null) {
      const said = (data as { message?: unknown }).message;
      return `HTTP ${status}: ${typeof said === "string" ? said : JSON.stringify(data)}`;
    }
    return `HTTP ${status}`;
  }
  return typeof message === "string" ? message : text;
}
