import {
  type Credential,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import {
  CachedFetcher,
  core,
  mint,
  type MeshWallet,
  type NativeScript,
  output,
  resolveNativeScriptHash,
  TxBuilder,
  type TxInput,
  type TxWallet,
  type UTxO,
  type YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  type AccountDeployment,
  createAccountTxs,
  fetchAccountState,
  PAYROLL_START_DELAY_MS,
  planAccount,
  settingsUtxo,
  totalValue,
} from "./account.js";
import type { TxContext } from "./chain.js";
import { freezeConfig } from "./checks.js";
import {
  DepositRefusedError,
  HotKeyError,
  NotAMemberError,
  NoUtxosError,
  type PayOrder,
  prepareDeposit,
  preparePay,
  sendFromWallet,
  signAsMember,
  WrongNetworkError,
} from "./cip30.js";
import {
  type AssetAmount,
  type AssetClass,
  settingsDatumFromCbor,
  vestingDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";
import {
  envelopeFromJson,
  envelopeSummary,
  envelopeToJson,
  signatureProgress,
  type TxEnvelope,
  TxExpiredError,
  txExpired,
  txValidUntil,
} from "./describe.js";
import { applyAccountConfig, proposeAccountConfig } from "./governance.js";
import { waitUntil } from "./node.js";
import { signInTurn } from "./quorum.js";
import { resolveInputs, SpendsOwnFundsError, submitSigned } from "./submit.js";
import { cip30Of } from "./testing/cip30.js";
import {
  canRunDevnet,
  devnetNetwork,
  devnetPayTime,
  devnetProvider,
  freshWallet,
  signAndSubmit,
  waitTx,
} from "./testing/devnet.js";
import { ADA } from "./testing/fixture.js";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;

const ada = (lovelace: bigint): AssetAmount[] => [{ asset: ADA, amount: lovelace }];

const outRefs = (utxos: UTxO[]) =>
  utxos.map(({ input }) => `${input.txHash}#${input.outputIndex}`).sort();

const refsOf = (inputs: readonly core.TransactionInput[]): TxInput[] =>
  inputs.map((input) => ({ txHash: input.transactionId(), outputIndex: Number(input.index()) }));

(canRunDevnet ? describe : describe.skip)("a CIP-30 wallet on a Yaci devnet", () => {
  type Funded = { wallet: MeshWallet; address: string; keyHash: string };
  let provider: YaciProvider;
  let ctx: TxContext;
  let treasury: Funded;
  let hot: Funded;
  let funder: Funded;
  let employee: Funded;
  let payee: string;
  let token: AssetClass;
  let d: AccountDeployment;
  let members: Funded[];

  const unitOf = ({ policyId, assetName }: AssetClass) =>
    policyId === "" ? "lovelace" : policyId + assetName;

  const browser = (api: TxWallet): TxContext => ({ provider, network: ctx.network, payer: api });

  async function landed(txHash: string) {
    await waitTx(provider, txHash);
    CachedFetcher.wrap(provider).clearVolatile();
  }

  async function mintTokenTo(address: string): Promise<AssetClass> {
    const minter = await freshWallet(provider, ["60"]);
    const script: NativeScript = { type: "sig", keyHash: minter.keyHash };
    const policyId = resolveNativeScriptHash(script);
    const assetName = "50415952";
    const built = await new TxBuilder({ network: ctx.network, provider }).build(
      [
        mint.native({ script, assets: { [assetName]: 1_000_000n } }),
        output({ address, value: { lovelace: 50n * ONE_ADA, [policyId + assetName]: 1_000_000n } }),
      ],
      { payer: minter.wallet },
    );
    await landed(await signAndSubmit(built));
    return { policyId, assetName };
  }

  beforeAll(async () => {
    provider = devnetProvider();
    treasury = await freshWallet(provider, ["10", "10", "10", "10", "10", "1000"]);
    ctx = { provider, network: await devnetNetwork(provider), payer: treasury.wallet };
    members = [];
    for (let i = 0; i < 3; i++) members.push(await freshWallet(provider, i === 0 ? ["10", "10"] : []));
    hot = await freshWallet(provider, ["10", "10"]);
    funder = await freshWallet(provider, ["30", "30"]);
    employee = await freshWallet(provider, ["10"]);
    payee = (await freshWallet(provider, [])).address;
    const feeAddress = (await freshWallet(provider, [])).address;
    token = await mintTokenTo(treasury.address);

    const funding = await new TxBuilder({ network: ctx.network, provider }).build(
      [output({ address: funder.address, value: { lovelace: 5n * ONE_ADA, [unitOf(token)]: 10_000n } })],
      { payer: treasury.wallet },
    );
    await landed(await signAndSubmit(funding));

    const input = {
      quorum: { members: members.map((m) => m.keyHash), threshold: 2 },
      hotKey: hot.keyHash,
      config: {
        budgets: [...ada(1_000n * ONE_ADA), { asset: token, amount: 1_000_000n }],
        payees: [payee],
        payroll: {
          employees: [{ kind: "key", hash: employee.keyHash } satisfies Credential],
          minDuration: 60_000,
          maxDuration: 3_600_000,
          startMargin: 600_000,
          recoveryGrace: 60_000,
        },
        maxTxFee: 2n * ONE_ADA,
        funders: [funder.keyHash],
      },
      interval: DAY,
      feeBps: 20,
      feeAddress,
      settleThresholds: [...ada(100n * ONE_ADA), { asset: token, amount: 1_000_000n }],
      settleMinLovelace: 2n * ONE_ADA,
      initialFunds: [...ada(200n * ONE_ADA), { asset: token, amount: 5_000n }],
    };
    d = await planAccount(ctx, input);
    for (const tx of await createAccountTxs(ctx, d, input)) {
      const custody = (core.deserializeTx(tx).witnessSet().nativeScripts()?.values().length ?? 0) > 0;
      const signers = custody ? [treasury.wallet, members[0]!.wallet, members[1]!.wallet] : [treasury.wallet];
      await landed(await provider.submitTx(await signInTurn(tx, signers)));
    }
  }, 600_000);

  it("deposits through a CIP-30 wallet the way the frontend does", async () => {
    const api = cip30Of(funder.wallet);
    const gift = [...ada(20n * ONE_ADA), { asset: token, amount: 2_000n }];
    const before = await fetchAccountState(ctx, d);

    const prepared = await prepareDeposit(browser(api), d, api, gift);
    expect(prepared.key).toBe(funder.keyHash);
    const txHash = await sendFromWallet(browser(api), api, prepared.unsignedTx, {
      signer: prepared.key,
      spent: prepared.utxos,
    });
    CachedFetcher.wrap(provider).clearVolatile();

    const after = await fetchAccountState(ctx, d);
    expect(after.walletUtxo.input.txHash).toBe(txHash);
    const held = (utxo: UTxO) => totalValue([utxo]);
    expect(held(after.walletUtxo)).toEqual({
      ...held(before.walletUtxo),
      lovelace: held(before.walletUtxo).lovelace! + 20n * ONE_ADA,
      [unitOf(token)]: held(before.walletUtxo)[unitOf(token)]! + 2_000n,
    });
    expect(after.state).toEqual(before.state);

    const stranger = cip30Of(employee.wallet);
    const refused = prepareDeposit(browser(stranger), d, stranger, gift);
    await expect(refused).rejects.toThrow(DepositRefusedError);
    await expect(refused).rejects.toThrow(`The key ${employee.keyHash} is not one of the policy's funders`);
  }, 300_000);

  it("pays a payee with the hot key in a CIP-30 wallet, collateral from that wallet", async () => {
    const api = cip30Of(hot.wallet);
    const orders: PayOrder[] = [{ kind: "vendor", address: payee, assets: ada(12n * ONE_ADA) }];
    const now = await devnetPayTime(provider, DAY);
    const notHot = cip30Of(funder.wallet);
    const refused = preparePay(browser(notHot), d, notHot, orders, { now });
    await expect(refused).rejects.toThrow(HotKeyError);
    await expect(refused).rejects.toThrow(`This wallet's key ${funder.keyHash} is not the account's hot key`);

    const hotBefore = await provider.fetchAddressUTxOs(hot.address);
    const prepared = await preparePay(browser(api), d, api, orders, { now });
    expect(prepared.key).toBe(hot.keyHash);
    const body = core.deserializeTx(prepared.unsignedTx).body();
    expect(refsOf(body.collateral()?.values() ?? [])).toEqual([prepared.collateral.input]);
    expect(outRefs(hotBefore)).toContain(
      `${prepared.collateral.input.txHash}#${prepared.collateral.input.outputIndex}`,
    );
    expect(refsOf(body.inputs().values())).not.toContainEqual(prepared.collateral.input);
    expect(prepared.plan.paid).toEqual(ada(12n * ONE_ADA));
    expect(refsOf(body.inputs().values())).toEqual([prepared.walletUtxo.input]);

    const payeeBefore = totalValue(await provider.fetchAddressUTxOs(payee));
    await sendFromWallet(browser(api), api, prepared.unsignedTx, {
      signer: prepared.key,
      spent: [prepared.walletUtxo],
    });
    CachedFetcher.wrap(provider).clearVolatile();
    const payeeAfter = totalValue(await provider.fetchAddressUTxOs(payee));
    expect((payeeAfter.lovelace ?? 0n) - (payeeBefore.lovelace ?? 0n)).toBe(12n * ONE_ADA);
    expect(outRefs(await provider.fetchAddressUTxOs(hot.address))).toEqual(outRefs(hotBefore));
  }, 300_000);

  it("pays payroll from a CIP-30 wallet with a ten-minute start margin", async () => {
    const api = cip30Of(hot.wallet);
    const employed: Credential = { kind: "key", hash: employee.keyHash };
    const bundle = [...ada(10n * ONE_ADA), { asset: token, amount: 1_000n }];
    const now = await devnetPayTime(provider, DAY);
    const prepared = await preparePay(
      browser(api),
      d,
      api,
      [{ kind: "payroll", employee: employed, assets: bundle, durationMs: 120_000, recoveryGraceMs: 60_000 }],
      { now },
    );
    const [payment] = prepared.payments;
    if (payment?.kind !== "payroll") throw new Error("expected a payroll payment");
    expect(payment.datum.startTime).toBe(now + PAYROLL_START_DELAY_MS);
    expect(payment.datum.endTime - payment.datum.startTime).toBe(120_000);
    expect(prepared.plan.validUntil - prepared.plan.validFrom).toBeLessThanOrEqual(600_000);

    const txHash = await sendFromWallet(browser(api), api, prepared.unsignedTx, { signer: prepared.key });
    CachedFetcher.wrap(provider).clearVolatile();
    const locked = (await provider.fetchUTxOs(txHash)).filter(
      (utxo) => utxo.output.address === vestingScriptAddress(0),
    );
    expect(locked).toHaveLength(1);
    expect(totalValue(locked)).toEqual({ lovelace: 10n * ONE_ADA, [unitOf(token)]: 1_000n });
    expect(vestingDatumFromCbor(locked[0]!.output.plutusData!)).toEqual(payment.datum);
  }, 300_000);

  it("tells a wallet with no UTxOs to switch to preprod, and refuses a mainnet wallet", async () => {
    const empty = cip30Of((await freshWallet(provider, [])).wallet);
    const orders: PayOrder[] = [{ kind: "vendor", address: payee, assets: ada(ONE_ADA) }];
    await expect(preparePay(browser(empty), d, empty, orders)).rejects.toThrow(NoUtxosError);
    await expect(prepareDeposit(browser(empty), d, empty, ada(ONE_ADA))).rejects.toThrow(
      "The wallet has no UTxOs on this network: switch it to preprod and fund it from the faucet",
    );

    const mainnet = cip30Of(hot.wallet, 1);
    await expect(preparePay(browser(mainnet), d, mainnet, orders)).rejects.toThrow(WrongNetworkError);
    await expect(prepareDeposit(browser(mainnet), d, mainnet, ada(ONE_ADA))).rejects.toThrow(
      "The wallet is set to mainnet, and these accounts are on preprod: switch it to preprod",
    );
  }, 120_000);

  const passOn = (e: TxEnvelope) => envelopeFromJson(envelopeToJson(e));

  async function accountConfig() {
    CachedFetcher.wrap(provider).clearVolatile();
    const { plutusData } = (await settingsUtxo(ctx, d, d.accountSettings.scriptHash)).output;
    return settingsDatumFromCbor(plutusData!);
  }

  async function signedInTurn(e: TxEnvelope, by: Funded[], builder?: Funded): Promise<TxEnvelope> {
    let passed = passOn(e);
    for (const member of by) {
      const { tx, key } = await signAsMember(cip30Of(member.wallet), passed.tx, d.quorum, {
        spendOwn: member === builder,
        resolved: await resolveInputs(ctx, passed.tx),
      });
      expect(key).toBe(member.keyHash);
      passed = passOn({ ...passed, tx });
    }
    return passed;
  }

  it("freezes the account through sign-and-pass with two CIP-30 members", async () => {
    const [first, second, third] = members;
    const proposer = browser(cip30Of(first!.wallet));
    const proposal = await proposeAccountConfig(proposer, d, freezeConfig(), undefined, 60_000);
    const envelope: TxEnvelope = {
      version: 1,
      network: "preprod",
      account: d.wallet.address,
      action: "propose-account",
      tx: proposal.unsignedTx,
      applyAfter: proposal.applyAfter,
    };
    expect(envelopeSummary(passOn(envelope), d, ctx.network).action).toBe("propose-account");
    expect(await signatureProgress(envelope.tx, d.quorum)).toMatchObject({ signed: [], enough: false });

    const resolved = await resolveInputs(ctx, envelope.tx);
    const asked = await signAsMember(cip30Of(first!.wallet), envelope.tx, d.quorum, { resolved }).catch(
      (e: unknown) => e,
    );
    expect(asked).toBeInstanceOf(SpendsOwnFundsError);
    const own = asked as SpendsOwnFundsError;
    expect([own.key, own.unread]).toEqual([first!.keyHash, []]);
    expect(own.leaves.map(({ asset }) => asset)).toEqual([ADA]);
    const body = core.deserializeTx(envelope.tx).body();
    expect(own.leaves[0]!.amount).toBeGreaterThanOrEqual(body.fee());
    expect(own.collateral.length).toBeGreaterThan(0);
    expect(own.atRisk).toEqual([{ asset: ADA, amount: body.totalCollateral()! }]);
    const blind = await signAsMember(cip30Of(second!.wallet), envelope.tx, d.quorum).catch((e: unknown) => e);
    expect(blind).toBeInstanceOf(SpendsOwnFundsError);
    expect([(blind as SpendsOwnFundsError).refs, (blind as SpendsOwnFundsError).unread.length > 0]).toEqual([
      [],
      true,
    ]);
    await expect(
      signAsMember(cip30Of(second!.wallet), envelope.tx, d.quorum, { resolved }),
    ).resolves.toMatchObject({ key: second!.keyHash });

    const byFirst = await signedInTurn(envelope, [first!], first);
    await expect(submitSigned(ctx, byFirst.tx, { network: ctx.network })).rejects.toThrow(
      "Nothing was sent. The quorum's script still needs more signatures",
    );
    await expect(signAsMember(cip30Of(first!.wallet), byFirst.tx, d.quorum)).rejects.toThrow(
      `The key ${first!.keyHash} has already signed this transaction.`,
    );
    await expect(signAsMember(cip30Of(hot.wallet), byFirst.tx, d.quorum)).rejects.toBeInstanceOf(
      NotAMemberError,
    );
    const bySecond = await signedInTurn(byFirst, [second!]);
    expect(await signatureProgress(bySecond.tx, d.quorum)).toEqual({
      signed: [first!.keyHash, second!.keyHash],
      missing: [third!.keyHash],
      threshold: 2,
      enough: true,
    });
    await landed(await submitSigned(ctx, bySecond.tx, { network: ctx.network }));
    expect((await accountConfig()).nextApply).toBe(proposal.applyAfter);

    await waitUntil(provider, proposal.applyAfter);
    const apply = await applyAccountConfig(proposer, d);
    const applying = await signedInTurn(
      { ...envelope, action: "apply-account", tx: apply, applyAfter: undefined },
      [second!, first!],
      first,
    );
    await landed(await submitSigned(ctx, applying.tx, { network: ctx.network }));
    const after = await accountConfig();
    expect(walletConfigFromJson(after.current)).toEqual(freezeConfig());
    expect(after.next).toBeNull();
  }, 600_000);

  it("refuses to submit a proposal whose window has passed", async () => {
    const [first, second] = members;
    const proposer = browser(cip30Of(first!.wallet));
    const before = await accountConfig();
    const proposal = await proposeAccountConfig(
      proposer,
      d,
      { members: [employee.keyHash], threshold: 1 },
      undefined,
      2_000,
    );
    const signed = await signedInTurn(
      {
        version: 1,
        network: "preprod",
        account: d.wallet.address,
        action: "propose-account",
        tx: proposal.unsignedTx,
        applyAfter: proposal.applyAfter,
      },
      [first!, second!],
      first,
    );
    const until = txValidUntil(signed.tx, ctx.network)!;
    await waitUntil(provider, until);
    expect(txExpired(signed.tx, until, ctx.network)).toBe(true);
    const refused = await submitSigned(ctx, signed.tx, { network: ctx.network }).catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(TxExpiredError);
    expect((refused as Error).message).toContain("build it again");
    expect(await accountConfig()).toEqual(before);
  }, 300_000);
});
