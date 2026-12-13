import {
  type Credential,
  requiredRemainder,
  SETTINGS_TOKEN_NAME,
  vestedQuantity,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";
import {
  CachedFetcher,
  certificate,
  core,
  deserializeAddress,
  mint,
  type MeshWallet,
  type NativeScript,
  output,
  type Protocol,
  resolveNativeScriptHash,
  serializeNativeScript,
  serializeRewardAddress,
  TxBuilder,
  type TxInput,
  type TxWallet,
  type UTxO,
  type YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  type AccountDeployment,
  buildCancel,
  buildClaim,
  buildDeposit,
  buildPay,
  createAccountTxs,
  type CreateAccountInput,
  fetchAccountState,
  payrollPayment,
  planAccount,
  prepareMigrationTxs,
  submitAccountTx,
  totalValue,
} from "./account.js";
import { feeForCap, type Payment, periodEnd } from "./accounting.js";
import { ConfigInvalidError, configProblems } from "./checks.js";
import {
  chainTime,
  DEVNET_PROPOSE_TTL_MS,
  isRegistered,
  SLOT_MS,
  type TxContext,
} from "./chain.js";
import {
  type AssetAmount,
  type AssetClass,
  EMPTY_STATE,
  type PolicyConfig,
  policyConfigFromJson,
  type PolicyState,
  settingsDatumFromCbor,
  walletConfigFromJson,
  walletDatumFromCbor,
} from "./data.js";
import {
  applyAccountConfig,
  applyPolicy,
  buildClose,
  buildMigrate,
  buildSwapPolicy,
  freezeConfig,
  type InstanceChanges,
  InstanceNotPublishedError,
  proposeAccountConfig,
  proposePolicy,
  publishInstanceTx,
  type SettingsProposal,
} from "./governance.js";
import { waitUntil } from "./node.js";
import { allQuorumScript, type Quorum, quorumAddress, signInTurn } from "./quorum.js";
import {
  budgetPolicyScript,
  fundedDepositScript,
  scriptHash,
  scriptRewardAddress,
  scriptStoreAddress,
} from "./scripts.js";
import { fetchReferenceUtxos } from "./store.js";
import {
  canRunDevnet,
  devnetNetwork,
  devnetPayTime,
  devnetProvider,
  freshWallet,
  signAndSubmit,
  waitTx,
} from "./testing/devnet.js";
import { ADA, certificatesOf } from "./testing/fixture.js";
import { minFee, StaleAccountError } from "./txbuild.js";

// The mirror of config_valid is turned off for one call below, so the validator's own refusal
// of the same configs stays tested.
vi.mock("./checks.js", async (importOriginal) => {
  const checks = await importOriginal<typeof import("./checks.js")>();
  return { ...checks, configProblems: vi.fn(checks.configProblems) };
});

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;
const FEE_BPS = 20;
const TWO_TO_32 = 4_294_967_296n;

const ada = (lovelace: bigint): AssetAmount[] => [{ asset: ADA, amount: lovelace }];

const vendorPayment = (address: string, lovelace: bigint): Payment => ({
  kind: "vendor",
  address,
  assets: ada(lovelace),
});

const lovelaceOf = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

const valueOf = (utxo: UTxO) =>
  Object.fromEntries(utxo.output.amount.map(({ unit, quantity }) => [unit, quantity]));

const spentAda = (state: PolicyState) =>
  state.spent.find((s) => s.asset.policyId === "")?.amount ?? 0n;

function spentInputs(txHex: string): TxInput[] {
  return core
    .deserializeTx(txHex)
    .body()
    .inputs()
    .values()
    .map((input) => ({ txHash: input.transactionId(), outputIndex: Number(input.index()) }));
}

const attachedScripts = (txHex: string) =>
  core.deserializeTx(txHex).witnessSet().plutusV3Scripts()?.values().length ?? 0;

const referenceInputs = (txHex: string) =>
  core.deserializeTx(txHex).body().referenceInputs()?.values().length ?? 0;

const sameOutRef = (a: TxInput, b: TxInput) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;

function ownReferences(d: AccountDeployment): TxInput[] {
  const { vesting: _, ...own } = d.refs;
  return [...(Object.values(own) as TxInput[]), ...d.retiredRefs];
}

const settingsNfts = (d: AccountDeployment) =>
  [d.accountSettings.scriptHash, d.policySettings.scriptHash].map((p) => p + SETTINGS_TOKEN_NAME);

(canRunDevnet ? describe : describe.skip)("an Imprest account on a Yaci devnet", () => {
  let provider: YaciProvider;
  let ctx: TxContext;
  let params: Protocol;
  let payer: MeshWallet;
  let payerKey: string;
  let members: MeshWallet[];
  let quorum: Quorum;
  let hot: { wallet: MeshWallet; address: string; keyHash: string };
  let vendors: string[];
  let feeAddress: string;

  function policy(adaCap: bigint, payees: string[]): PolicyConfig {
    return {
      budgets: ada(adaCap),
      payees,
      payroll: {
        employees: [],
        minDuration: DAY,
        maxDuration: 31 * DAY,
        startMargin: 3_600_000,
        recoveryGrace: 30 * DAY,
      },
      maxTxFee: ONE_ADA,
      funders: [],
    };
  }

  function account(config: PolicyConfig, initialFunds: AssetAmount[]): CreateAccountInput {
    return {
      quorum,
      hotKey: hot.keyHash,
      config,
      interval: DAY,
      feeBps: FEE_BPS,
      feeAddress,
      settleThresholds: ada(100n * ONE_ADA),
      settleMinLovelace: 1_500_000n,
      initialFunds,
    };
  }

  async function submit(signedTx: string): Promise<string> {
    const txHash = await provider.submitTx(signedTx);
    await waitTx(provider, txHash);
    CachedFetcher.wrap(provider).clearVolatile();
    return txHash;
  }

  // A witness the builder did not count raises the minimum fee above the one paid.
  function signersOf(
    txHex: string,
    paying: TxWallet = payer,
    quorumSigners: TxWallet[] = [members[0]!, members[1]!],
  ): TxWallet[] {
    const scripts = core.deserializeTx(txHex).witnessSet().nativeScripts();
    return (scripts?.values().length ?? 0) > 0 ? [paying, ...quorumSigners] : [paying];
  }

  async function submitToAccount(signedTx: string): Promise<string> {
    const txHash = await submitAccountTx(ctx, signedTx);
    await waitTx(provider, txHash);
    CachedFetcher.wrap(provider).clearVolatile();
    return txHash;
  }

  async function holdings(address: string): Promise<Record<string, bigint>> {
    return totalValue(await provider.fetchAddressUTxOs(address));
  }

  async function gainedBy(address: string, before: Record<string, bigint>) {
    const after = await holdings(address);
    return Object.fromEntries(
      [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .map((unit) => [unit, (after[unit] ?? 0n) - (before[unit] ?? 0n)] as const)
        .filter(([, gained]) => gained !== 0n),
    );
  }

  async function findSettingsUtxo(policyId: string): Promise<UTxO | undefined> {
    const address = core.scriptHashToBech32(policyId, undefined, 0);
    const [utxo] = await provider.fetchAddressUTxOs(address, policyId + SETTINGS_TOKEN_NAME);
    return utxo;
  }

  async function settingsUtxoOf(policyId: string): Promise<UTxO> {
    const utxo = await findSettingsUtxo(policyId);
    if (utxo === undefined) throw new Error(`No Settings UTxO holds the NFT of ${policyId}`);
    return utxo;
  }

  async function settingsUtxosOf(d: AccountDeployment): Promise<UTxO[]> {
    const found = await Promise.all(
      [d.accountSettings.scriptHash, d.policySettings.scriptHash].map(findSettingsUtxo),
    );
    return found.filter((utxo) => utxo !== undefined);
  }

  async function storedReferences(d: AccountDeployment) {
    const stored = await provider.fetchAddressUTxOs(d.refAddress);
    const own = ownReferences(d);
    const isOwn = (u: UTxO) => own.some((ref) => sameOutRef(ref, u.input));
    return { own: stored.filter(isOwn), others: stored.filter((u) => !isOwn(u)) };
  }

  const registeredHash = (hash: string) =>
    isRegistered(ctx, serializeRewardAddress(hash, true, 0));

  const delegatedOf = (d: AccountDeployment) => [
    scriptHash(budgetPolicyScript(d.budgetParams)),
    scriptHash(fundedDepositScript(d.depositParams)),
  ];

  async function createAccount(
    input: CreateAccountInput,
    using: TxContext = ctx,
  ): Promise<AccountDeployment> {
    const d = await planAccount(using, input);
    for (const tx of await createAccountTxs(using, d, input)) {
      await submit(await signInTurn(tx, signersOf(tx, using.payer)));
    }
    return d;
  }

  async function payOptions(signer = hot, interval = DAY) {
    const [collateral] = await provider.fetchAddressUTxOs(signer.address);
    return { collateral: collateral!, now: await devnetPayTime(provider, interval) };
  }

  async function pay(d: AccountDeployment, payments: Payment[], signer = hot) {
    const options = await payOptions(signer, d.budgetParams.interval);
    const tx = await buildPay(ctx, d, payments, options);
    const txHash = await submit(await signInTurn(tx.unsignedTx, [signer.wallet]));
    return { tx, txHash };
  }

  async function settingsAt(policyId: string) {
    return settingsDatumFromCbor((await settingsUtxoOf(policyId)).output.plutusData!);
  }

  async function proposeAndApply(
    paying: TxWallet,
    propose: () => Promise<SettingsProposal>,
    apply: () => Promise<string>,
  ) {
    const building = Date.now();
    const proposal = await propose();
    const built = Date.now();
    await submit(await signInTurn(proposal.unsignedTx, [paying, members[0]!, members[1]!]));
    const proposedAt = Date.now();
    await waitUntil(provider, proposal.applyAfter);
    const applying = await apply();
    await submit(await signInTurn(applying, [paying, members[1]!, members[2]!]));
    return { proposal, building, built, proposedAt, applying, appliedAt: Date.now() };
  }

  beforeAll(async () => {
    provider = devnetProvider();
    const funded = await freshWallet(provider, ["10", "10", "10", "10", "10", "10", "5000"]);
    [payer, payerKey] = [funded.wallet, funded.keyHash];
    const signers = [];
    for (let i = 0; i < 3; i++) signers.push(await freshWallet(provider, []));
    members = signers.map((s) => s.wallet);
    quorum = { members: signers.map((s) => s.keyHash), threshold: 2 };
    hot = await freshWallet(provider, ["10"]);
    vendors = [];
    for (let i = 0; i < 2; i++) vendors.push((await freshWallet(provider, [])).address);
    feeAddress = (await freshWallet(provider, [])).address;
    ctx = { provider, network: await devnetNetwork(provider), payer };
    params = await provider.fetchProtocolParameters();
  }, 300_000);

  it("creates an account and pays two vendors with the hot key alone", async () => {
    const config = policy(1_000n * ONE_ADA, vendors);
    const d = await createAccount(account(config, ada(100n * ONE_ADA)));
    const { vesting, ...own } = d.refs;
    const refs = await fetchReferenceUtxos(ctx, Object.values(own));
    expect(refs).toHaveLength(5);
    expect(refs.every((u) => u.output.address === d.refAddress)).toBe(true);
    const [stored] = await fetchReferenceUtxos(ctx, [vesting!]);
    expect(stored!.output.address).toBe(scriptStoreAddress(0));
    expect(stored!.output.scriptHash).toBe(scriptHash(vestingScript()));

    const custody = allQuorumScript(quorum).hash;
    expect(deserializeAddress(d.refAddress)).toMatchObject({
      scriptHash: custody,
      stakeCredentialHash: "",
      stakeScriptCredentialHash: "",
    });
    expect(deserializeAddress(d.wallet.address)).toMatchObject({
      scriptHash: d.wallet.scriptHash,
      stakeScriptCredentialHash: custody,
    });

    const [accountSettings, policySettings] = [
      await settingsAt(d.accountSettings.scriptHash),
      await settingsAt(d.policySettings.scriptHash),
    ];
    expect(walletConfigFromJson(accountSettings.current)).toEqual({
      members: [hot.keyHash],
      threshold: 1,
    });
    expect(policyConfigFromJson(policySettings.current, 0)).toEqual(config);
    for (const { next, nextApply } of [accountSettings, policySettings]) {
      expect([next, nextApply]).toEqual([null, null]);
    }

    const hotBefore = await provider.fetchAddressUTxOs(hot.address);
    const { walletUtxo } = await fetchAccountState(ctx, d);
    expect(valueOf(walletUtxo)).toEqual({
      lovelace: String(100n * ONE_ADA),
      [d.wallet.scriptHash + d.wallet.tokenName]: "1",
    });

    const order = [vendorPayment(vendors[0]!, 7n * ONE_ADA)];
    await expect(
      buildPay(ctx, { ...d, hotKey: quorum.members[0]! }, order, await payOptions()),
    ).rejects.toThrow(/cannot sign for the account alone/);
    await expect(
      buildPay(ctx, d, [vendorPayment(feeAddress, 7n * ONE_ADA)], await payOptions()),
    ).rejects.toThrow(/not one of the policy's payees/);

    const { tx, txHash } = await pay(d, [
      vendorPayment(vendors[0]!, 7n * ONE_ADA),
      vendorPayment(vendors[1]!, 3n * ONE_ADA),
    ]);

    const outputs = await provider.fetchUTxOs(txHash);
    expect(outputs.map((u) => [u.output.address, lovelaceOf(u)])).toEqual(
      expect.arrayContaining([
        [vendors[0], 7n * ONE_ADA],
        [vendors[1], 3n * ONE_ADA],
      ]),
    );
    const paid = 10n * ONE_ADA;
    const { state } = await fetchAccountState(ctx, d);
    expect(state.spent).toEqual(ada(paid + feeForCap(paid, FEE_BPS) + tx.fee));

    expect(spentInputs(tx.unsignedTx)).toEqual([walletUtxo.input]);
    expect(await provider.fetchAddressUTxOs(hot.address)).toEqual(hotBefore);
  }, 900_000);

  it("keeps the fee above the minimum when the state's integers grow", async () => {
    const config = policy(5_000n * ONE_ADA, [vendors[0]!]);
    const d = await createAccount(account(config, ada(4_310n * ONE_ADA)));

    const first = await pay(d, [vendorPayment(vendors[0]!, 4_285n * ONE_ADA)]);
    const below = spentAda((await fetchAccountState(ctx, d)).state);
    expect(below).toBeLessThan(TWO_TO_32);
    expect(TWO_TO_32 - below).toBeLessThan(2n * ONE_ADA);

    const second = await pay(d, [vendorPayment(vendors[0]!, 2n * ONE_ADA)]);
    const above = spentAda((await fetchAccountState(ctx, d)).state);
    expect(above).toBeGreaterThanOrEqual(TWO_TO_32);
    expect(above).toBe(below + 2n * ONE_ADA + feeForCap(2n * ONE_ADA, FEE_BPS) + second.tx.fee);

    for (const { tx } of [first, second]) {
      expect(tx.fee).toBeGreaterThanOrEqual(minFee(params, tx.size, tx.exUnits, tx.refScriptBytes));
    }
  }, 900_000);

  it("tells a stake credential registered again from one deregistered", async () => {
    const script: NativeScript = { type: "sig", keyHash: payerKey };
    const witness = { native: serializeNativeScript(script).scriptCbor! };
    const stake = serializeRewardAddress(resolveNativeScriptHash(script), true, 0);
    const builder = new TxBuilder({ network: ctx.network, provider });
    const certify = async (part: ReturnType<typeof certificate.stakeRegistration>) => {
      const built = await builder.build([part], { payer });
      await submit(await signInTurn(built.tx, [payer]));
      return isRegistered(ctx, stake);
    };

    expect(await isRegistered(ctx, stake)).toBe(false);
    expect(await certify(certificate.stakeRegistration({ stake, witness }))).toBe(true);
    expect(await certify(certificate.stakeDeregistration({ stake, witness }))).toBe(false);
    expect(await certify(certificate.stakeRegistration({ stake, witness }))).toBe(true);
  }, 300_000);

  describe("payroll through the library's vesting", () => {
    const DURATION_MS = 80_000;
    const GRACE_MS = 30_000;
    const vestingAddress = vestingScriptAddress(0);

    let treasury: { wallet: MeshWallet; address: string };
    let paying: TxContext;
    let employee: { wallet: MeshWallet; address: string; keyHash: string };
    let funder: { wallet: MeshWallet; address: string; keyHash: string };
    let d: AccountDeployment;
    let token: AssetClass;
    let start: number;
    let claimable: { datum: VestingDatum; utxo: UTxO };
    let recoverable: { datum: VestingDatum; utxo: UTxO };

    const unitOf = ({ policyId, assetName }: AssetClass) =>
      policyId === "" ? "lovelace" : policyId + assetName;

    const amountIn = (utxo: UTxO, unit: string) =>
      BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");

    async function outputAt(txHash: string, address: string): Promise<UTxO> {
      const found = (await provider.fetchUTxOs(txHash)).find((u) => u.output.address === address);
      if (found === undefined) throw new Error(`${txHash} has no output at ${address}`);
      return found;
    }

    async function mintTokenTo(address: string): Promise<AssetClass> {
      const minter = await freshWallet(provider, ["60"]);
      const script: NativeScript = { type: "sig", keyHash: minter.keyHash };
      const policyId = resolveNativeScriptHash(script);
      const assetName = "50415952";
      const supply = 1_000_000n;
      const built = await new TxBuilder({ network: ctx.network, provider }).build(
        [
          mint.native({ script, assets: { [assetName]: supply } }),
          output({
            address,
            value: { lovelace: 50n * ONE_ADA, [policyId + assetName]: supply },
          }),
        ],
        { payer: minter.wallet },
      );
      await waitTx(provider, await signAndSubmit(built));
      CachedFetcher.wrap(provider).clearVolatile();
      return { policyId, assetName };
    }

    const bundle = (lovelace: bigint, tokens: bigint): AssetAmount[] => [
      { asset: token, amount: tokens },
      ...ada(lovelace),
    ];

    beforeAll(async () => {
      treasury = await freshWallet(provider, ["10", "10", "10", "10", "10", "1000"]);
      employee = await freshWallet(provider, ["10", "10"]);
      funder = await freshWallet(provider, ["30", "30"]);
      paying = { provider, network: ctx.network, payer: treasury.wallet };
      token = await mintTokenTo(treasury.address);

      const employed: Credential = { kind: "key", hash: employee.keyHash };
      const config: PolicyConfig = {
        budgets: [...ada(1_000n * ONE_ADA), { asset: token, amount: 1_000_000n }],
        payees: [],
        payroll: {
          employees: [employed],
          minDuration: 60_000,
          maxDuration: 3_600_000,
          startMargin: 600_000,
          recoveryGrace: 60_000,
        },
        maxTxFee: 2n * ONE_ADA,
        funders: [funder.keyHash],
      };
      d = await createAccount(
        {
          ...account(config, [...ada(200n * ONE_ADA), { asset: token, amount: 5_000n }]),
          settleThresholds: [...ada(100n * ONE_ADA), { asset: token, amount: 1_000_000n }],
          settleMinLovelace: 2n * ONE_ADA,
        },
        paying,
      );

      const options = await payOptions();
      start = (await chainTime(provider)) + 10_000;
      const payments = [
        payrollPayment(d, employed, bundle(10n * ONE_ADA, 1_000n), start, DURATION_MS, GRACE_MS),
        payrollPayment(d, employed, bundle(6n * ONE_ADA, 600n), start, DURATION_MS, GRACE_MS),
      ];
      const built = await buildPay(ctx, d, payments, options);
      const txHash = await submit(await signInTurn(built.unsignedTx, [hot.wallet]));

      const locked = (await provider.fetchUTxOs(txHash)).filter(
        (u) => u.output.address === vestingAddress,
      );
      const vestingOf = (payment: (typeof payments)[number]) => {
        if (payment.kind !== "payroll") throw new Error("expected a payroll payment");
        const utxo = locked.find(
          (u) => amountIn(u, "lovelace") === payment.datum.vesting[0]!.total,
        );
        if (utxo === undefined) {
          throw new Error(`No vesting of ${payment.datum.vesting[0]!.total} lovelace was locked`);
        }
        return { datum: payment.datum, utxo };
      };
      claimable = vestingOf(payments[0]!);
      recoverable = vestingOf(payments[1]!);
    }, 600_000);

    describe("funded deposits", () => {
      let outsider: { wallet: MeshWallet; address: string; keyHash: string };

      const fundedDepositHash = () => scriptHash(fundedDepositScript(d.depositParams));

      const rejectedByFundedDeposit = () => ({
        code: "EVALUATION_FAILED",
        part: "withdrawal",
        message: expect.stringContaining(fundedDepositHash()),
      });

      async function freshAccountState() {
        CachedFetcher.wrap(provider).clearVolatile();
        return fetchAccountState(paying, d);
      }

      beforeAll(async () => {
        outsider = await freshWallet(provider, ["20"]);
        const funded = await new TxBuilder({ network: ctx.network, provider }).build(
          [
            output({
              address: funder.address,
              value: { lovelace: 20n * ONE_ADA, [unitOf(token)]: 10_000n },
            }),
          ],
          { payer: treasury.wallet },
        );
        await waitTx(provider, await signAndSubmit(funded));
        CachedFetcher.wrap(provider).clearVolatile();
      }, 120_000);

      it("accepts a deposit signed by a funder", async () => {
        const gift = [...ada(25n * ONE_ADA), { asset: token, amount: 2_000n }];
        const before = await fetchAccountState(paying, d);
        const built = await buildDeposit(paying, d, funder.wallet, gift);
        expect([attachedScripts(built.tx), referenceInputs(built.tx)]).toEqual([0, 3]);
        expect(spentInputs(built.tx)).toContainEqual(before.walletUtxo.input);

        const txHash = await signAndSubmit(built);
        await waitTx(provider, txHash);
        CachedFetcher.wrap(provider).clearVolatile();

        const after = await fetchAccountState(paying, d);
        expect(after.walletUtxo.input.txHash).toBe(txHash);
        expect(valueOf(after.walletUtxo)).toEqual({
          ...valueOf(before.walletUtxo),
          lovelace: String(amountIn(before.walletUtxo, "lovelace") + 25n * ONE_ADA),
          [unitOf(token)]: String(amountIn(before.walletUtxo, unitOf(token)) + 2_000n),
        });
        expect(after.walletUtxo.output.plutusData).toBe(before.walletUtxo.output.plutusData);
        expect(after.state).toEqual(before.state);
        const { depositors } = walletDatumFromCbor(after.walletUtxo.output.plutusData!);
        expect(depositors).toEqual([{ scriptHash: fundedDepositHash(), data: { int: 0n } }]);
      }, 120_000);

      it("rejects a zero-value deposit from a third party", async () => {
        const before = await freshAccountState();
        await expect(buildDeposit(paying, d, outsider.wallet, [])).rejects.toMatchObject(
          rejectedByFundedDeposit(),
        );
        expect(await freshAccountState()).toEqual(before);
      }, 120_000);

      it("rejects depositing an unbudgeted token", async () => {
        const stray = await mintTokenTo(funder.address);
        const before = await freshAccountState();
        await expect(
          buildDeposit(paying, d, funder.wallet, [{ asset: token, amount: 1n }]),
        ).resolves.toBeDefined();
        await expect(
          buildDeposit(paying, d, funder.wallet, [{ asset: stray, amount: 100n }]),
        ).rejects.toMatchObject(rejectedByFundedDeposit());
        expect(await freshAccountState()).toEqual(before);
      }, 120_000);
    });

    it("refuses payroll the policy does not allow before it builds a Pay", async () => {
      const options = await payOptions();
      const outsider: Credential = {
        kind: "key",
        hash: deserializeAddress(vendors[0]!).pubKeyHash,
      };
      const employed: Credential = { kind: "key", hash: employee.keyHash };
      const lasting = (who: Credential, from: number) =>
        payrollPayment(d, who, bundle(10n * ONE_ADA, 1_000n), from, DURATION_MS, GRACE_MS);

      await expect(
        buildPay(ctx, d, [lasting(outsider, start)], options),
      ).rejects.toThrow(/not one of the policy's payroll employees/);
      await expect(
        buildPay(ctx, d, [lasting(employed, start + 3_600_000)], options),
      ).rejects.toThrow(/starts at/);
      await expect(
        buildPay(ctx, d, [lasting(employed, start - 3_600_000)], options),
      ).rejects.toThrow(/starts at/);
    }, 600_000);

    it("pays payroll as a vesting the employee claims linearly", async () => {
      const { datum, utxo } = claimable;
      await expect(buildClaim(paying, utxo, employee.wallet, datum.startTime)).rejects.toThrow(
        /Nothing has vested/,
      );

      await waitUntil(provider, datum.startTime + DURATION_MS / 2);
      const before = await holdings(employee.address);
      const half = await buildClaim(paying, utxo, employee.wallet);
      expect([attachedScripts(half.tx), referenceInputs(half.tx)]).toEqual([0, 1]);
      const halfHash = await submit(await signInTurn(half.tx, [employee.wallet]));
      const kept = await outputAt(halfHash, vestingAddress);
      const afterHalf = await holdings(employee.address);

      const at = half.validity!.from!;
      const fraction = (at - datum.startTime) / DURATION_MS;
      expect(fraction).toBeGreaterThan(0.4);
      expect(fraction).toBeLessThan(0.6);
      for (const { policyId, assetName, total } of datum.vesting) {
        const unit = unitOf({ policyId, assetName });
        const vested = vestedQuantity(total, datum.startTime, datum.endTime, at);
        expect(vested).toBeGreaterThan(0n);
        expect(amountIn(utxo, unit) - amountIn(kept, unit)).toBe(vested);
        const gained = afterHalf[unit]! - (before[unit] ?? 0n);
        expect(gained).toBe(unit === "lovelace" ? vested - half.fee : vested);
      }
      expect(valueOf(kept)).toEqual(
        Object.fromEntries(
          requiredRemainder(datum, at).map((asset) => [unitOf(asset), String(asset.total)]),
        ),
      );

      await waitUntil(provider, datum.endTime);
      const rest = await buildClaim(paying, kept, employee.wallet);
      const restHash = await submit(await signInTurn(rest.tx, [employee.wallet]));
      const stillLocked = await provider.fetchAddressUTxOs(vestingAddress);
      expect(stillLocked.map((u) => u.input)).not.toContainEqual(kept.input);
      const created = await provider.fetchUTxOs(restHash);
      expect(created.some((u) => u.output.address === vestingAddress)).toBe(false);

      const after = await holdings(employee.address);
      for (const { policyId, assetName, total } of datum.vesting) {
        const unit = unitOf({ policyId, assetName });
        const gained = after[unit]! - (before[unit] ?? 0n);
        expect(gained).toBe(unit === "lovelace" ? total - half.fee - rest.fee : total);
      }
    }, 600_000);

    it("lets the quorum recover an unclaimed vesting after recovery_time", async () => {
      const { datum, utxo } = recoverable;
      await expect(buildCancel(paying, d, utxo, datum.recoveryTime)).rejects.toThrow(
        /after recovery_time/,
      );

      await waitUntil(provider, datum.recoveryTime + 1_000);
      const home = quorumAddress(quorum, 0);
      const [paidBefore, homeBefore] = [await holdings(treasury.address), await holdings(home)];
      const cancel = await buildCancel(paying, d, utxo);
      expect([attachedScripts(cancel), referenceInputs(cancel)]).toEqual([0, 1]);
      const txHash = await submit(
        await signInTurn(cancel, [treasury.wallet, members[0]!, members[1]!]),
      );
      const fee = BigInt(core.deserializeTx(cancel).body().fee());

      const stillLocked = await provider.fetchAddressUTxOs(vestingAddress);
      expect(stillLocked.map((u) => u.input)).not.toContainEqual(utxo.input);
      const created = await provider.fetchUTxOs(txHash);
      expect(created.some((u) => u.output.address === vestingAddress)).toBe(false);

      expect(await gainedBy(treasury.address, paidBefore)).toEqual({ lovelace: -fee });
      expect(await gainedBy(home, homeBefore)).toEqual(
        Object.fromEntries(
          datum.vesting.map(({ policyId, assetName, total }) => [
            unitOf({ policyId, assetName }),
            total,
          ]),
        ),
      );
    }, 600_000);

    it("closes the account and returns every asset to the quorum", async () => {
      const { walletUtxo } = await fetchAccountState(paying, d);
      expect(amountIn(walletUtxo, unitOf(token))).toBeGreaterThan(0n);
      const settings = await settingsUtxosOf(d);
      expect(settings).toHaveLength(2);
      const stored = await storedReferences(d);
      expect(stored.own).toHaveLength(5);
      expect(stored.others.length).toBeGreaterThan(0);
      const home = quorumAddress(quorum, 0);
      const before = await holdings(home);

      const txs = await buildClose(paying, d);
      expect(txs).toHaveLength(2);
      const [close, reclaim] = txs as [string, string];
      expect(txs.map(attachedScripts)).toEqual([0, 0]);
      expect(spentInputs(close)).toEqual(
        expect.arrayContaining([walletUtxo.input, ...settings.map((u) => u.input)]),
      );
      const [budget, deposit] = delegatedOf(d);
      expect(certificatesOf(close)).toEqual([
        ["UnRegistrationCertificate", budget],
        ["UnRegistrationCertificate", deposit],
      ]);
      const reclaiming = spentInputs(reclaim);
      expect(reclaiming).toEqual(expect.arrayContaining(stored.own.map((u) => u.input)));
      for (const other of stored.others) expect(reclaiming).not.toContainEqual(other.input);

      for (const tx of txs) {
        await submitToAccount(await signInTurn(tx, signersOf(tx, treasury.wallet)));
      }

      const nft = d.wallet.scriptHash + d.wallet.tokenName;
      const returned = totalValue(
        [walletUtxo, ...settings, ...stored.own],
        [nft, ...settingsNfts(d)],
      );
      returned.lovelace! += 2n * BigInt(params.keyDeposit);
      expect(await gainedBy(home, before)).toEqual(returned);
      expect(await provider.fetchAddressUTxOs(d.wallet.address, nft)).toEqual([]);
      expect(await settingsUtxosOf(d)).toEqual([]);
      expect([await registeredHash(budget!), await registeredHash(deposit!)]).toEqual([
        false,
        false,
      ]);
      const left = await storedReferences(d);
      expect(left.own).toEqual([]);
      expect(left.others).toHaveLength(stored.others.length);
      expect(left.others.map((u) => u.input)).toEqual(
        expect.arrayContaining(stored.others.map((u) => u.input)),
      );
    }, 300_000);
  });

  describe("governance through the Settings", () => {
    let governor: MeshWallet;
    let governing: TxContext;
    let rotated: { wallet: MeshWallet; address: string; keyHash: string };
    let newPayees: string[];
    let original: PolicyConfig;
    let keys: AccountDeployment;
    let policies: AccountDeployment;

    const order = (to: string, lovelace: bigint) => [vendorPayment(to, lovelace)];

    async function addressesSpentBy(txHex: string): Promise<string[]> {
      return Promise.all(
        spentInputs(txHex).map(async ({ txHash, outputIndex }) => {
          const [created] = await provider.fetchUTxOs(txHash, outputIndex);
          return created!.output.address;
        }),
      );
    }

    beforeAll(async () => {
      const funded = await freshWallet(provider, ["10", "10", "10", "10", "10", "10", "10", "1000"]);
      governor = funded.wallet;
      governing = { provider, network: ctx.network, payer: governor };
      rotated = await freshWallet(provider, ["10"]);
      newPayees = [];
      for (let i = 0; i < 3; i++) newPayees.push((await freshWallet(provider, [])).address);
      original = policy(1_000n * ONE_ADA, vendors);
      keys = await createAccount(account(original, ada(60n * ONE_ADA)), governing);
      policies = await createAccount(account(original, ada(60n * ONE_ADA)), governing);
    }, 600_000);

    it("freezes the account through account settings while the hot key keeps the wallet UTxO busy", async () => {
      const d = keys;
      const landed: number[] = [];
      const failures: unknown[] = [];
      let stop = false;
      const busy = (async () => {
        while (!stop) {
          try {
            await pay(d, order(vendors[0]!, ONE_ADA));
            landed.push(Date.now());
          } catch (error) {
            failures.push(error);
            await new Promise((r) => setTimeout(r, 1_000));
          }
        }
      })();

      let freeze: Awaited<ReturnType<typeof proposeAndApply>>;
      try {
        freeze = await proposeAndApply(
          governor,
          () => proposeAccountConfig(governing, d, freezeConfig()),
          () => applyAccountConfig(governing, d),
        );
      } finally {
        stop = true;
        await busy;
      }

      const duringFreeze = landed.filter((at) => at > freeze.proposedAt && at < freeze.appliedAt);
      expect(duringFreeze.length, failures.map(String).join("\n")).toBeGreaterThan(0);
      const accountSettings = core.scriptHashToBech32(d.accountSettings.scriptHash, undefined, 0);
      for (const tx of [freeze.proposal.unsignedTx, freeze.applying]) {
        expect([attachedScripts(tx), referenceInputs(tx)]).toEqual([0, 1]);
        const spent = await addressesSpentBy(tx);
        expect(spent).toContain(accountSettings);
        expect(spent).not.toContain(d.wallet.address);
      }

      const body = core.deserializeTx(freeze.proposal.unsignedTx).body();
      const builder = new TxBuilder({ network: ctx.network, provider });
      const from = builder.timeAt(Number(body.validityStartInterval()));
      const until = builder.timeAt(Number(body.ttl()));
      const { applyAfter } = freeze.proposal;
      expect(applyAfter).toBeGreaterThanOrEqual(freeze.building + DEVNET_PROPOSE_TTL_MS);
      const latest = Math.max(freeze.built, from) + DEVNET_PROPOSE_TTL_MS + SLOT_MS;
      expect(applyAfter).toBeLessThanOrEqual(latest);
      expect(applyAfter).toBe(until);
      expect((applyAfter - from) % SLOT_MS).toBe(0);
      expect(until - from).toBeLessThan(60_000);

      const { current, next } = await settingsAt(d.accountSettings.scriptHash);
      expect([walletConfigFromJson(current), next]).toEqual([freezeConfig(), null]);
      await expect(
        buildPay(ctx, d, order(vendors[0]!, ONE_ADA), await payOptions()),
      ).rejects.toThrow(/cannot sign for the account alone/);
    }, 600_000);

    it("rotates the hot key: the old key is rejected, the new one pays", async () => {
      const d = keys;
      const frozen = await settingsAt(d.accountSettings.scriptHash);
      expect(walletConfigFromJson(frozen.current)).toEqual(freezeConfig());
      const config = { members: [rotated.keyHash], threshold: 1 };
      await proposeAndApply(
        governor,
        () => proposeAccountConfig(governing, d, config),
        () => applyAccountConfig(governing, d),
      );
      const { current, next } = await settingsAt(d.accountSettings.scriptHash);
      expect([walletConfigFromJson(current), next]).toEqual([config, null]);

      const payment = order(vendors[1]!, 2n * ONE_ADA);
      await expect(buildPay(ctx, d, payment, await payOptions())).rejects.toThrow(
        /cannot sign for the account alone/,
      );
      const { walletUtxo } = await fetchAccountState(ctx, d);
      const { tx, txHash } = await pay({ ...d, hotKey: rotated.keyHash }, payment, rotated);
      expect(spentInputs(tx.unsignedTx)).toEqual([walletUtxo.input]);
      const outputs = await provider.fetchUTxOs(txHash);
      expect(outputs.map((u) => [u.output.address, lovelaceOf(u)])).toContainEqual([
        vendors[1],
        2n * ONE_ADA,
      ]);
    }, 600_000);

    it("applies a new policy config: a removed payee is rejected, spent is kept", async () => {
      const d = policies;
      const policyId = d.policySettings.scriptHash;
      await pay(d, order(vendors[1]!, 5n * ONE_ADA));
      const before = await fetchAccountState(ctx, d);
      expect(spentAda(before.state)).toBeGreaterThan(0n);
      const launched = await settingsUtxoOf(policyId);

      const changed: PolicyConfig = {
        ...original,
        budgets: ada(900n * ONE_ADA),
        payees: [vendors[0]!, ...newPayees],
      };
      const change = await proposeAndApply(
        governor,
        async () => {
          const proposal = await proposePolicy(governing, d, changed);
          const tx = proposal.unsignedTx;
          expect([attachedScripts(tx), referenceInputs(tx)]).toEqual([0, 1]);
          return proposal;
        },
        async () => {
          const pending = await settingsUtxoOf(policyId);
          expect(lovelaceOf(pending)).toBeGreaterThan(lovelaceOf(launched));
          const { current, next } = settingsDatumFromCbor(pending.output.plutusData!);
          expect([current, policyConfigFromJson(next!, 0)]).toEqual([
            settingsDatumFromCbor(launched.output.plutusData!).current,
            changed,
          ]);
          return applyPolicy(governing, d);
        },
      );
      expect([attachedScripts(change.applying), referenceInputs(change.applying)]).toEqual([0, 1]);
      const { current, next } = await settingsAt(policyId);
      expect([policyConfigFromJson(current, 0), next]).toEqual([changed, null]);

      const after = await fetchAccountState(ctx, d);
      expect(after.walletUtxo.input).toEqual(before.walletUtxo.input);
      expect(after.state).toEqual(before.state);
      await expect(
        buildPay(ctx, d, order(vendors[1]!, ONE_ADA), await payOptions()),
      ).rejects.toThrow(/not one of the policy's payees/);

      const paid = 3n * ONE_ADA;
      const { tx } = await pay(d, order(newPayees[0]!, paid));
      const { state } = await fetchAccountState(ctx, d);
      expect(spentAda(state)).toBe(
        spentAda(before.state) + paid + feeForCap(paid, FEE_BPS) + tx.fee,
      );
    }, 600_000);

    it("rejects an invalid policy config at propose time, which proposePolicy names first", async () => {
      const d = policies;
      const policyId = d.policySettings.scriptHash;
      const before = await settingsAt(policyId);
      const current = policyConfigFromJson(before.current, 0);
      const duplicatedPayee = { ...current, payees: [current.payees[0]!, current.payees[0]!] };
      const capBelowFee = { ...current, budgets: ada(current.maxTxFee - 1n) };

      for (const config of [duplicatedPayee, capBelowFee]) {
        await expect(proposePolicy(governing, d, config)).rejects.toBeInstanceOf(ConfigInvalidError);
        vi.mocked(configProblems).mockReturnValueOnce([]);
        await expect(proposePolicy(governing, d, config)).rejects.toMatchObject({
          code: "EVALUATION_FAILED",
          part: "spend",
          message: expect.stringContaining(policyId),
        });
      }
      expect(await settingsAt(policyId)).toEqual(before);
    }, 120_000);
  });

  describe("budget_policy instance changes", () => {
    const WEEK = 7 * DAY;
    const NEW_FEE_BPS = 30;
    const hotConfig = () => ({ members: [hot.keyHash], threshold: 1 });

    let owner: { wallet: MeshWallet; address: string };
    let owning: TxContext;
    let outsider: MeshWallet;
    let d: AccountDeployment;

    const budgetHash = (deployment: AccountDeployment) =>
      scriptHash(budgetPolicyScript(deployment.budgetParams));

    const registered = (hash: string) =>
      isRegistered(ctx, serializeRewardAddress(hash, true, 0));

    async function netLovelaceTo(address: string, txHex: string): Promise<bigint> {
      const received = core
        .deserializeTx(txHex)
        .body()
        .outputs()
        .filter((out) => out.address().toBech32() === address)
        .reduce((sum, out) => sum + out.amount().coin(), 0n);
      let spent = 0n;
      for (const { txHash, outputIndex } of spentInputs(txHex)) {
        const [created] = await provider.fetchUTxOs(txHash, outputIndex);
        if (created!.output.address === address) spent += lovelaceOf(created!);
      }
      return received - spent;
    }

    async function publishInstance(changes: InstanceChanges) {
      const built = await publishInstanceTx(owning, d, changes);
      await submit(await signInTurn(built!.tx, [owner.wallet]));
      expect(await publishInstanceTx(owning, d, changes)).toBeNull();
    }

    async function swapLanded(next: AccountDeployment, walletBefore: UTxO) {
      const { walletUtxo, state } = await fetchAccountState(ctx, next);
      expect(state).toEqual(EMPTY_STATE);
      expect(valueOf(walletUtxo)).toEqual(valueOf(walletBefore));
      const datum = walletDatumFromCbor(walletUtxo.output.plutusData!);
      expect(datum.spenders.map((s) => s.scriptHash)).toEqual([budgetHash(next)]);
      expect(datum.depositors).toEqual(
        walletDatumFromCbor(walletBefore.output.plutusData!).depositors,
      );
      const [published] = await fetchReferenceUtxos(ctx, [next.refs.budgetPolicy!]);
      expect(published!.output.address).toBe(next.refAddress);
      expect(published!.output.scriptHash).toBe(budgetHash(next));
    }

    beforeAll(async () => {
      const funded = await freshWallet(provider, ["10", "10", "10", "10", "1000"]);
      owner = funded;
      owning = { provider, network: ctx.network, payer: funded.wallet };
      outsider = (await freshWallet(provider, ["10"])).wallet;
      const config = policy(1_000n * ONE_ADA, vendors);
      d = await createAccount(account(config, ada(60n * ONE_ADA)), owning);
    }, 600_000);

    it("refuses to swap policies on an unfrozen account", async () => {
      const { current } = await settingsAt(d.accountSettings.scriptHash);
      expect(walletConfigFromJson(current)).toEqual(hotConfig());
      const references = await provider.fetchAddressUTxOs(d.refAddress);

      await expect(buildSwapPolicy(owning, d, { interval: WEEK })).rejects.toThrow(
        /not frozen/,
      );
      expect(await provider.fetchAddressUTxOs(d.refAddress)).toEqual(references);
    }, 120_000);

    it("changes the interval by swapping policy instances while frozen", async () => {
      expect(d.budgetParams.interval).toBe(DAY);
      await proposeAndApply(
        owner.wallet,
        () => proposeAccountConfig(owning, d, freezeConfig()),
        () => applyAccountConfig(owning, d),
      );
      const { current } = await settingsAt(d.accountSettings.scriptHash);
      expect(walletConfigFromJson(current)).toEqual(freezeConfig());
      const { walletUtxo } = await fetchAccountState(ctx, d);
      const original = structuredClone(d);

      await expect(buildSwapPolicy(owning, d, { interval: WEEK })).rejects.toBeInstanceOf(
        InstanceNotPublishedError,
      );
      await publishInstance({ interval: WEEK });
      const { unsignedTx, next } = await buildSwapPolicy(owning, d, { interval: WEEK });
      expect(d).toEqual(original);
      expect(next.budgetParams).toEqual({ ...d.budgetParams, interval: WEEK });
      expect([attachedScripts(unsignedTx), referenceInputs(unsignedTx)]).toEqual([0, 3]);
      expect(certificatesOf(unsignedTx)).toEqual([
        ["UnRegistrationCertificate", budgetHash(d)],
        ["RegistrationCertificate", budgetHash(next)],
      ]);
      expect(spentInputs(unsignedTx)).toContainEqual(walletUtxo.input);

      await submit(await signInTurn(unsignedTx, signersOf(unsignedTx, owner.wallet)));
      await swapLanded(next, walletUtxo);
      expect([await registered(budgetHash(d)), await registered(budgetHash(next))]).toEqual([
        false,
        true,
      ]);
      d = next;
    }, 300_000);

    it("recovers when someone pre-registers the new policy credential", async () => {
      const { current } = await settingsAt(d.accountSettings.scriptHash);
      expect(walletConfigFromJson(current)).toEqual(freezeConfig());
      expect(d.budgetParams.interval).toBe(WEEK);
      const { walletUtxo } = await fetchAccountState(ctx, d);

      const changes = { feeBps: NEW_FEE_BPS };
      const target = scriptHash(budgetPolicyScript({ ...d.budgetParams, ...changes }));
      expect(await registered(target)).toBe(false);
      const squat = await new TxBuilder({ network: ctx.network, provider }).build(
        [certificate.legacyStakeRegistration({ stake: serializeRewardAddress(target, true, 0) })],
        { payer: outsider },
      );
      expect(certificatesOf(squat.tx)).toEqual([["StakeRegistrationCertificate", target]]);
      await submit(await signInTurn(squat.tx, [outsider]));
      expect(await registered(target)).toBe(true);

      await publishInstance(changes);
      const { unsignedTx, next } = await buildSwapPolicy(owning, d, changes);
      expect(budgetHash(next)).toBe(target);
      expect(attachedScripts(unsignedTx)).toBe(0);
      expect(certificatesOf(unsignedTx)).toEqual([
        ["UnRegistrationCertificate", budgetHash(d)],
        ["UnRegistrationCertificate", target],
        ["RegistrationCertificate", target],
      ]);
      const fee = BigInt(core.deserializeTx(unsignedTx).body().fee());
      const refunded = BigInt(params.keyDeposit);
      expect(await netLovelaceTo(owner.address, unsignedTx)).toBe(refunded - fee);
      await submit(await signInTurn(unsignedTx, signersOf(unsignedTx, owner.wallet)));
      await swapLanded(next, walletUtxo);
      expect([await registered(budgetHash(d)), await registered(target)]).toEqual([false, true]);
      d = next;

      await proposeAndApply(
        owner.wallet,
        () => proposeAccountConfig(owning, d, hotConfig()),
        () => applyAccountConfig(owning, d),
      );
      const paid = 4n * ONE_ADA;
      const { tx } = await pay(d, [vendorPayment(vendors[0]!, paid)]);
      const { state } = await fetchAccountState(ctx, d);
      expect(state.period).toBe(periodEnd(tx.plan.validFrom, WEEK));
      expect(state.spent).toEqual(ada(paid + feeForCap(paid, NEW_FEE_BPS) + tx.fee));
    }, 600_000);

    it("fails with StaleAccountError when the wallet UTxO changed after building", async () => {
      const { current } = await settingsAt(d.accountSettings.scriptHash);
      expect(walletConfigFromJson(current)).toEqual(hotConfig());
      const { walletUtxo } = await fetchAccountState(ctx, d);
      const [close] = await buildClose(owning, d);
      expect(spentInputs(close!)).toContainEqual(walletUtxo.input);
      const signed = await signInTurn(close!, signersOf(close!, owner.wallet));

      await pay(d, [vendorPayment(vendors[0]!, ONE_ADA)]);
      const error = await submitAccountTx(owning, signed).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StaleAccountError);
      expect((error as StaleAccountError).spent).toEqual([walletUtxo.input]);

      const after = await fetchAccountState(ctx, d);
      expect(after.walletUtxo.input).not.toEqual(walletUtxo.input);
      expect(await settingsUtxosOf(d)).toHaveLength(2);
    }, 600_000);

    it("migrates the account to a new quorum in one transaction", async () => {
      expect(d.retiredRefs).toHaveLength(2);
      const newcomer = await freshWallet(provider, []);
      const mover = await freshWallet(provider, ["10", "10", "10", "500"]);
      const moving: TxContext = { provider, network: ctx.network, payer: mover.wallet };
      const newQuorum: Quorum = {
        members: [quorum.members[1]!, quorum.members[2]!, newcomer.keyHash],
        threshold: 2,
      };
      const newSigners = [members[1]!, newcomer.wallet];
      const input = { ...account(policy(1_000n * ONE_ADA, vendors), []), quorum: newQuorum };
      const next = await planAccount(moving, input);
      for (const tx of await prepareMigrationTxs(moving, next, input)) {
        await submit(await signInTurn(tx, signersOf(tx, mover.wallet, newSigners)));
      }
      expect(await fetchAccountState(ctx, next).catch(() => undefined)).toBeUndefined();

      const { walletUtxo } = await fetchAccountState(ctx, d);
      const migration = await buildMigrate(moving, d, next);
      expect(attachedScripts(migration)).toBe(0);
      expect(spentInputs(migration)).toEqual(
        expect.arrayContaining([walletUtxo.input, next.wallet.seed]),
      );
      const [oldBudget, oldDeposit] = delegatedOf(d);
      const [newBudget, newDeposit] = delegatedOf(next);
      expect(certificatesOf(migration)).toEqual([
        ["UnRegistrationCertificate", oldBudget],
        ["UnRegistrationCertificate", oldDeposit],
        ["RegistrationCertificate", newBudget],
        ["RegistrationCertificate", newDeposit],
      ]);
      const bothQuorums = [members[0]!, ...newSigners];
      const signers = signersOf(migration, mover.wallet, bothQuorums);
      await submitToAccount(await signInTurn(migration, signers));

      const oldNft = d.wallet.scriptHash + d.wallet.tokenName;
      const newNft = next.wallet.scriptHash + next.wallet.tokenName;
      const moved = await fetchAccountState(ctx, next);
      const { [oldNft]: burned, ...kept } = valueOf(walletUtxo);
      expect(burned).toBe("1");
      expect(valueOf(moved.walletUtxo)).toEqual({ ...kept, [newNft]: "1" });
      expect(moved.state).toEqual(EMPTY_STATE);
      expect(walletDatumFromCbor(moved.walletUtxo.output.plutusData!).depositors).toEqual([
        { scriptHash: newDeposit, data: { int: 0n } },
      ]);
      expect(deserializeAddress(next.wallet.address)).toMatchObject({
        scriptHash: next.wallet.scriptHash,
        stakeScriptCredentialHash: allQuorumScript(newQuorum).hash,
      });
      expect(await provider.fetchAddressUTxOs(d.wallet.address, oldNft)).toEqual([]);
      const registrations = [oldBudget!, oldDeposit!, newBudget!, newDeposit!].map(registeredHash);
      expect(await Promise.all(registrations)).toEqual([false, false, true, true]);
      const paid = 2n * ONE_ADA;
      const { txHash } = await pay(next, [vendorPayment(vendors[0]!, paid)]);
      const outputs = await provider.fetchUTxOs(txHash);
      expect(outputs.map((u) => [u.output.address, lovelaceOf(u)])).toContainEqual([
        vendors[0],
        paid,
      ]);

      const settings = await settingsUtxosOf(d);
      const stored = await storedReferences(d);
      expect([settings.length, stored.own.length]).toEqual([2, 7]);
      await expect(buildClose(owning, d)).rejects.toThrow(/\{ walletGone: true \}/);
      const squat = await new TxBuilder({ network: ctx.network, provider }).build(
        [
          certificate.legacyStakeRegistration({
            stake: serializeRewardAddress(oldDeposit!, true, 0),
          }),
        ],
        { payer: outsider },
      );
      await submit(await signInTurn(squat.tx, [outsider]));
      expect(await registeredHash(oldDeposit!)).toBe(true);

      const home = quorumAddress(quorum, 0);
      const before = await holdings(home);
      const leftovers = await buildClose(owning, d, { walletGone: true });
      expect(leftovers).toHaveLength(2);
      expect(leftovers.map(attachedScripts)).toEqual([0, 0]);
      expect(certificatesOf(leftovers[0]!)).toEqual([]);
      for (const tx of leftovers) {
        await submitToAccount(await signInTurn(tx, signersOf(tx, owner.wallet)));
      }
      expect(await gainedBy(home, before)).toEqual(
        totalValue([...settings, ...stored.own], settingsNfts(d)),
      );
      expect(await settingsUtxosOf(d)).toEqual([]);
      expect((await storedReferences(d)).own).toEqual([]);
    }, 600_000);
  });
});
