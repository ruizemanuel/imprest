import { core, mConStr0, mConStr1, serializeData, timeAt, type UTxO } from "@meshsdk/core";
import {
  EnvelopeMismatchError,
  envelopeToJson,
  MAX_FUNDERS,
  type PolicyConfig,
  type TxEnvelope,
} from "imprest-off-chain";
import { describe, expect, it } from "vitest";

import { DEPLOYED } from "./deployments";
import {
  applyView,
  cancellableVestings,
  draftOf,
  type EnvelopeView,
  envelopeFileName,
  ownSpendConfirm,
  ownSpendNote,
  passState,
  readEnvelope,
  readsEvery,
  reviewDraft,
  timeField,
} from "./quorum-view";

const d = DEPLOYED.demo;
const [FIRST, SECOND, THIRD] = d.quorum.members as [string, string, string];
const HOT = d.hotKey;
const PAYEE = d.budgetParams.feeAddress;
const EMPLOYEE = "e1".repeat(28);
const TEST_USD = "4cc66b8013dcbe41d30feb1326b9e2a39b746488a8b4cb10a97edf7f54657374555344";

const config = (o: Partial<PolicyConfig> = {}): PolicyConfig => ({
  budgets: [
    { asset: { policyId: "", assetName: "" }, amount: 500_000_000n },
    { asset: { policyId: TEST_USD.slice(0, 56), assetName: TEST_USD.slice(56) }, amount: 2_500n },
  ],
  payees: [PAYEE],
  payroll: {
    employees: [{ kind: "key", hash: EMPLOYEE }],
    minDuration: 60_000,
    maxDuration: 86_400_000,
    startMargin: 600_000,
    recoveryGrace: 90_500,
  },
  maxTxFee: 2_000_000n,
  funders: [FIRST],
  ...o,
});

describe("the policy form, checked as it is edited", () => {
  it("starts from the current policy and reads it back unchanged", () => {
    const draft = draftOf(config());
    expect(draft.budgets.map(({ unit, amount }) => [unit, amount])).toEqual([
      ["ADA", "500"],
      [TEST_USD, "2500"],
    ]);
    expect(draft.maxTxFee).toBe("2");
    expect([draft.minDuration, draft.maxDuration, draft.recoveryGrace]).toEqual([
      { text: "1", unit: "minutes" },
      { text: "1", unit: "days" },
      { text: "90500", unit: "milliseconds" },
    ]);
    expect(reviewDraft(draft, { hotKeys: [HOT] })).toEqual({ config: config(), problems: [], warnings: [] });
    expect(timeField(0)).toEqual({ text: "0", unit: "milliseconds" });
  });

  it("names what the validator would refuse, and what is only a warning", () => {
    const draft = draftOf(config({ payees: [PAYEE, PAYEE], funders: [FIRST, HOT] }));
    draft.budgets[0]!.amount = "1.5";
    const review = reviewDraft(draft, { hotKeys: [HOT], feeAddress: PAYEE });
    expect(review.problems).toEqual([
      "The ADA cap, 1.5 ADA, is below the most a payment's network fee may be, 2 ADA, so no payment could pay its fee.",
      `The payees list ${PAYEE} more than once.`,
    ]);
    expect(review.warnings).toEqual([
      "The hot key is in funders, so a leaked hot key could also deposit and keep the wallet UTxO busy.",
      "The fee address is in payees, so a payment to it counts as a fee settlement.",
    ]);
  });

  it("refuses a policy with more entries than were measured within the network's limits", () => {
    const funders = Array.from({ length: MAX_FUNDERS + 1 }, (_, k) => k.toString(16).padStart(56, "0"));
    expect(reviewDraft(draftOf(config({ funders })), { hotKeys: [HOT] }).problems).toEqual([
      `The policy lists ${MAX_FUNDERS + 1} funders, and at most ${MAX_FUNDERS} fit within the network's limits: ` +
        "creating or changing the policy checks every entry against the others, and every Pay reads the whole policy.",
    ]);
  });

  it("lists every field it cannot read at once, before it checks the policy", () => {
    const draft = draftOf(config());
    draft.budgets.push({ id: 99, unit: "TestUSD", amount: "3" });
    draft.payees[0]!.value = "addr_test1nope";
    draft.funders[0]!.value = "f1";
    draft.maxTxFee = "2.0000001";
    draft.startMargin = { text: "-5", unit: "minutes" };
    expect(reviewDraft(draft, { hotKeys: [] }).problems).toEqual([
      'Budget 3: "TestUSD" is neither ADA nor a token unit, a policy ID and asset name in hex.',
      "Payee 1 is not a preprod address.",
      "Funder 1 is not a hash: give its 56 hex characters.",
      "Network fee cap: 2.0000001 is not an amount of ADA: write it with at most six decimals.",
      'The start margin: "-5" is not a whole number of minutes.',
    ]);
  });
});

