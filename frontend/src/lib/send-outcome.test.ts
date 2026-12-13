import { TxPlanError } from "@meshsdk/core";
import { StaleAccountError, TxExpiredError } from "imprest-off-chain";
import { describe, expect, it, vi } from "vitest";

import { browserProvider, sending, UnknownOutcomeError, walletChain } from "./chain";
import {
  ACCOUNT_CHANGED,
  afterSend,
  GONE_MARGIN_MS,
  isAccountChange,
  latestOnly,
  MAYBE_LANDED,
  sendFailure,
  STALE,
  stepAfterFailure,
  txLanded,
  txOutcome,
  windowClosed,
} from "./send-outcome";

const TX = "ab".repeat(32);

describe("what a failed send means for the form that sent it", () => {
  it("asks to connect again when the wallet switched accounts while signing", () => {
    const switched = new TxPlanError("SIGNER_FAILED", "the signer failed: account changed", {
      details: { reason: "accountChanged", walletCode: -4 },
    });
    expect(isAccountChange(switched)).toBe(true);
    expect(isAccountChange({ code: -4, info: "account changed" })).toBe(true);
    expect(sendFailure(switched)).toEqual({ kind: "account-changed", message: ACCOUNT_CHANGED });

    const failed = new TxPlanError("SIGNER_FAILED", "the signer failed: boom", { details: { reason: "error" } });
    expect(isAccountChange(failed)).toBe(false);
    expect(sendFailure(failed).kind).toBe("retry");
  });

  it("never offers to send again or rebuild a transaction whose outcome is unknown, or a passed one whose inputs are spent", () => {
    const unknown = sendFailure(new UnknownOutcomeError("The transaction was sent, but it has not shown up"));
    expect(unknown.kind).toBe("unknown");
    expect(unknown.message).toContain("has not shown up");
    expect(afterSend(unknown)).toBe("unsure");

    const spent = new StaleAccountError([{ txHash: TX, outputIndex: 0 }]);
    const resent = sendFailure(spent, { passed: true });
    expect(resent).toEqual({ kind: "maybe-landed", message: MAYBE_LANDED });
    expect(resent.message).toContain("may have landed");
    expect(resent.message).toContain("Status tab before you build it again");
    expect(afterSend(resent)).toBe("unsure");

    expect(sendFailure(new TxExpiredError(Date.UTC(2026, 11, 12, 16))).kind).toBe("expired");
    expect(sendFailure(new Error("The proxy refused it")).kind).toBe("retry");
    expect(afterSend(sendFailure(new Error("The proxy refused it")))).toBe("retry");
  });

  it("sends a form back to review when the transaction it built went stale before it was sent", () => {
    const stale = sendFailure(new StaleAccountError([{ txHash: TX, outputIndex: 0 }]));
    expect(stale).toEqual({ kind: "stale", message: STALE });
    expect(stale.message).toMatch(/^Nothing was sent: .* Review it again\.$/);
    expect(afterSend(stale)).toBe("review");
    expect(afterSend(sendFailure({ code: -4 }))).toBe("disconnect");
  });

  it("moves a form to the step its failure calls for, and keeps the hash and window of a transaction that may land", () => {
    const UNTIL = Date.UTC(2026, 11, 13, 12);
    const sent = { unsignedTx: "84a0a0f5f6", chain: "the chain", validUntil: UNTIL };
    const ready = (problem: string) => ({ kind: "ready" as const, problem });
    const stepOf = (error: unknown, o: Partial<typeof sent> = {}) =>
      stepAfterFailure(sendFailure(error), { ...sent, ...o }, ready);

    expect(stepOf({ code: -4 })).toEqual({ kind: "editing" });
    expect(stepOf(new StaleAccountError([{ txHash: TX, outputIndex: 0 }]))).toEqual({
      kind: "editing",
      problem: STALE,
    });
    expect(stepOf(new Error("The proxy refused it"))).toEqual(ready("The proxy refused it"));
    const unknown = new UnknownOutcomeError("The transaction was sent, but it has not shown up");
    expect(stepOf(unknown)).toEqual({
      kind: "unsure",
      txHash: "d36a2619a672494604e11bb447cbcf5231e9f2ba25c2169177edc941bd50ad6c",
      message: sendFailure(unknown).message,
      chain: "the chain",
      validUntil: UNTIL,
    });
    expect(stepOf(unknown, { validUntil: undefined })).not.toHaveProperty("validUntil");
  });

  it("holds back the send of a payment or deposit from the moment its window closes", () => {
    const UNTIL = Date.UTC(2026, 11, 13, 12);
    expect(windowClosed(UNTIL, UNTIL - 1)).toBe(false);
    expect(windowClosed(UNTIL, UNTIL)).toBe(true);
    expect(windowClosed(UNTIL, undefined)).toBe(false);
    expect(windowClosed(undefined, UNTIL)).toBe(false);
  });

  it("drops a review that a newer one, or a wallet change, has overtaken", () => {
    const reviews = latestOnly();
    const first = reviews.begin();
    expect(first()).toBe(true);
    const second = reviews.begin();
    expect([first(), second()]).toEqual([false, true]);
    reviews.cancel();
    expect(second()).toBe(false);
  });

  it("calls a transaction gone only once the chain has passed its window by the margin and it never showed up", async () => {
    const UNTIL = Date.UTC(2026, 11, 13, 12);
    const chainAt = (now: number, landed: boolean) => ({
      get: async (url: string) => {
        expect(url).toBe("blocks/latest");
        return { time: now / 1000 };
      },
      fetchUTxOs: async () => (landed ? [{}] : Promise.reject(JSON.stringify({ status: 404 }))),
    });
    expect(GONE_MARGIN_MS).toBe(120_000);
    await expect(txOutcome(chainAt(UNTIL + GONE_MARGIN_MS, false), TX, UNTIL)).resolves.toBe("gone");
    await expect(txOutcome(chainAt(UNTIL + GONE_MARGIN_MS - 1_000, false), TX, UNTIL)).resolves.toBe("pending");
    await expect(txOutcome(chainAt(UNTIL + GONE_MARGIN_MS, true), TX, UNTIL)).resolves.toBe("landed");
    await expect(txOutcome(chainAt(UNTIL + 10 * GONE_MARGIN_MS, false), TX)).resolves.toBe("pending");
  });

  it("looks a transaction up by its hash, and calls one the chain does not know not landed", async () => {
    const outputs: Record<string, unknown[]> = { [TX]: [{ input: { txHash: TX, outputIndex: 0 } }] };
    const provider = {
      fetchUTxOs: async (txHash: string) => {
        if (outputs[txHash] === undefined) throw JSON.stringify({ status: 404, data: { status_code: 404 } });
        return outputs[txHash]!;
      },
    };
    await expect(txLanded(provider, TX)).resolves.toBe(true);
    await expect(txLanded(provider, "cd".repeat(32))).resolves.toBe(false);
    const down = { fetchUTxOs: async () => Promise.reject(new Error("The chain proxy did not answer")) };
    await expect(txLanded(down, TX)).rejects.toThrow("did not answer");
  });
});

describe("the chain of a connected wallet", () => {
  it("keeps one provider for the wallet, and forgets the volatile reads after every send", async () => {
    const provider = browserProvider("http://localhost:3000");
    const chain = walletChain({} as never, provider);
    expect(chain.provider).toBe(provider);
    expect(chain.ctx).toMatchObject({ provider, network: "preprod" });

    const forget = vi.fn();
    await expect(sending(chain, async () => TX, forget)).resolves.toBe(TX);
    expect(forget).toHaveBeenCalledTimes(1);
    expect(forget).toHaveBeenLastCalledWith(provider);
    await expect(sending(chain, async () => Promise.reject(new Error("refused")), forget)).rejects.toThrow("refused");
    expect(forget).toHaveBeenCalledTimes(2);
  });
});
