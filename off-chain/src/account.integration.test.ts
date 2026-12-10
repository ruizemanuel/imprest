import { SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";
import {
  CachedFetcher,
  certificate,
  core,
  deserializeAddress,
  type MeshWallet,
  type NativeScript,
  type Protocol,
  resolveNativeScriptHash,
  serializeNativeScript,
  serializeRewardAddress,
  TxBuilder,
  type TxInput,
  type UTxO,
  type YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  type AccountDeployment,
  buildPay,
  createAccountTxs,
  type CreateAccountInput,
  fetchAccountState,
  planAccount,
} from "./account.js";
import { feeForCap, type Payment } from "./accounting.js";
import { isRegistered, type TxContext } from "./chain.js";
import {
  type AssetAmount,
  type PolicyConfig,
  policyConfigFromJson,
  type PolicyState,
  settingsDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";
import { allQuorumScript, type Quorum, signInTurn } from "./quorum.js";
import { fetchReferenceUtxos } from "./store.js";
import {
  canRunDevnet,
  devnetNetwork,
  devnetPayTime,
  devnetProvider,
  freshWallet,
  waitTx,
} from "./testing/devnet.js";
import { ADA } from "./testing/fixture.js";
import { minFee } from "./txbuild.js";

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
  function signersOf(txHex: string): MeshWallet[] {
    const scripts = core.deserializeTx(txHex).witnessSet().nativeScripts();
    return (scripts?.values().length ?? 0) > 0 ? [payer, members[0]!, members[1]!] : [payer];
  }

  async function createAccount(input: CreateAccountInput): Promise<AccountDeployment> {
    const d = await planAccount(ctx, input);
    for (const tx of await createAccountTxs(ctx, d, input)) {
      await submit(await signInTurn(tx, signersOf(tx)));
    }
    return d;
  }

  async function payOptions() {
    const [collateral] = await provider.fetchAddressUTxOs(hot.address);
    return { collateral: collateral!, now: await devnetPayTime(provider, DAY) };
  }

  async function pay(d: AccountDeployment, payments: Payment[]) {
    const tx = await buildPay(ctx, d, payments, await payOptions());
    const txHash = await submit(await signInTurn(tx.unsignedTx, [hot.wallet]));
    return { tx, txHash };
  }

  async function settingsAt(policyId: string) {
    const address = core.scriptHashToBech32(policyId, undefined, 0);
    const [utxo] = await provider.fetchAddressUTxOs(address, policyId + SETTINGS_TOKEN_NAME);
    return settingsDatumFromCbor(utxo!.output.plutusData!);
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
    const refs = await fetchReferenceUtxos(ctx, Object.values(d.refs));
    expect(refs).toHaveLength(5);
    expect(refs.every((u) => u.output.address === d.refAddress)).toBe(true);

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
});
