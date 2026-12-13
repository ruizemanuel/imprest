import { SETTINGS_TOKEN_NAME, settingsDatumToData, walletConfigToData } from "@contracts-library/meshjs";
import {
  core,
  deserializeAddress,
  MeshWallet,
  mint,
  type NativeScript,
  output,
  resolveNativeScriptHash,
  spend,
  TxBuilder,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { createAccountTxs, planAccount } from "./account.js";
import { PROPOSE_TTL_MS } from "./chain.js";
import { freezeConfig } from "./checks.js";
import { policyConfigToData } from "./data.js";
import {
  accountPolicies,
  applyAfterOf,
  assertMarkedValid,
  describeTx,
  EnvelopeMismatchError,
  envelopeFromJson,
  envelopeSummary,
  envelopeToJson,
  formatTxSummary,
  MarkedInvalidError,
  ownSpend,
  resolvedOf,
  signatureProgress,
  type TxEnvelope,
  txExpired,
} from "./describe.js";
import { applyAccountConfig, proposeAccountConfig } from "./governance.js";
import {
  allQuorumScript,
  type Quorum,
  quorumAddress,
  quorumRewardAddress,
  quorumScript,
  signInTurn,
} from "./quorum.js";
import { ADA, ADDRESSES, collateralReturnedTo, markedInvalid } from "./testing/fixture.js";
import { ACTIVE_CONFIG, governedAccount, offlineAccount } from "./testing/offline.js";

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
  const { ledger, ctx, d, account, policy, config } = await governedAccount({ quorum });
  const proposal = await proposeAccountConfig(ctx, d, freezeConfig(), START);
  return { quorumWallets, quorum, ledger, ctx, d, account, policy, config, proposal };
}

