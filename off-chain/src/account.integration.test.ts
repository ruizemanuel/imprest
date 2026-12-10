import {
  CachedFetcher,
  core,
  type MeshWallet,
  type Protocol,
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
import { chainTime, type TxContext } from "./chain.js";
import type { AssetAmount, PolicyConfig, PolicyState } from "./data.js";
import { type Quorum, signInTurn } from "./quorum.js";
import { fetchReferenceUtxos } from "./store.js";
import {
  canRunDevnet,
  DEVNET_PAY_BACKDATE_MS,
  devnetNetwork,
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

  async function pay(d: AccountDeployment, payments: Payment[]) {
    const [collateral] = await provider.fetchAddressUTxOs(hot.address);
    const now = (await chainTime(provider)) - DEVNET_PAY_BACKDATE_MS;
    const tx = await buildPay(ctx, d, payments, { collateral: collateral!, now });
    const txHash = await submit(await signInTurn(tx.unsignedTx, [hot.wallet]));
    return { tx, txHash };
  }

  beforeAll(async () => {
    provider = devnetProvider();
    payer = (await freshWallet(provider, ["10", "10", "10", "10", "10", "10", "5000"])).wallet;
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
    const d = await createAccount(account(policy(1_000n * ONE_ADA, vendors), ada(100n * ONE_ADA)));
    const refs = await fetchReferenceUtxos(ctx, Object.values(d.refs));
    expect(refs).toHaveLength(5);
    expect(refs.every((u) => u.output.address === d.refAddress)).toBe(true);

    const hotBefore = await provider.fetchAddressUTxOs(hot.address);
    const { walletUtxo } = await fetchAccountState(ctx, d);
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
  }, 300_000);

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
  }, 300_000);
});
