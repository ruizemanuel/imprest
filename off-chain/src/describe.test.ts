import { core, deserializeAddress, MeshWallet } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { freezeConfig, proposeAccountConfig } from "./account.js";
import { PROPOSE_TTL_MS } from "./chain.js";
import {
  describeTx,
  envelopeFromJson,
  envelopeToJson,
  formatTxSummary,
  signatureProgress,
  type TxEnvelope,
  txExpired,
} from "./describe.js";
import { type Quorum, quorumRewardAddress, signInTurn } from "./quorum.js";
import { ACTIVE_CONFIG, governedAccount } from "./testing/offline.js";

const START = 1_800_000_000_000;

async function members(n: number): Promise<{ wallet: MeshWallet; key: string }[]> {
  const made = [];
  for (let k = 0; k < n; k++) {
    const wallet = new MeshWallet({
      networkId: 0,
      key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
    });
    await wallet.init();
    made.push({ wallet, key: deserializeAddress(await wallet.getChangeAddress()).pubKeyHash });
  }
  return made;
}

async function freezeProposal() {
  const quorumWallets = await members(3);
  const quorum: Quorum = { members: quorumWallets.map(({ key }) => key), threshold: 2 };
  const { ctx, d, account } = await governedAccount({ quorum });
  const proposal = await proposeAccountConfig(ctx, d, freezeConfig(), START);
  return { quorumWallets, quorum, ctx, d, account, proposal };
}

describe("a quorum transaction described from its bytes and the account file", () => {
  it("summarizes a freeze proposal with its settings change and window", async () => {
    const { d, quorum, account, proposal } = await freezeProposal();
    const summary = describeTx(proposal.unsignedTx, d);

    expect(summary.action).toBe("propose-account");
    expect(summary.settingsChange).toEqual({
      settings: "account",
      current: ACTIVE_CONFIG,
      next: freezeConfig(),
    });
    expect([summary.validFrom, summary.validUntil]).toEqual([START, START + PROPOSE_TTL_MS]);
    expect(summary.validUntil).toBe(proposal.applyAfter);
    const settings = summary.outputs.filter(({ role }) => role === "settings");
    expect(settings.map(({ address }) => address)).toEqual([account.address]);
    expect(summary.outputs.filter(({ role }) => role !== "settings").map(({ role }) => role)).toEqual(
      ["other"],
    );
    expect(summary.withdrawals).toEqual([
      { rewardAddress: quorumRewardAddress(quorum, 0), amount: 0n },
    ]);
    expect(summary.certificates).toEqual([]);
    expect(summary.requiredSigners).toEqual([]);
    expect(summary.fee).toBe(BigInt(core.deserializeTx(proposal.unsignedTx).body().fee()));

    const text = formatTxSummary(summary);
    expect(text).toMatch(/^Propose freezing the hot key\.$/m);
    expect(text).toContain(`Hot key now: ${ACTIVE_CONFIG.members[0]}, 1 of 1 signs a payment.`);
    expect(text).toContain("Proposed: frozen, no key can pay.");
    expect(text).toContain(
      `Valid from ${new Date(START).toISOString()} until ${new Date(START + PROPOSE_TTL_MS).toISOString()}.`,
    );
    expect(text).toContain(`settings    ${account.address}`);
  }, 120_000);

  it("counts the quorum signatures on a partly signed transaction", async () => {
    const { quorumWallets, quorum, ctx, proposal } = await freezeProposal();
    const [first, second, third] = quorumWallets;
    const byPayer = await signInTurn(proposal.unsignedTx, [ctx.payer as MeshWallet]);
    expect(await signatureProgress(byPayer, quorum)).toEqual({
      signed: [],
      missing: quorum.members,
      threshold: 2,
      enough: false,
    });

    const byOne = await signInTurn(byPayer, [third!.wallet]);
    expect(await signatureProgress(byOne, quorum)).toEqual({
      signed: [third!.key],
      missing: [first!.key, second!.key],
      threshold: 2,
      enough: false,
    });

    const byTwo = await signInTurn(byOne, [first!.wallet]);
    expect(await signatureProgress(byTwo, quorum)).toEqual({
      signed: [first!.key, third!.key],
      missing: [second!.key],
      threshold: 2,
      enough: true,
    });
  }, 120_000);

  it("says a proposal is expired once its window has passed", async () => {
    const { proposal } = await freezeProposal();
    const until = START + PROPOSE_TTL_MS;
    expect(txExpired(proposal.unsignedTx, START)).toBe(false);
    expect(txExpired(proposal.unsignedTx, until - 1)).toBe(false);
    expect(txExpired(proposal.unsignedTx, until)).toBe(true);
    expect(txExpired(proposal.unsignedTx, until + 60_000)).toBe(true);
  }, 120_000);

  it("reads back only an envelope it wrote", async () => {
    const { d, proposal } = await freezeProposal();
    const envelope: TxEnvelope = {
      version: 1,
      network: "preprod",
      account: d.wallet.address,
      action: "propose-account",
      tx: proposal.unsignedTx,
      applyAfter: proposal.applyAfter,
    };
    const text = envelopeToJson(envelope);
    expect(envelopeFromJson(text)).toEqual(envelope);
    const { applyAfter: _, ...withoutApply } = envelope;
    expect(envelopeFromJson(envelopeToJson(withoutApply))).toEqual(withoutApply);

    const edited = (change: Record<string, unknown>) =>
      JSON.stringify({ ...JSON.parse(text), ...change });
    const { account: __, ...noAccount } = JSON.parse(text);
    const refused: [string, RegExp][] = [
      ["not json", /not valid JSON/],
      ["[]", /must be a JSON object/],
      [edited({ signedBy: "me" }), /signedBy is not a field of a transaction envelope/],
      [JSON.stringify(noAccount), /account is missing/],
      [edited({ version: 2 }), /version must be 1/],
      [edited({ network: "testnet" }), /network must be one of preprod, preview, mainnet/],
      [edited({ account: "addr_test1nope" }), /account must be a bech32 address/],
      [edited({ action: "drain" }), /action must be one of/],
      [edited({ tx: "zz" }), /tx must be a transaction in CBOR hex/],
      [edited({ tx: "84a0" }), /tx must be a transaction in CBOR hex/],
      [edited({ applyAfter: "1800000600000" }), /applyAfter must be a whole number/],
    ];
    for (const [given, reason] of refused) {
      expect(() => envelopeFromJson(given), given.slice(0, 40)).toThrow(reason);
    }
  }, 120_000);
});