describe("a quorum transaction described from its bytes and the account file", () => {
  it("summarizes a freeze proposal with its settings change and window", async () => {
    const { d, quorum, account, proposal } = await freezeProposal();
    const summary = describeTx(proposal.unsignedTx, d);

    expect(summary.action).toBe("propose-account");
    expect(summary.settingsChanges).toEqual([
      { settings: "account", current: ACTIVE_CONFIG, next: freezeConfig(), nextApply: proposal.applyAfter },
    ]);
    expect(applyAfterOf(summary)).toBe(proposal.applyAfter);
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

  it("lists every input it spends, takes as collateral or reads, with the place of each output it is given", async () => {
    const { ledger, d, account, proposal } = await freezeProposal();
    const settingsRef = `${"c1".repeat(32)}#0`;
    const scriptRef = `${"b1".repeat(32)}#0`;

    const unread = describeTx(proposal.unsignedTx, d);
    expect(unread.inputs.find(({ ref }) => ref === settingsRef)).toEqual({ ref: settingsRef, kind: "spend" });
    expect(unread.inputs.find(({ ref }) => ref === scriptRef)).toEqual({
      ref: scriptRef,
      kind: "reference",
      role: "references",
    });
    expect(formatTxSummary(unread)).toContain(`  reference   ${scriptRef}  references, not read`);

    const summary = describeTx(proposal.unsignedTx, d, undefined, ledger.utxos.map(resolvedOf));
    expect(summary.inputs.every(({ address }) => address !== undefined)).toBe(true);
    expect(summary.inputs.find(({ ref }) => ref === settingsRef)).toMatchObject({
      kind: "spend",
      address: account.address,
      role: "settings",
    });
    expect(summary.inputs.find(({ ref }) => ref === scriptRef)).toMatchObject({
      kind: "reference",
      address: d.refAddress,
      role: "references",
    });
    const collateral = summary.inputs.filter(({ kind }) => kind === "collateral");
    expect(collateral.length).toBeGreaterThan(0);
    expect(collateral.map(({ role }) => role)).toEqual(collateral.map(() => "other"));

    const text = formatTxSummary(summary);
    expect(text.indexOf("Inputs:")).toBeLessThan(text.indexOf("Outputs:"));
    expect(text).toMatch(new RegExp(`^ {2}spend {7}${settingsRef}  settings  ${account.address}  \\d+(\\.\\d+)? ADA, `, "m"));
  }, 120_000);

  it("shows both Settings changes of a transaction no builder makes, even one minting other policies' Settings tokens", async () => {
    const { ctx, d, account, policy, config } = await freezeProposal();
    const datum = (current: Parameters<typeof settingsDatumToData>[0]["current"], next: typeof current) => ({
      type: "inline" as const,
      data: settingsDatumToData({ current, next, nextApply: START }),
    });
    const changingBoth = (minted: NativeScript[]) =>
      new TxBuilder({ network: ctx.network, provider: ctx.provider }).build(
        [
          minted.map((script) => mint.native({ script, assets: { [SETTINGS_TOKEN_NAME]: 1n } })),
          output({
            address: account.address,
            value: { lovelace: 5_000_000n },
            datum: datum(walletConfigToData(ACTIVE_CONFIG), walletConfigToData(freezeConfig())),
          }),
          output({
            address: policy.address,
            value: { lovelace: 5_000_000n },
            datum: datum(policyConfigToData(config), policyConfigToData(config)),
          }),
        ],
        { payer: ctx.payer },
      );
    const both = await changingBoth([]);

    const summary = describeTx(both.tx, d);
    expect(summary.action).toBe("other");
    expect(summary.settingsLaunched).toBe(false);
    expect(summary.settingsChanges.map(({ settings }) => settings)).toEqual(["account", "policy"]);
    expect(summary.settingsChanges[0]).toEqual({
      settings: "account",
      current: ACTIVE_CONFIG,
      next: freezeConfig(),
      nextApply: START,
    });
    expect(applyAfterOf(summary)).toBeUndefined();
    const noBuilder = /^A transaction that changes both Settings at once, which no builder of this account makes\.$/m;
    const text = formatTxSummary(summary);
    expect(text).toMatch(noBuilder);
    expect(text).toContain("Proposed: frozen, no key can pay.");
    expect(text).toContain("Proposed policy:");

    const foreign: NativeScript[] = ["c1", "c2"].map((byte) => ({ type: "sig", keyHash: byte.repeat(28) }));
    const crafted = describeTx((await changingBoth(foreign)).tx, d);
    expect(crafted.minted).toHaveLength(2);
    expect(crafted.minted).toEqual(
      expect.arrayContaining(
        foreign.map((script) => ({
          asset: { policyId: resolveNativeScriptHash(script), assetName: SETTINGS_TOKEN_NAME },
          amount: 1n,
        })),
      ),
    );
    expect(crafted.settingsLaunched).toBe(false);
    expect(formatTxSummary(crafted)).toMatch(noBuilder);
  }, 120_000);

  it("says a close sends everything to the quorum only when the quorum's outputs hold what it spends", async () => {
    const { ledger, ctx, d, quorum } = await freezeProposal();
    const refs = ledger.utxos.filter(({ output }) => output.address === d.refAddress);
    const held = refs.reduce(
      (sum, { output }) => sum + BigInt(output.amount.find(({ unit }) => unit === "lovelace")!.quantity),
      0n,
    );
    const custody = allQuorumScript(quorum).cbor;
    const reclaim = (lovelace: bigint) =>
      new TxBuilder({ network: ctx.network, provider: ctx.provider }).build(
        [
          refs.map((utxo) => spend.native({ utxo, script: custody })),
          output({ address: quorumAddress(quorum, d.networkId), value: { lovelace } }),
        ],
        { payer: ctx.payer },
      );
    const all = await reclaim(held);
    const short = await reclaim(held - 1_000_000n);
    const resolved = ledger.utxos.map(resolvedOf);

    const toQuorum = describeTx(all.tx, d, undefined, resolved);
    const elsewhere = describeTx(short.tx, d, undefined, resolved);
    const unread = describeTx(all.tx, d);
    expect([toQuorum, elsewhere, unread].map(({ action }) => action)).toEqual(["close", "close", "close"]);
    expect([toQuorum, elsewhere, unread].map(({ closeCheck }) => closeCheck)).toEqual([
      "to-quorum",
      "elsewhere",
      "unread",
    ]);
    expect(formatTxSummary(toQuorum)).toMatch(/^Close the account: everything it holds goes to the quorum\.$/m);
    expect(formatTxSummary(elsewhere)).toMatch(
      /^Close the account, and not everything it holds goes to the quorum: read the outputs\.$/m,
    );
    expect(formatTxSummary(unread)).toMatch(/^Close the account\. Its inputs were not read/m);

    const atQuorum = quorumAddress(quorum, d.networkId);
    const quorumHeld = {
      input: { txHash: "9a".repeat(32), outputIndex: 0 },
      output: { address: atQuorum, amount: [{ unit: "lovelace", quantity: "20000000" }] },
    };
    ledger.utxos.push(quorumHeld);
    const drains = await new TxBuilder({ network: ctx.network, provider: ctx.provider }).build(
      [
        refs.map((utxo) => spend.native({ utxo, script: custody })),
        spend.native({ utxo: quorumHeld, script: quorumScript(quorum).cbor }),
        output({ address: atQuorum, value: { lovelace: held } }),
      ],
      { payer: ctx.payer },
    );
    const drained = describeTx(drains.tx, d, undefined, ledger.utxos.map(resolvedOf));
    expect([drained.action, drained.closeCheck]).toEqual(["close", "elsewhere"]);
  }, 120_000);

  it("calls the launch of both Settings what creating or migrating an account makes", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    const txs = await createAccountTxs(ctx, d, input);
    const summaries = txs.map((tx) => describeTx(tx, d));
    const launch = summaries.find(({ settingsChanges }) => settingsChanges.length === 2)!;
    expect(launch.settingsLaunched).toBe(true);
    const member = d.quorum.members[0]!;
    expect(summaries.filter(({ minted }) => minted.length > 0).length).toBeGreaterThan(1);
    for (const tx of txs) {
      expect(ownSpend(tx, member, { read: [], policies: accountPolicies(d) }).minted).toEqual([]);
    }
    expect(launch.minted.map(({ asset, amount }) => [asset.policyId, amount])).toEqual(
      expect.arrayContaining([
        [d.accountSettings.scriptHash, 1n],
        [d.policySettings.scriptHash, 1n],
      ]),
    );
    const text = formatTxSummary(launch);
    expect(text).toMatch(/^Launch both Settings of the account, as its creation or a migration does\.$/m);
    expect(text).toContain(`  mints 1 ${d.accountSettings.scriptHash}${SETTINGS_TOKEN_NAME}`);
  }, 120_000);

  it("names what a certificate delegates to, a pool's and a DRep's certificates, and what a transaction mints or burns", async () => {
    const { d, proposal } = await freezeProposal();
    const stake = { type: 0, hash: "5a".repeat(28) };
    const pool = "pool1pu5jlj4q9w9jlxeu370a3c9myx47md5j5m2str0naunn2q3lkdy";
    const token = `${"7e".repeat(28)}cafe`;
    const tx = core.deserializeTx(proposal.unsignedTx).toCore();
    const edited = core.Transaction.fromCore({
      ...tx,
      body: {
        ...tx.body,
        certificates: [
          { __typename: "StakeRegistrationDelegateCertificate", stakeCredential: stake, poolId: pool, deposit: 2_000_000n },
          { __typename: "VoteDelegationCertificate", stakeCredential: stake, dRep: { __typename: "AlwaysAbstain" } },
          { __typename: "StakeDelegationCertificate", stakeCredential: stake, poolId: pool },
          { __typename: "RegisterDelegateRepresentativeCertificate", dRepCredential: stake, deposit: 500_000_000n, anchor: null },
          { __typename: "PoolRetirementCertificate", poolId: pool, epoch: 100 },
        ] as never,
        mint: new Map([
          [token, 5n],
          [`${"7f".repeat(28)}`, -2n],
        ]) as never,
      },
    }).toCbor();

    const summary = describeTx(edited, d);
    const credential = `the staking credential ${stake.hash}`;
    expect(summary.certificates).toEqual([
      `register ${credential} and delegate its stake to the pool ${pool}`,
      `delegate, for ${credential}, its vote to always abstain`,
      `delegate, for ${credential}, its stake to the pool ${pool}`,
      `register the DRep ${stake.hash}`,
      `retire the pool ${pool} at epoch 100`,
    ]);
    const text = formatTxSummary(summary);
    expect(text).toContain(`Minted and burned:\n  mints 5 ${token}\n  burns 2 ${"7f".repeat(28)}`);
  }, 120_000);

  it("asks before a member signs a mint or burn under a policy that is not the account's own", async () => {
    const { d, proposal } = await freezeProposal();
    const member = d.quorum.members[0]!;
    const minting = (mint: [string, bigint][]) => {
      const tx = core.deserializeTx(proposal.unsignedTx).toCore();
      return core.Transaction.fromCore({ ...tx, body: { ...tx.body, mint: new Map(mint) as never } }).toCbor();
    };
    const foreign = `${"7e".repeat(28)}cafe`;
    const own = d.wallet.scriptHash + d.wallet.tokenName;
    const policies = accountPolicies(d);
    expect(policies).toEqual([d.wallet.scriptHash, d.accountSettings.scriptHash, d.policySettings.scriptHash]);

    const both = minting([
      [foreign, 5n],
      [`${"7f".repeat(28)}`, -2n],
      [own, -1n],
    ]);
    expect(ownSpend(both, member, { read: [], policies }).minted).toEqual([
      { asset: { policyId: "7e".repeat(28), assetName: "cafe" }, amount: 5n },
      { asset: { policyId: "7f".repeat(28), assetName: "" }, amount: -2n },
    ]);
    expect(ownSpend(minting([[own, -1n]]), member, { read: [], policies }).minted).toEqual([]);
    expect(ownSpend(minting([[own, -1n]]), member, { read: [] }).minted).toEqual([
      { asset: { policyId: d.wallet.scriptHash, assetName: d.wallet.tokenName }, amount: -1n },
    ]);
    expect(ownSpend(proposal.unsignedTx, member, { read: [], policies }).minted).toEqual([]);
  }, 120_000);

  it("lists each vote a transaction casts, and counts one as the signer's when its key may be theirs", async () => {
    const { ledger, ctx, d, proposal } = await freezeProposal();
    const key = deserializeAddress(await (ctx.payer as MeshWallet).getChangeAddress()).pubKeyHash;
    const action = { id: "ac".repeat(32), actionIndex: 1 };
    const voter = (__typename: string, type: number, hash: string) => ({
      voter: { __typename, credential: { type, hash } },
      votes: [{ actionId: action, votingProcedure: { vote: 1, anchor: null } }],
    });
    const casting = (...voting: ReturnType<typeof voter>[]) => {
      const tx = core.deserializeTx(proposal.unsignedTx).toCore();
      return core.Transaction.fromCore({ ...tx, body: { ...tx.body, votingProcedures: voting as never } }).toCbor();
    };
    const byScript = voter("dRepScriptHash", core.CredentialType.ScriptHash, "5c".repeat(28));
    const tx = casting(byScript, {
      ...voter("stakePoolKeyHash", core.CredentialType.KeyHash, "90".repeat(28)),
      votes: [{ actionId: action, votingProcedure: { vote: 2, anchor: null } }],
    });

    expect(describeTx(tx, d).votes).toEqual([
      `the DRep script ${"5c".repeat(28)} votes yes on the governance action ${action.id}#1`,
      `the pool ${"90".repeat(28)} votes abstain on the governance action ${action.id}#1`,
    ]);
    expect(formatTxSummary(describeTx(tx, d))).toContain(
      `Votes:\n  the DRep script ${"5c".repeat(28)} votes yes on the governance action ${action.id}#1\n`,
    );

    const read = ledger.utxos.map(resolvedOf);
    const byOther = casting(byScript, voter("dRepKeyHash", core.CredentialType.KeyHash, "d1".repeat(28)));
    expect(ownSpend(byOther, key, { read }).votes).toEqual([]);
    expect(ownSpend(byOther, key, { read, voteKeysUnknown: true })).toMatchObject({
      votes: [`the DRep ${"d1".repeat(28)} votes yes on the governance action ${action.id}#1`],
      keysUnconfirmed: true,
    });
    expect(
      ownSpend(casting(voter("dRepKeyHash", core.CredentialType.KeyHash, key)), key, { read }),
    ).toMatchObject({ votes: [`the DRep ${key} votes yes on the governance action ${action.id}#1`], keysUnconfirmed: false });
  }, 120_000);

  it("shows where the collateral goes if a script fails, and calls a transaction marked invalid no builder's", async () => {
    const { ledger, ctx, d, proposal } = await freezeProposal();
    const payer = await (ctx.payer as MeshWallet).getChangeAddress();
    const summary = describeTx(proposal.unsignedTx, d, undefined, ledger.utxos.map(resolvedOf));
    expect(summary.isValid).toBe(true);
    expect(summary.collateralReturn).toMatchObject({ address: payer, role: "other" });
    expect(summary.totalCollateral).toBeGreaterThan(0n);
    const text = formatTxSummary(summary);
    expect(text).toMatch(new RegExp(`^Collateral return, if a script fails:\\n {2}other {7}${payer}  `, "m"));
    expect(text).toMatch(/^Total collateral, taken if a script fails: \d+(\.\d+)? ADA\.$/m);

    const invalid = markedInvalid(proposal.unsignedTx);
    const marked = describeTx(invalid, d);
    expect([marked.isValid, marked.action]).toEqual([false, "other"]);
    expect(formatTxSummary(marked)).toMatch(
      /^A transaction marked invalid, which would only take its collateral: no builder of this account makes one\.$/m,
    );
    expect(() => assertMarkedValid(invalid)).toThrow(MarkedInvalidError);
    expect(() => assertMarkedValid(proposal.unsignedTx)).not.toThrow();
  }, 120_000);

  it("counts the signer's collateral as at risk less what comes back to them, and reports inputs not read", async () => {
    const { ledger, ctx, proposal } = await freezeProposal();
    const key = deserializeAddress(await (ctx.payer as MeshWallet).getChangeAddress()).pubKeyHash;
    const read = ledger.utxos.map(resolvedOf);
    const body = core.deserializeTx(proposal.unsignedTx).body();

    const spend = ownSpend(proposal.unsignedTx, key, { read });
    expect(spend.unread).toEqual([]);
    expect(spend.refs.length).toBeGreaterThan(0);
    expect(spend.collateral.length).toBeGreaterThan(0);
    expect(spend.leaves.map(({ asset }) => asset)).toEqual([ADA]);
    expect(spend.leaves[0]!.amount).toBeGreaterThanOrEqual(body.fee());
    expect(spend.atRisk).toEqual([{ asset: ADA, amount: body.totalCollateral()! }]);

    const diverted = collateralReturnedTo(proposal.unsignedTx, ADDRESSES.vendor);
    const pledged = read.filter(({ ref }) => spend.collateral.includes(ref));
    const whole = pledged.reduce((sum, { value }) => sum + value[0]!.amount, 0n);
    expect(ownSpend(diverted, key, { read }).atRisk).toEqual([{ asset: ADA, amount: whole }]);

    const blind = ownSpend(proposal.unsignedTx, key, { read: [] });
    expect([blind.refs, blind.collateral]).toEqual([[], []]);
    const named = [...body.inputs().values(), ...(body.collateral()?.values() ?? [])].map(
      (input) => `${input.transactionId()}#${Number(input.index())}`,
    );
    expect(blind.unread).toEqual([...new Set(named)]);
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

  it("takes a proposal's apply time from its datum, and refuses an envelope whose label says another", async () => {
    const { d, proposal } = await freezeProposal();
    const envelope: TxEnvelope = {
      version: 1,
      network: "preprod",
      account: d.wallet.address,
      action: "propose-account",
      tx: proposal.unsignedTx,
      applyAfter: proposal.applyAfter,
    };
    expect(applyAfterOf(envelopeSummary(envelope, d))).toBe(proposal.applyAfter);
    const { applyAfter: _, ...unlabeled } = envelope;
    expect(applyAfterOf(envelopeSummary(unlabeled, d))).toBe(proposal.applyAfter);

    const later = { ...envelope, applyAfter: proposal.applyAfter + 3_600_000 };
    expect(() => envelopeSummary(later, d)).toThrow(EnvelopeMismatchError);
    expect(() => envelopeSummary(later, d)).toThrow(
      `The envelope says the change applies from ${new Date(later.applyAfter).toISOString()}, and the ` +
        `transaction says from ${new Date(proposal.applyAfter).toISOString()}: do not sign it.`,
    );

    const pending = { name: "accountSettings" as const, next: walletConfigToData(freezeConfig()), nextApply: START };
    const governed = await governedAccount({ pending });
    const apply = await applyAccountConfig(governed.ctx, governed.d, START);
    const applying: TxEnvelope = { ...envelope, account: governed.d.wallet.address, action: "apply-account", tx: apply };
    expect(() => envelopeSummary(applying, governed.d)).toThrow(
      `The envelope says the change applies from ${new Date(envelope.applyAfter!).toISOString()}, and the ` +
        "transaction proposes no change: do not sign it.",
    );
    const { applyAfter: __, ...plainApply } = applying;
    expect(applyAfterOf(envelopeSummary(plainApply, governed.d))).toBeUndefined();
  }, 120_000);
});
