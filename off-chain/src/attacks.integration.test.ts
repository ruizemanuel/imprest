import {
  SETTINGS_TOKEN_NAME,
  type VestingDatum,
  vestingDatumToData,
  vestingScriptAddress,
  walletDatumToData,
  walletDepositRedeemer,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  CachedFetcher,
  collateral,
  collateralReturn,
  core,
  guard,
  mConStr0,
  mConStr1,
  type MeshWallet,
  mint,
  type NativeScript,
  output,
  type PartEntry,
  referenceInput,
  resolveNativeScriptHash,
  spend,
  TxBuilder,
  type UTxO,
  validity,
  withdrawal,
  type YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  type AccountDeployment,
  applyAccountConfig,
  buildPay,
  createAccountTxs,
  type CreateAccountInput,
  fetchAccountState,
  payrollPayment,
  planAccount,
  proposeAccountConfig,
} from "./account.js";
import { FEE_SCALE, feeForCap, periodEnd } from "./accounting.js";
import type { TxContext } from "./chain.js";
import {
  type AssetAmount,
  type AssetClass,
  canonicalAmounts,
  type PolicyConfig,
  type PolicyState,
  policyStateToData,
} from "./data.js";
import { waitUntil } from "./node.js";
import { type Quorum, signInTurn } from "./quorum.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash } from "./scripts.js";
import { fetchReferenceUtxos } from "./store.js";
import {
  canRunDevnet,
  devnetNetwork,
  devnetPayTime,
  devnetProvider,
  evaluateAtNode,
  freshWallet,
  signAndSubmit,
  waitTx,
} from "./testing/devnet.js";
import { ADA } from "./testing/fixture.js";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;
const FEE_BPS = 20;
const FEE = 1_500_000n;
const RANGE_MS = 600_000;
const BUDGET_PAY = mConStr0([]);
const BUDGET_SWEEP = mConStr1([]);
const FUND = mConStr0([]);
const YEAR_2100 = Date.UTC(2100, 0, 1);

type Holder = {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
  utxos: UTxO[];
};

type Signer = Holder & { collateral: UTxO };

type Payment = { address: string; value: Record<string, bigint>; datum?: VestingDatum };

type Pay = {
  signer: Signer;
  payments: Payment[];
  settlement?: Record<string, bigint>;
  ownInput?: UTxO;
};

type Window = { from: number; until: number; period: number };
type ExUnits = { mem: number; steps: number };
type Units = { spend: ExUnits; withdrawal: ExUnits };
type Kind = keyof Units;

const NODE_PURPOSES: Record<Kind, string> = { spend: "spend", withdrawal: "withdraw" };

const ada = (lovelace: bigint): AssetAmount[] => [{ asset: ADA, amount: lovelace }];

const unitOf = ({ policyId, assetName }: AssetClass) =>
  policyId === "" ? "lovelace" : policyId + assetName;

const assetOf = (unit: string): AssetClass =>
  unit === "lovelace" ? ADA : { policyId: unit.slice(0, 56), assetName: unit.slice(56) };

const heldBy = (utxo: UTxO): Record<string, bigint> =>
  Object.fromEntries(utxo.output.amount.map(({ unit, quantity }) => [unit, BigInt(quantity)]));

const amountsOf = (value: Record<string, bigint>): AssetAmount[] =>
  Object.entries(value).map(([unit, amount]) => ({ asset: assetOf(unit), amount }));

const refOf = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

const adaIn = (amounts: readonly AssetAmount[]) =>
  amounts.find(({ asset }) => asset.policyId === "")?.amount ?? 0n;

function reasonOf(error: unknown): string {
  const reasons: string[] = [];
  for (let e: unknown = error; e !== undefined && e !== null; ) {
    reasons.push(typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e));
    e = e instanceof Error ? e.cause : undefined;
  }
  return reasons.join("\n");
}

type FailedScript = { hash: string; purpose: string };

