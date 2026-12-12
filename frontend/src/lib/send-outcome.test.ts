import { TxPlanError } from "@meshsdk/core";
import { StaleAccountError, TxExpiredError } from "imprest-off-chain";
import { describe, expect, it, vi } from "vitest";

import { browserProvider, sending, UnknownOutcomeError, walletChain } from "./chain";
import { ACCOUNT_CHANGED, isAccountChange, MAYBE_LANDED, sendFailure, txLanded } from "./send-outcome";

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

  it("never offers to send again a transaction whose outcome is unknown, or whose inputs are spent", () => {
    const unknown = sendFailure(new UnknownOutcomeError("The transaction was sent, but it has not shown up"));
    expect(unknown.kind).toBe("unknown");
    expect(unknown.message).toContain("has not shown up");

    const resent = sendFailure(new StaleAccountError([{ txHash: TX, outputIndex: 0 }]));
    expect(resent).toEqual({ kind: "maybe-landed", message: MAYBE_LANDED });
    expect(resent.message).toContain("may have landed");
    expect(resent.message).toContain("Status tab before you build it again");

    expect(sendFailure(new TxExpiredError(Date.UTC(2026, 11, 12, 16))).kind).toBe("expired");
    expect(sendFailure(new Error("The proxy refused it")).kind).toBe("retry");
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
