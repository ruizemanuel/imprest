import { describe, expect, it } from "vitest";

import { AccountReadError, browserProvider, loadAccount, throughProxy } from "./chain";
import { DEPLOYED } from "./deployments";

type Reply = { status: number; data: unknown };
type AdapterConfig = { url?: string };

const BLOCK = { status: 200, data: { time: 1_765_553_400, height: 4_100_000, slot: 110_000_000 } };

function fakeProxy(answer: (url: string) => Reply) {
  const provider = browserProvider("http://localhost:3000");
  const http = (provider as unknown as { _axiosInstance: { defaults: { adapter: unknown } } })
    ._axiosInstance;
  http.defaults.adapter = async (config: AdapterConfig) => {
    const { status, data } = answer(config.url ?? "");
    const response = { status, data, statusText: "", headers: {}, config };
    if (status >= 200 && status < 300) return response;
    throw Object.assign(new Error(`Request failed with status code ${status}`), {
      config,
      response,
      isAxiosError: true,
    });
  };
  return provider;
}

const refusal = (status: number, message: string): Reply => ({
  status,
  data: { status_code: status, error: "Refused", message },
});

describe("loadAccount", () => {
  it("explains a refused read instead of showing an empty account", async () => {
    const provider = fakeProxy((url) =>
      url === "blocks/latest" ? BLOCK : refusal(429, "The chain proxy is over its request limit"),
    );
    const failure = await loadAccount(provider, DEPLOYED.demo).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AccountReadError);
    expect(failure).toMatchObject({ kind: "proxy", status: 429 });
    expect((failure as Error).message).toContain("over its request limit");
    expect((failure as Error).message).not.toContain("No UTxO");
  });

  it("passes on what the proxy says is missing", async () => {
    const provider = fakeProxy(() => refusal(503, "set DEMETER_API_KEY in frontend/.env.local"));
    await expect(loadAccount(provider, DEPLOYED.demo)).rejects.toMatchObject({
      kind: "proxy",
      status: 503,
      message: expect.stringContaining("DEMETER_API_KEY"),
    });
  });

  it("says an account whose wallet is gone was closed or migrated", async () => {
    const provider = fakeProxy((url) => (url === "blocks/latest" ? BLOCK : { status: 200, data: [] }));
    await expect(loadAccount(provider, DEPLOYED.open)).rejects.toMatchObject({
      kind: "gone",
      message: expect.stringMatching(/closed or migrated/),
    });
  });
});

describe("throughProxy", () => {
  it("names a refused read instead of the error it led to, and keeps an error a builder explains", async () => {
    const provider = fakeProxy(() => refusal(429, "The chain proxy is over its limit for this visitor"));
    const read = () => provider.fetchAddressUTxOs(DEPLOYED.demo.wallet.address);
    const failure = await throughProxy(provider, async () => {
      if ((await read()).length === 0) throw new Error("No UTxO at the wallet holds its NFT");
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "proxy", status: 429 });
    expect((failure as Error).message).toContain("over its limit for this visitor");

    const overCap = Object.assign(new Error("Spending 600 of lovelace exceeds its cap of 500"), {
      name: "BudgetError",
    });
    await expect(
      throughProxy(provider, async () => {
        await read();
        throw overCap;
      }),
    ).rejects.toBe(overCap);
  });
});
