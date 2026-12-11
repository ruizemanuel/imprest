export const READ_TIMEOUT_MS = 15_000;
export const READ_TRIES = 3;
export const WRITE_TIMEOUT_MS = 60_000;

export type HttpLimits = { readTimeoutMs: number; tries: number; writeTimeoutMs: number };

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
          : `${call}: no answer in ${writeTimeoutMs} ms; the outcome is unknown and a transaction ` +
            "may have been accepted, so check the chain before sending it again";
        error.request = undefined;
      }
      return Promise.reject(error);
    });
  }
}