const vestingCbor = (beneficiary: string, lockerHash: string, recoveryTime: number) =>
  serializeData(
    mConStr0([
      mConStr0([beneficiary]),
      mConStr1([lockerHash]),
      [mConStr0(["", "", 10_000_000])],
      recoveryTime - 120_000,
      recoveryTime - 60_000,
      recoveryTime,
    ]),
  );

const vesting = (k: number, plutusData?: string): UTxO => ({
  input: { txHash: "7a".repeat(32), outputIndex: k },
  output: {
    address: "addr_test1wp",
    amount: [{ unit: "lovelace", quantity: "10000000" }],
    ...(plutusData === undefined ? {} : { plutusData }),
  },
});

describe("the vestings the quorum can take back", () => {
  it("lists only this quorum's vestings of a listed employee whose recovery time has passed", () => {
    const NOW = Date.UTC(2026, 11, 12, 16);
    const quorum = d.budgetParams.quorum.hash;
    const utxos = [
      vesting(0, vestingCbor(EMPLOYEE, quorum, NOW - 1_000)),
      vesting(1, vestingCbor(EMPLOYEE, quorum, NOW + 1_000)),
      vesting(2, vestingCbor(EMPLOYEE, "0f".repeat(28), NOW - 1_000)),
      vesting(3, vestingCbor("e2".repeat(28), quorum, NOW - 1_000)),
      vesting(4, vestingCbor(EMPLOYEE, quorum, NOW - 9_000)),
      vesting(5),
      vesting(6, "d87980"),
    ];
    const listed = cancellableVestings(utxos, d, [{ kind: "key", hash: EMPLOYEE }], NOW);
    expect(listed.map(({ ref }) => ref)).toEqual([`${"7a".repeat(32)}#4`, `${"7a".repeat(32)}#0`]);
    expect(listed[0]).toMatchObject({ beneficiary: EMPLOYEE, recoveryTime: NOW - 9_000 });
    expect(listed[0]!.amounts.map(({ quantity, asset }) => `${quantity} ${asset}`)).toEqual(["10 ADA"]);
  });

  it("enables an apply once its time has come, and counts down until then", () => {
    const AT = Date.UTC(2026, 11, 12, 16);
    expect(applyView(AT, AT - 90_000)).toEqual({ ready: false, wait: "01 min 30 s" });
    expect(applyView(AT, AT)).toEqual({ ready: true });
  });
});

const NO_INPUTS_UNTIL_SLOT_100M = "84a4008001800200031a05f5e100a0f5f6";

const envelope = (o: Partial<TxEnvelope> = {}): TxEnvelope => ({
  version: 1,
  network: "preprod",
  account: d.wallet.address,
  action: "other",
  tx: NO_INPUTS_UNTIL_SLOT_100M,
  ...o,
});