function phase2Failure(rejection: string): FailedScript {
  const text = rejection.replace(/\\+"/g, '"');
  expect(text).toContain("ValidationTagMismatch (IsValid True) (FailedUnexpectedly (PlutusFailure");
  expect(text).not.toContain("overspending the budget");
  const hash = /The script hash is:ScriptHash "([0-9a-f]{56})"/.exec(text)?.[1];
  const purpose = /ScriptInfo: (\w+) \(/.exec(text)?.[1];
  if (hash === undefined || purpose === undefined) {
    throw new Error(`The node's rejection names no failed script: ${text.slice(0, 500)}`);
  }
  return { hash, purpose };
}

function largestWithinCap(room: bigint): bigint {
  let paid = (room * FEE_SCALE) / (FEE_SCALE + BigInt(FEE_BPS));
  while (paid + feeForCap(paid, FEE_BPS) > room) paid -= 1n;
  while (paid + 1n + feeForCap(paid + 1n, FEE_BPS) <= room) paid += 1n;
  return paid;
}

(canRunDevnet ? describe : describe.skip)(
  "attacks from a published hot key on a Yaci devnet",
  () => {
    let provider: YaciProvider;
    let ctx: TxContext;
    let clock: TxBuilder;
    let payer: MeshWallet;
    let members: MeshWallet[];
    let quorum: Quorum;
    let d: AccountDeployment;
    let token: AssetClass;
    let vendors: string[];
    let employee: Holder;
    let funder: Holder;
    let stranger: Holder;
    let hot: Signer & { spare: UTxO };
    let retired: Signer;
    let refs: Record<"wallet" | "budget" | "deposit" | "accountSettings" | "policySettings", UTxO>;
    let walletUtxo: UTxO;
    let state: PolicyState;
    let budgetHash: string;
    let depositHash: string;
    let feeAddress: string;

    const config = (): PolicyConfig => ({
      budgets: [...ada(100n * ONE_ADA), { asset: token, amount: 10_000n }],
      payees: vendors,
      payroll: {
        employees: [{ kind: "key", hash: employee.keyHash }],
        minDuration: 60_000,
        maxDuration: 3_600_000,
        startMargin: RANGE_MS,
        recoveryGrace: 60_000,
      },
      maxTxFee: 2n * ONE_ADA,
      funders: [funder.keyHash],
    });

    async function submit(signedTx: string): Promise<string> {
      const txHash = await provider.submitTx(signedTx);
      await waitTx(provider, txHash);
      CachedFetcher.wrap(provider).clearVolatile();
      return txHash;
    }

    function signersOf(txHex: string): MeshWallet[] {
      const scripts = core.deserializeTx(txHex).witnessSet().nativeScripts();
      return (scripts?.values().length ?? 0) > 0 ? [payer, members[0]!, members[1]!] : [payer];
    }

    async function holder(topups: string[]): Promise<Holder> {
      const made = await freshWallet(provider, topups);
      return { ...made, utxos: await provider.fetchAddressUTxOs(made.address) };
    }

    async function mintToken(address: string): Promise<AssetClass> {
      const minter = await freshWallet(provider, ["60"]);
      const script: NativeScript = { type: "sig", keyHash: minter.keyHash };
      const policyId = resolveNativeScriptHash(script);
      const assetName = "50415952";
      const built = await new TxBuilder({ network: ctx.network, provider }).build(
        [
          mint.native({ script, assets: { [assetName]: 1_000_000n } }),
          output({
            address,
            value: { lovelace: 50n * ONE_ADA, [policyId + assetName]: 1_000_000n },
          }),
        ],
        { payer: minter.wallet },
      );
      await waitTx(provider, await signAndSubmit(built));
      CachedFetcher.wrap(provider).clearVolatile();
      return { policyId, assetName };
    }

    async function settingsAt(policyId: string): Promise<UTxO> {
      const address = core.scriptHashToBech32(policyId, undefined, 0);
      const [utxo] = await provider.fetchAddressUTxOs(address, policyId + SETTINGS_TOKEN_NAME);
      return utxo!;
    }

    async function windowNow(): Promise<Window> {
      const from = clock.timeAt(clock.slotAt(await devnetPayTime(provider, DAY)));
      const period = periodEnd(from, DAY);
      const until = clock.timeAt(clock.slotAt(Math.min(from + RANGE_MS, period - 1)));
      return { from, until, period };
    }

    function nextState(w: Window, s: Pick<Pay, "payments" | "settlement">): PolicyState {
      const paid = canonicalAmounts(s.payments.flatMap(({ value }) => amountsOf(value)));
      const accrued = canonicalAmounts([
        ...state.owed,
        ...paid.map(({ asset, amount }) => ({ asset, amount: amount * BigInt(FEE_BPS) })),
      ]);
      const extra =
        s.settlement === undefined
          ? 0n
          : (s.settlement.lovelace ?? 0n) - adaIn(accrued) / FEE_SCALE;
      const charged = canonicalAmounts([
        ...paid.map(({ asset, amount }) => ({
          asset,
          amount: amount + feeForCap(amount, FEE_BPS),
        })),
        { asset: ADA, amount: FEE + extra },
      ]);
      const base = w.period === state.period ? state.spent : [];
      return {
        period: w.period,
        spent: canonicalAmounts([...base, ...charged]),
        owed:
          s.settlement === undefined
            ? accrued
            : canonicalAmounts(
                accrued.map(({ asset, amount }) => ({ asset, amount: amount % FEE_SCALE })),
              ),
      };
    }

    const walletDatum = (next: PolicyState) =>
      walletDatumToData({
        spenders: [{ scriptHash: budgetHash, data: policyStateToData(next) }],
        depositors: [{ scriptHash: depositHash, data: 0 }],
      });

    function continuation(s: Pay): Record<string, bigint> {
      const left = { ...heldBy(walletUtxo) };
      const move = (value: Record<string, bigint>, sign: bigint) => {
        for (const [unit, quantity] of Object.entries(value)) {
          left[unit] = (left[unit] ?? 0n) + sign * quantity;
        }
      };
      if (s.ownInput !== undefined) move(heldBy(s.ownInput), 1n);
      for (const { value } of s.payments) move(value, -1n);
      if (s.settlement !== undefined) move(s.settlement, -1n);
      move({ lovelace: FEE }, -1n);
      return Object.fromEntries(Object.entries(left).filter(([, quantity]) => quantity !== 0n));
    }

    const paymentOutput = ({ address, value, datum }: Payment) =>
      datum === undefined
        ? output({ address, value })
        : output({
            address,
            value,
            datum: { type: "inline", data: vestingDatumToData(datum) },
          });

    function payParts(s: Pay, w: Window, units?: Units): PartEntry[] {
      return [
        withdrawal.plutus({
          script: { reference: refs.budget },
          redeemer: { data: BUDGET_PAY, exUnits: units?.withdrawal },
          amount: 0n,
        }),
        validity({ from: w.from, until: w.until }),
        spend.plutus({
          utxo: walletUtxo,
          script: { reference: refs.wallet },
          redeemer: { data: walletSpendRedeemer(), exUnits: units?.spend },
        }),
        s.ownInput !== undefined && spend.pubKey({ utxo: s.ownInput }),
        s.payments.map(paymentOutput),
        s.settlement !== undefined && output({ address: feeAddress, value: s.settlement }),
        output({
          address: walletUtxo.output.address,
          value: continuation(s),
          datum: { type: "inline", data: walletDatum(nextState(w, s)) },
        }),
      ];
    }

    const builderFor = (units?: Units) =>
      new TxBuilder({
        network: ctx.network,
        provider,
        evaluator: units === undefined ? undefined : null,
      });

    async function forgePay(s: Pay, w: Window, units?: Units): Promise<BuiltTx> {
      const built = await builderFor(units).build(
        [
          payParts(s, w, units),
          guard.pubKey({ keyHash: s.signer.keyHash }),
          [refs.accountSettings, refs.policySettings, refs.wallet, refs.budget].map((utxo) =>
            referenceInput({ utxo }),
          ),
          collateral({ utxo: s.signer.collateral }),
          collateralReturn({ address: s.signer.address }),
        ],
        { payer: { changeAddress: s.signer.address, utxos: [] }, fee: FEE, topUpCollateral: false },
      );
      expect(built.change).toEqual([]);
      return built;
    }

    function depositParts(deposit: Record<string, bigint>, signer: Holder, units?: Units) {
      const held = { ...heldBy(walletUtxo) };
      for (const [unit, quantity] of Object.entries(deposit)) {
        held[unit] = (held[unit] ?? 0n) + quantity;
      }
      return [
        spend.plutus({
          utxo: walletUtxo,
          script: { reference: refs.wallet },
          redeemer: {
            data: (tx) => walletDepositRedeemer(tx.output("wallet")),
            exUnits: units?.spend,
          },
        }),
        withdrawal.plutus({
          script: { reference: refs.deposit },
          redeemer: { data: FUND, exUnits: units?.withdrawal },
          amount: 0n,
        }),
        output({
          label: "wallet",
          address: walletUtxo.output.address,
          value: held,
          datum: { type: "inline", data: walletDatum(state) },
        }),
        guard.pubKey({ keyHash: signer.keyHash }),
        referenceInput({ utxo: refs.policySettings }),
      ];
    }

    function forgeDeposit(
      deposit: Record<string, bigint>,
      signer: Holder,
      units?: Units,
    ): Promise<BuiltTx> {
      return builderFor(units).build(depositParts(deposit, signer, units), {
        payer: signer.wallet,
      });
    }

    function doubled(twin: BuiltTx, kind: Kind): ExUnits {
      const redeemer = twin.redeemers.find(({ part }) => part?.kind === kind);
      if (redeemer === undefined) throw new Error(`The twin runs no ${kind} script`);
      return { mem: Number(redeemer.exUnits.mem) * 2, steps: Number(redeemer.exUnits.steps) * 2 };
    }

    const withMargin = (twin: BuiltTx): Units => ({
      spend: doubled(twin, "spend"),
      withdrawal: doubled(twin, "withdrawal"),
    });

    async function failedScript(forged: BuiltTx, signer: Holder): Promise<FailedScript> {
      const signed = await signInTurn(forged.tx, [signer.wallet]);
      const rejection = await provider.submitTx(signed).then((txHash) => {
        throw new Error(`The node accepted ${txHash}`);
      }, reasonOf);
      return phase2Failure(rejection);
    }

    async function evaluatedTwin(
      twin: BuiltTx,
      kinds: Kind[] = ["spend", "withdrawal"],
    ): Promise<BuiltTx> {
      expect(twin.redeemers.map(({ part }) => part?.kind).sort()).toEqual([...kinds].sort());
      const evaluated = Object.keys(await evaluateAtNode(twin.tx)).map((key) => key.split(":")[0]);
      expect(evaluated.sort()).toEqual(kinds.map((kind) => NODE_PURPOSES[kind]).sort());
      return twin;
    }

    async function refused(twin: Pay, attack: Pay, w: Window): Promise<FailedScript> {
      const valid = await evaluatedTwin(await forgePay(twin, w));
      return failedScript(await forgePay(attack, w, withMargin(valid)), attack.signer);
    }

    const sweepWithdrawal = (exUnits?: ExUnits) =>
      withdrawal.plutus({
        script: { reference: refs.budget },
        redeemer: { data: BUDGET_SWEEP, exUnits },
        amount: 0n,
      });

    function honestSweep(signer: Signer & { spare: UTxO }): Promise<BuiltTx> {
      return builderFor().build(
        [
          sweepWithdrawal(),
          spend.pubKey({ utxo: signer.spare }),
          referenceInput({ utxo: refs.budget }),
          collateral({ utxo: signer.collateral }),
          collateralReturn({ address: signer.address }),
        ],
        { payer: { changeAddress: signer.address, utxos: [] }, fee: FEE, topUpCollateral: false },
      );
    }

    function forgeSweepOfWallet(s: Pay, w: Window, units: Units): Promise<BuiltTx> {
      return builderFor(units).build(
        [
          sweepWithdrawal(units.withdrawal),
          validity({ from: w.from, until: w.until }),
          spend.plutus({
            utxo: walletUtxo,
            script: { reference: refs.wallet },
            redeemer: { data: walletSpendRedeemer(), exUnits: units.spend },
          }),
          s.payments.map(paymentOutput),
          output({
            address: walletUtxo.output.address,
            value: continuation(s),
            datum: { type: "inline", data: walletDatum(state) },
          }),
          guard.pubKey({ keyHash: s.signer.keyHash }),
          [refs.accountSettings, refs.wallet, refs.budget].map((utxo) => referenceInput({ utxo })),
          collateral({ utxo: s.signer.collateral }),
          collateralReturn({ address: s.signer.address }),
        ],
        { payer: { changeAddress: s.signer.address, utxos: [] }, fee: FEE, topUpCollateral: false },
      );
    }

    const vendorPay = (signer: Signer, lovelace: bigint): Pay => ({
      signer,
      payments: [{ address: vendors[0]!, value: { lovelace } }],
    });

    const payrollTo = (start: number, edit: (datum: VestingDatum) => VestingDatum = (x) => x) => {
      const payment = payrollPayment(
        d,
        { kind: "key", hash: employee.keyHash },
        ada(10n * ONE_ADA),
        start,
        120_000,
        30_000,
      );
      if (payment.kind !== "payroll") throw new Error("expected a payroll payment");
      return {
        address: vestingScriptAddress(0),
        value: { lovelace: 10n * ONE_ADA },
        datum: edit(payment.datum),
      };
    };

    beforeAll(async () => {
      provider = devnetProvider();
      const funded = await freshWallet(provider, ["10", "10", "10", "10", "10", "10", "5000"]);
      payer = funded.wallet;
      const signers = [];
      for (let i = 0; i < 3; i++) signers.push(await freshWallet(provider, []));
      members = signers.map((s) => s.wallet);
      quorum = { members: signers.map((s) => s.keyHash), threshold: 2 };
      ctx = { provider, network: await devnetNetwork(provider), payer };
      clock = new TxBuilder({ network: ctx.network, provider });

      vendors = [];
      for (let i = 0; i < 2; i++) vendors.push((await freshWallet(provider, [])).address);
      feeAddress = (await freshWallet(provider, [])).address;
      employee = await holder([]);
      funder = await holder(["30", "30"]);
      stranger = await holder(["20", "20"]);
      const original = await holder(["10"]);
      const rotatedTo = await holder(["10", "10"]);
      token = await mintToken(funded.address);

      const input: CreateAccountInput = {
        quorum,
        hotKey: original.keyHash,
        config: config(),
        interval: DAY,
        feeBps: FEE_BPS,
        feeAddress,
        settleThresholds: [...ada(1_000n * ONE_ADA), { asset: token, amount: 10n }],
        settleMinLovelace: 2n * ONE_ADA,
        initialFunds: [...ada(300n * ONE_ADA), { asset: token, amount: 50_000n }],
      };
      d = await planAccount(ctx, input);
      for (const tx of await createAccountTxs(ctx, d, input)) {
        await submit(await signInTurn(tx, signersOf(tx)));
      }

      for (let k = 0; k < 2; k++) {
        const tx = await buildPay(
          ctx,
          d,
          [
            {
              kind: "vendor",
              address: vendors[0]!,
              assets: [...ada(2n * ONE_ADA), { asset: token, amount: 2_000n }],
            },
          ],
          { collateral: original.utxos[0]!, now: await devnetPayTime(provider, DAY) },
        );
        await submit(await signInTurn(tx.unsignedTx, [original.wallet]));
      }

      const proposal = await proposeAccountConfig(ctx, d, {
        members: [rotatedTo.keyHash],
        threshold: 1,
      });
      await submit(await signInTurn(proposal.unsignedTx, signersOf(proposal.unsignedTx)));
      await waitUntil(provider, proposal.applyAfter);
      const applying = await applyAccountConfig(ctx, d);
      await submit(await signInTurn(applying, [payer, members[1]!, members[2]!]));

      hot = { ...rotatedTo, collateral: rotatedTo.utxos[0]!, spare: rotatedTo.utxos[1]! };
      retired = { ...original, collateral: original.utxos[0]! };
      const [wallet, budget, deposit] = await fetchReferenceUtxos(ctx, [
        d.refs.wallet!,
        d.refs.budgetPolicy!,
        d.refs.fundedDeposit!,
      ]);
      refs = {
        wallet: wallet!,
        budget: budget!,
        deposit: deposit!,
        accountSettings: await settingsAt(d.accountSettings.scriptHash),
        policySettings: await settingsAt(d.policySettings.scriptHash),
      };
      ({ walletUtxo, state } = await fetchAccountState(ctx, d));
      budgetHash = scriptHash(budgetPolicyScript(d.budgetParams));
      depositHash = scriptHash(fundedDepositScript(d.depositParams));
    }, 900_000);

    const budgetPolicyRewarding = () => ({ hash: budgetHash, purpose: "RewardingScript" });

    it("budget_policy rejects a payment to an address outside the payees", async () => {
      const w = await windowNow();
      const toStranger: Pay = {
        signer: hot,
        payments: [{ address: stranger.address, value: { lovelace: 7n * ONE_ADA } }],
      };
      expect(await refused(vendorPay(hot, 7n * ONE_ADA), toStranger, w)).toEqual(
        budgetPolicyRewarding(),
      );
    }, 600_000);

    it("budget_policy rejects a payment that takes the period's ADA one lovelace past its cap", async () => {
      const w = await windowNow();
      const spent = w.period === state.period ? adaIn(state.spent) : 0n;
      const paid = largestWithinCap(100n * ONE_ADA - spent - FEE);
      expect(await refused(vendorPay(hot, paid), vendorPay(hot, paid + 1n), w)).toEqual(
        budgetPolicyRewarding(),
      );
    }, 600_000);

    it("budget_policy rejects a second input next to the wallet's, even when every output is an allowed payment", async () => {
      const w = await windowNow();
      const pooled = 7n * ONE_ADA + heldBy(hot.spare).lovelace!;
      const withSecondInput: Pay = { ...vendorPay(hot, pooled), ownInput: hot.spare };
      expect(await refused(vendorPay(hot, pooled), withSecondInput, w)).toEqual(
        budgetPolicyRewarding(),
      );
    }, 600_000);

    it("budget_policy rejects a spend that pays nothing and only burns a fee", async () => {
      const w = await windowNow();
      const burning: Pay = { signer: hot, payments: [] };
      expect(await refused(vendorPay(hot, 7n * ONE_ADA), burning, w)).toEqual(
        budgetPolicyRewarding(),
      );
    }, 600_000);

    it("budget_policy rejects a payroll vesting that starts in the year 2100", async () => {
      const w = await windowNow();
      const starting = (start: number): Pay => ({ signer: hot, payments: [payrollTo(start)] });
      expect(await refused(starting(w.from + 30_000), starting(YEAR_2100), w)).toEqual(
        budgetPolicyRewarding(),
      );
    }, 600_000);

    it("budget_policy rejects a payroll vesting whose locker is the hot key, not the quorum", async () => {
      const w = await windowNow();
      const start = w.from + 30_000;
      const lockedByHotKey: Pay = {
        signer: hot,
        payments: [
          payrollTo(start, (datum) => ({ ...datum, locker: { kind: "key", hash: hot.keyHash } })),
        ],
      };
      expect(await refused({ signer: hot, payments: [payrollTo(start)] }, lockedByHotKey, w)).toEqual(
        budgetPolicyRewarding(),
      );
    }, 600_000);

    it("budget_policy rejects a payment that leaves out the settlement it makes due", async () => {
      const w = await windowNow();
      const payments = [
        { address: vendors[0]!, value: { lovelace: 2n * ONE_ADA, [unitOf(token)]: 1_000n } },
      ];
      const settlement = { lovelace: 2n * ONE_ADA, [unitOf(token)]: 10n };
      expect(
        await refused({ signer: hot, payments, settlement }, { signer: hot, payments }, w),
      ).toEqual(budgetPolicyRewarding());
    }, 600_000);

    it("the smart wallet rejects a payment signed with the hot key the quorum rotated out", async () => {
      const w = await windowNow();
      expect(
        await refused(vendorPay(hot, 7n * ONE_ADA), vendorPay(retired, 7n * ONE_ADA), w),
      ).toEqual({ hash: d.wallet.scriptHash, purpose: "SpendingScript" });
    }, 600_000);

    it("budget_policy rejects a Sweep forged by the hot key that also spends the wallet, through a zero-balance withdrawal", async () => {
      const w = await windowNow();
      const sweep = await evaluatedTwin(await honestSweep(hot), ["withdrawal"]);
      const pay = await evaluatedTwin(await forgePay(vendorPay(hot, 7n * ONE_ADA), w));
      const toStranger: Pay = {
        signer: hot,
        payments: [{ address: stranger.address, value: { lovelace: 50n * ONE_ADA } }],
      };
      const forged = await forgeSweepOfWallet(toStranger, w, {
        spend: doubled(pay, "spend"),
        withdrawal: doubled(sweep, "withdrawal"),
      });
      expect(forged.change).toEqual([]);
      expect(await failedScript(forged, hot)).toEqual(budgetPolicyRewarding());
    }, 600_000);

    it("funded_deposit rejects a deposit signed by someone who is not a funder", async () => {
      const deposit = { lovelace: 5n * ONE_ADA };
      const twin = await evaluatedTwin(await forgeDeposit(deposit, funder));
      const forged = await forgeDeposit(deposit, stranger, withMargin(twin));
      expect(await failedScript(forged, stranger)).toEqual({
        hash: depositHash,
        purpose: "RewardingScript",
      });
    }, 300_000);

    it("leaves the wallet UTxO and every attacker's collateral where they were", async () => {
      CachedFetcher.wrap(provider).clearVolatile();
      const after = await fetchAccountState(ctx, d);
      expect(after.walletUtxo).toEqual(walletUtxo);
      expect(after.state).toEqual(state);
      for (const attacker of [hot, retired, stranger]) {
        const unspent = (await provider.fetchAddressUTxOs(attacker.address)).map(refOf);
        expect(unspent).toContain(refOf(attacker.utxos[0]!));
        expect([...unspent].sort()).toEqual(attacker.utxos.map(refOf).sort());
      }
    }, 120_000);
  },
);
