import { ForgeryRefusedError, StaleAccountError, tryFailure, TwinRefusedError } from "imprest-off-chain";
import { describe, expect, it } from "vitest";

import {
  AccountReadError,
  browserProvider,
  loadAccount,
  sending,
  throughProxy,
  UnknownOutcomeError,
} from "./chain";
import { DEPLOYED } from "./deployments";

type Reply = { status: number; data: unknown; headers?: Record<string, string> };
type AdapterConfig = { url?: string; method?: string };

const BLOCK = { status: 200, data: { time: 1_765_553_400, height: 4_100_000, slot: 110_000_000 } };

function fakeProxy(answer: (url: string, method: string) => Reply) {
  const provider = browserProvider("http://localhost:3000");
  const http = (provider as unknown as { _axiosInstance: { defaults: { adapter: unknown } } })
    ._axiosInstance;
  http.defaults.adapter = async (config: AdapterConfig) => {
    const { status, data, headers = {} } = answer(config.url ?? "", (config.method ?? "get").toUpperCase());
    const response = { status, data, statusText: "", headers, config };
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

  it("calls the site firewall's refusal a request limit, and a submission it stops one not taken", async () => {
    const firewall: Reply = {
      status: 429,
      data: "<!DOCTYPE html><html><body>Too Many Requests</body></html>",
      headers: { "content-type": "text/html", "x-vercel-mitigated": "deny" },
    };
    const limit =
      "Too many requests from your connection reached the chain proxy: wait a minute and try again (HTTP 429)";
    const provider = fakeProxy((url) => (url === "blocks/latest" ? BLOCK : firewall));
    await expect(loadAccount(provider, DEPLOYED.demo)).rejects.toMatchObject({
      kind: "proxy",
      status: 429,
      message: limit,
    });

    const stopped = fakeProxy(() => firewall);
    const failure = await throughProxy(stopped, () => stopped.submitTx(SIGNED_TX)).catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(UnknownOutcomeError);
    expect(failure).toMatchObject({ kind: "proxy", status: 429, message: limit });
  });

  it("calls a 429 the firewall's only when the firewall marked it, and keeps the proxy's own words", async () => {
    const answering = (reply: Reply) => fakeProxy((url) => (url === "blocks/latest" ? BLOCK : reply));
    const bare: Reply = { status: 429, data: "Too Many Requests", headers: { "content-type": "text/plain" } };
    await expect(loadAccount(answering(bare), DEPLOYED.demo)).rejects.toMatchObject({
      kind: "proxy",
      status: 429,
      message: "The chain provider is over its limit: wait a minute and try again (HTTP 429)",
    });
    const marked: Reply = { ...bare, headers: { ...bare.headers, "x-vercel-mitigated": "challenge" } };
    await expect(loadAccount(answering(marked), DEPLOYED.demo)).rejects.toMatchObject({
      message: "Too many requests from your connection reached the chain proxy: wait a minute and try again (HTTP 429)",
    });
    const limit = "The chain proxy is over its limit for this visitor (120 reads and 10 submissions a minute)";
    await expect(loadAccount(answering(refusal(429, limit)), DEPLOYED.demo)).rejects.toMatchObject({
      message: `${limit} (HTTP 429)`,
    });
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

  it("names a refused read behind a stale-account error, and keeps a genuine one", async () => {
    const provider = fakeProxy(() => refusal(429, "The chain proxy is over its limit for this visitor"));
    const input = { txHash: TX_HASH, outputIndex: 0 };
    const failure = await throughProxy(provider, async () => {
      await provider.fetchAddressUTxOs(DEPLOYED.demo.wallet.address);
      throw new StaleAccountError([input]);
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "proxy", status: 429 });
    expect((failure as Error).message).not.toContain("Spent or not yet visible");

    const answering = fakeProxy(() => ({ status: 200, data: [] }));
    await expect(
      throughProxy(answering, async () => {
        await answering.fetchAddressUTxOs(DEPLOYED.demo.wallet.address);
        throw new StaleAccountError([input]);
      }),
    ).rejects.toBeInstanceOf(StaleAccountError);
  });
});

const TX_HASH = "3191fca2".repeat(8);
const SIGNED_TX = "84a0a0f5f6";

describe("throughProxy around a send", () => {
  it("says the outcome is unknown, and points to the account's status, once a submission went out", async () => {
    const noAnswer = fakeProxy((url) =>
      url === "tx/submit"
        ? refusal(
            502,
            "The chain provider did not answer; the outcome is unknown, so check the chain before sending it again",
          )
        : refusal(429, "The chain proxy is over its limit for this visitor: try again in a minute"),
    );
    const lost = await throughProxy(noAnswer, async () => {
      await noAnswer.submitTx(SIGNED_TX).catch(() => undefined);
      await noAnswer.fetchAddressUTxOs(DEPLOYED.demo.wallet.address);
      throw new Error(`The submit of ${TX_HASH} got no answer`);
    }).catch((error: unknown) => error);
    expect(lost).toBeInstanceOf(UnknownOutcomeError);
    expect((lost as Error).message).toContain("the outcome is unknown");
    expect((lost as Error).message).toContain("Status tab");
    expect((lost as Error).message).not.toMatch(/try again/);

    const sent = fakeProxy((url, method) =>
      method === "POST" ? { status: 200, data: TX_HASH } : refusal(403, "The chain provider refused the proxy's key"),
    );
    const unseen = await throughProxy(sent, async () => {
      await sent.submitTx(SIGNED_TX);
      await sent.fetchUTxOs(TX_HASH);
      throw new Error(`The provider has not shown ${TX_HASH}`);
    }).catch((error: unknown) => error);
    expect(unseen).toBeInstanceOf(UnknownOutcomeError);
    expect((unseen as Error).message).toContain("HTTP 403");
  });

  it("keeps the attack module's word that a try showed nothing, after the node refused its twin or its forgery", async () => {
    const provider = fakeProxy(() =>
      refusal(400, "ConwayUtxowFailure (UtxoFailure (BadInputsUTxO (fromList [])))"),
    );
    const twin = await sending({ provider }, async () => {
      throw tryFailure(await provider.evaluateTx(SIGNED_TX).catch((error: unknown) => error), "twin");
    }).catch((error: unknown) => error);
    expect(twin).toBeInstanceOf(TwinRefusedError);
    expect((twin as Error).message).toContain("so trying the attack would prove nothing");

    const forgery = await sending({ provider }, async () => {
      throw tryFailure(await provider.submitTx(SIGNED_TX).catch((error: unknown) => error), "forgery");
    }).catch((error: unknown) => error);
    expect(forgery).toBeInstanceOf(ForgeryRefusedError);
    expect((forgery as Error).message).toContain("before any script rejected it");
  });

  it("names a refused read behind an honest twin that did not build, since the twin was built from its empty answer", async () => {
    const provider = fakeProxy(() => refusal(429, "The chain proxy is over its limit for this visitor"));
    const unbuilt = await sending({ provider }, async () => {
      await provider.fetchAddressUTxOs(DEPLOYED.demo.wallet.address);
      throw new Error("The honest twin of this attack does not build, so trying the attack would prove nothing: no UTxO");
    }).catch((error: unknown) => error);
    expect(unbuilt).toMatchObject({ kind: "proxy", status: 429 });
    expect((unbuilt as Error).message).toContain("over its limit for this visitor");
  });

  it("names a refused submission as one, since nothing was sent", async () => {
    const provider = fakeProxy(() =>
      refusal(429, "The chain proxy is over its limit for this visitor (120 reads and 10 submissions a minute)"),
    );
    const failure = await throughProxy(provider, () => provider.submitTx(SIGNED_TX)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ kind: "proxy", status: 429 });
    expect((failure as Error).message).toContain("10 submissions a minute");
    expect((failure as Error).message).not.toContain("outcome is unknown");
  });
});