describe("an envelope passed between members", () => {
  it("reads a pasted envelope back with its summary, signatures and window", async () => {
    const view = await readEnvelope(envelopeToJson(envelope()), d);
    expect(view.headline).toBe("A transaction the account file does not describe.");
    expect(view.details).toContain("Network fee: 0 ADA.");
    expect(view.details.indexOf("Inputs:")).toBeLessThan(view.details.indexOf("Outputs:"));
    expect(view.signed).toEqual([]);
    expect(view.missing).toEqual([FIRST, SECOND, THIRD]);
    expect([view.threshold, view.enough]).toEqual([2, false]);
    expect(view.validUntil).toBe(timeAt("preprod", 100_000_000));
    expect(envelopeFileName(view)).toBe(`other-${view.txHash.slice(0, 8)}.json`);
  });

  const none = {
    refs: [],
    leaves: [],
    collateral: [],
    atRisk: [],
    unread: [],
    withdrawals: [],
    certificates: [],
    votes: [],
    minted: [],
    keysUnconfirmed: false,
  };

  it("says what leaves the connected wallet, what its collateral risks and what the page could not read", () => {
    const ref = `${"ab".repeat(32)}#0`;
    const ada = (amount: bigint) => ({ asset: { policyId: "", assetName: "" }, amount });
    const tUsd = { policyId: TEST_USD.slice(0, 56), assetName: TEST_USD.slice(56) };
    const note = ownSpendNote({
      ...none,
      refs: [ref, `${"ab".repeat(32)}#1`],
      leaves: [ada(1_250_000n), { asset: tUsd, amount: 40n }],
      collateral: [`${"ab".repeat(32)}#2`],
      atRisk: [ada(5_000_000n)],
    });
    expect(note).toBe(
      "Signing this transaction may pay from the connected wallet: it spends 2 of this wallet's outputs, " +
        "and 1.25 ADA, 40 TestUSD leave it; it puts up one of this wallet's outputs as collateral, and if " +
        "a script fails 5 ADA of it goes to whoever the collateral return names. That is on top of its " +
        "signature for the quorum. Sign it only if you built it or agree to that payment.",
    );
    expect(ownSpendNote({ ...none, refs: [ref] })).toContain(
      "it spends one of this wallet's outputs, and nothing leaves it beyond what comes back.",
    );
    expect(ownSpendNote({ ...none, collateral: [ref] })).toContain(
      "it puts up one of this wallet's outputs as collateral, and if a script fails the collateral return " +
        "gives all of it back.",
    );
    expect(ownSpendNote({ ...none, unread: [ref, `${"cd".repeat(32)}#0`] })).toContain(
      "it spends 2 outputs the page could not read, which may be this wallet's change from a transaction " +
        "that has not landed yet.",
    );
    expect(ownSpendConfirm(none)).toBe("Sign and pay from this wallet");
  });

  it("warns before a member's wallet signs for its own reward account or stake key", () => {
    const reward = "stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn";
    const stake = { ...none, withdrawals: [{ rewardAddress: reward, amount: 7_000_000n }] };
    expect(ownSpendNote(stake)).toBe(
      "Signing this transaction may pay from the connected wallet or act for its stake key: it withdraws " +
        "7 ADA from this wallet's reward account. That is on top of its signature for the quorum. Sign it " +
        "only if you built it or agree to it.",
    );
    const certificate = `unregister the staking credential ${"e8".repeat(28)}`;
    expect(ownSpendNote({ ...none, certificates: [certificate] })).toContain(
      `it acts for this wallet's stake key: ${certificate}.`,
    );
    expect(ownSpendConfirm(stake)).toBe("Sign, and let it act for this wallet's stake key");
  });

  it("says only that a key may be the wallet's when the wallet could not list it, as for every key that votes", () => {
    const reward = "stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn";
    const unlisted = { ...none, withdrawals: [{ rewardAddress: reward, amount: 7_000_000n }], keysUnconfirmed: true };
    expect(ownSpendNote(unlisted)).toContain("it withdraws 7 ADA from a reward account this wallet may hold a key for.");
    const certificate = `unregister the staking credential ${"e8".repeat(28)}`;
    expect(ownSpendNote({ ...unlisted, withdrawals: [], certificates: [certificate] })).toContain(
      `it acts for a stake key this wallet may hold: ${certificate}.`,
    );
    const vote = `the DRep ${"d1".repeat(28)} votes yes on the governance action ${"ac".repeat(32)}#0`;
    const votes = { ...none, votes: [vote], keysUnconfirmed: true };
    expect(ownSpendNote(votes)).toBe(
      `Signing this transaction may pay from the connected wallet or act for its keys: it votes with a key this ` +
        `wallet may hold: ${vote}. That is on top of its signature for the quorum. Sign it only if you built it ` +
        "or agree to it.",
    );
    expect(ownSpendConfirm(votes)).toBe("Sign, and let it act for this wallet's keys");
  });

  it("warns before a member's wallet signs a mint or burn under a policy that is not the account's own", () => {
    const minting = {
      ...none,
      minted: [
        { asset: { policyId: "7e".repeat(28), assetName: "cafe" }, amount: 5n },
        { asset: { policyId: "7f".repeat(28), assetName: "" }, amount: -2n },
      ],
    };
    expect(ownSpendNote(minting)).toBe(
      "Signing this transaction may pay from the connected wallet or act for its keys: it mints 5 " +
        `${"7e".repeat(28)}cafe and burns 2 ${"7f".repeat(28)}, under a policy that is not the account's own, ` +
        "which a key this wallet may hold could authorize. That is on top of its signature for the quorum. " +
        "Sign it only if you built it or agree to it.",
    );
    expect(ownSpendConfirm(minting)).toBe("Sign, and let it act for this wallet's keys");
    expect(ownSpendConfirm({ ...minting, refs: [`${"ab".repeat(32)}#0`] })).toBe(
      "Sign, pay from this wallet, and let it act for its keys",
    );
  });

  it("names both the payment and the stake key on the button when a transaction does both", () => {
    const both = {
      ...none,
      refs: [`${"ab".repeat(32)}#0`],
      withdrawals: [{ rewardAddress: "stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn", amount: 1n }],
    };
    expect(ownSpendConfirm(both)).toBe("Sign, pay from this wallet, and let it act for its stake key");
    expect(ownSpendConfirm({ ...both, unread: [`${"cd".repeat(32)}#0`], withdrawals: [], votes: ["a vote"] })).toBe(
      "Sign, pay from this wallet, and let it act for its keys",
    );
  });

  it("refuses an envelope for another network or another account, or with an apply time its transaction lacks", async () => {
    await expect(readEnvelope(envelopeToJson(envelope({ network: "preview" })), d)).rejects.toThrow(
      "This file is a transaction for preview, and this page works on preprod.",
    );
    await expect(
      readEnvelope(envelopeToJson(envelope({ account: DEPLOYED.open.wallet.address })), d),
    ).rejects.toBeInstanceOf(EnvelopeMismatchError);
    await expect(readEnvelope("{}", d)).rejects.toThrow();
    await expect(
      readEnvelope(envelopeToJson(envelope({ applyAfter: Date.UTC(2026, 11, 14) })), d),
    ).rejects.toThrow("The envelope says the change applies from 2026-12-14T00:00:00.000Z, and the transaction proposes no change");
    expect((await readEnvelope(envelopeToJson(envelope()), d)).applyAfter).toBeUndefined();
  });

  const PAYER = "a1".repeat(28);
  const payerAddress = core.buildBaseAddress(0, PAYER as never, PAYER as never).toAddress().toBech32();
  const funding = "f1".repeat(32);
  const spendsFunding = () => {
    const plain = core.Transaction.fromCbor(core.TxCBOR(NO_INPUTS_UNTIL_SLOT_100M)).toCore();
    return core.Transaction.fromCore({
      ...plain,
      body: { ...plain.body, inputs: [{ txId: funding as never, index: 0 }] },
    }).toCbor();
  };
  const read = [{ ref: `${funding}#0`, address: payerAddress, value: [] }];

  it("keeps a read of a transaction's inputs only once it holds every one of them", () => {
    expect(readsEvery(NO_INPUTS_UNTIL_SLOT_100M, [])).toBe(true);
    expect(readsEvery(spendsFunding(), [])).toBe(false);
    expect(readsEvery(spendsFunding(), read)).toBe(true);
  });

  it("holds back a submit that the payer still has to sign, though the quorum has, and cannot tell before it reads the inputs", async () => {
    const tx = spendsFunding();

    const view = await readEnvelope(envelopeToJson(envelope({ tx })), d, read);
    expect(view.short).toBe(`It still needs a signature from ${PAYER}.`);
    const unread = await readEnvelope(envelopeToJson(envelope({ tx })), d);
    expect(unread.short).toBeUndefined();
    const quorum = { signed: [FIRST, SECOND], missing: [THIRD], enough: true };
    const now = view.validUntil! - 60_000;
    expect(passState({ ...view, ...quorum }, THIRD, now)).toMatchObject({
      canSubmit: false,
      submitNote: `It still needs a signature from ${PAYER}.`,
    });
    expect(passState({ ...unread, ...quorum }, THIRD, now)).toMatchObject({ canSubmit: true });
  });

  it("lets a member sign once, submits at the threshold, and calls an expired proposal one to build again", () => {
    const UNTIL = Date.UTC(2026, 11, 12, 16);
    const view = (signed: string[]): EnvelopeView =>
      ({
        signed,
        missing: d.quorum.members.filter((member) => !signed.includes(member)),
        threshold: 2,
        enough: signed.length >= 2,
        validUntil: UNTIL,
      }) as EnvelopeView;
    const before = UNTIL - 125_000;
    expect(passState(view([]), FIRST, before)).toEqual({ expired: false, left: "02 min 05 s", canSign: true, canSubmit: false });
    expect(passState(view([FIRST]), FIRST, before)).toMatchObject({
      canSign: false,
      signNote: "This wallet's key has signed it already.",
    });
    expect(passState(view([FIRST]), HOT, before)).toMatchObject({
      canSign: false,
      signNote: `This wallet's key ${HOT} is not one of the quorum's members, so its signature would not count.`,
    });
    expect(passState(view([FIRST]), undefined, before).signNote).toBe("Connect a member's wallet to sign it.");
    expect(passState(view([FIRST, THIRD]), SECOND, before)).toMatchObject({ canSign: true, canSubmit: true });
    expect(passState(view([FIRST, THIRD]), SECOND, UNTIL)).toEqual({
      expired: true,
      canSign: false,
      signNote: "Its window has closed, so no signature can make it land.",
      canSubmit: false,
    });
  });
});
