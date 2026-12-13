import { describe, expect, it } from "vitest";

import { isRegistered } from "./chain.js";
import type { ChainProvider } from "./node.js";

const STAKE = "stake_test17z7k7fkweutqgu23t56hy0tvfrh0z7n5w25gcydcxnapt8szckhg4";

const providerAnswering = (answer: () => unknown) =>
  ({
    get: async (url: string) => {
      if (url !== `accounts/${STAKE}`) throw new Error(`unexpected GET ${url}`);
      return answer();
    },
  }) as unknown as ChainProvider;

const registered = (answer: () => unknown) =>
  isRegistered({ provider: providerAnswering(answer) }, STAKE);

describe("isRegistered", () => {
  it("reads a credential registered without a pool as registered, as Dolos sends it", async () => {
    expect(await registered(() => ({ active: false, registered: true, active_epoch: 331 }))).toBe(
      true,
    );
  });

  it("reads a credential that was never registered as not registered", async () => {
    expect(
      await registered(() => ({ active: false, registered: false, active_epoch: null })),
    ).toBe(false);
  });

  it("reads a deregistered credential as not registered although it once was active", async () => {
    expect(await registered(() => ({ active: true, registered: false, active_epoch: 300 }))).toBe(
      false,
    );
  });

  it("falls back to active when the provider sends no registered field", async () => {
    expect(await registered(() => ({ active: true }))).toBe(true);
    expect(await registered(() => ({ active: false }))).toBe(false);
  });

  it("reads a 404 as not registered", async () => {
    const notFound = () => {
      throw JSON.stringify({ status_code: 404, status: 404 });
    };
    expect(await registered(notFound)).toBe(false);
  });

  it("rethrows any other error", async () => {
    const down = () => {
      throw JSON.stringify({ status: 500 });
    };
    await expect(registered(down)).rejects.toBe(JSON.stringify({ status: 500 }));
  });
});
