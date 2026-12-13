import {
  CachedFetcher,
  core,
  mint,
  type MeshWallet,
  type NativeScript,
  output,
  resolveNativeScriptHash,
  TxBuilder,
  type TxWallet,
  type YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  type AccountDeployment,
  amountsOf,
  buildPay,
  createAccountTxs,
  type CreateAccountInput,
  fetchAccountState,
  planAccount,
} from "./account.js";
import { feeForCap } from "./accounting.js";
import type { TxContext } from "./chain.js";
import type { AssetAmount, AssetClass, PolicyConfig } from "./data.js";
import { accountFromJson, accountToJson } from "./deployment.js";
import { proposeAccountConfig, proposePolicy } from "./governance.js";
import { type Quorum, signInTurn } from "./quorum.js";
import { readAccount } from "./status.js";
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
const FEE_BPS = 20;
const TOKEN_NAME = "50415952";

const ada = (lovelace: bigint): AssetAmount => ({ asset: ADA, amount: lovelace });

const heldBy = (amounts: AssetAmount[]): Record<string, bigint> =>
  Object.fromEntries(
    amounts.map(({ asset, amount }) => [
      asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName,
      amount,
    ]),
  );

(canRunDevnet ? describe : describe.skip)("the status of an account on a Yaci devnet", () => {
  let provider: YaciProvider;
  let ctx: TxContext;
  let payer: MeshWallet;
  let members: MeshWallet[];
  let quorum: Quorum;
  let hot: { wallet: MeshWallet; address: string; keyHash: string };
  let successor: { keyHash: string };
  let vendor: string;
  let feeAddress: string;
  let token: AssetClass;

  async function submit(signedTx: string): Promise<void> {
    await waitTx(provider, await provider.submitTx(signedTx));
    CachedFetcher.wrap(provider).clearVolatile();
  }

  // A witness the builder did not count raises the minimum fee above the one paid.
  function signersOf(txHex: string): TxWallet[] {
    const scripts = core.deserializeTx(txHex).witnessSet().nativeScripts();
    return (scripts?.values().length ?? 0) > 0 ? [payer, members[0]!, members[1]!] : [payer];
  }

  async function mintTokenTo(address: string): Promise<AssetClass> {
    const minter = await freshWallet(provider, ["60"]);
    const script: NativeScript = { type: "sig", keyHash: minter.keyHash };
    const policyId = resolveNativeScriptHash(script);
    const supply = 1_000_000n;
    const built = await new TxBuilder({ network: ctx.network, provider }).build(
      [
        mint.native({ script, assets: { [TOKEN_NAME]: supply } }),
        output({ address, value: { lovelace: 50n * ONE_ADA, [policyId + TOKEN_NAME]: supply } }),
      ],
      { payer: minter.wallet },
    );
    await waitTx(provider, await signAndSubmit(built));
    CachedFetcher.wrap(provider).clearVolatile();
    return { policyId, assetName: TOKEN_NAME };
  }

  async function createAccount(input: CreateAccountInput): Promise<AccountDeployment> {
    const d = await planAccount(ctx, input);
    for (const tx of await createAccountTxs(ctx, d, input)) {
      await submit(await signInTurn(tx, signersOf(tx)));
    }
    return d;
  }

  beforeAll(async () => {
    provider = devnetProvider();
    const funded = await freshWallet(provider, ["10", "10", "10", "10", "10", "10", "5000"]);
    payer = funded.wallet;
    const signers = [];
    for (let i = 0; i < 3; i++) signers.push(await freshWallet(provider, []));
    members = signers.map((s) => s.wallet);
    quorum = { members: signers.map((s) => s.keyHash), threshold: 2 };
    hot = await freshWallet(provider, ["10"]);
    successor = await freshWallet(provider, []);
    vendor = (await freshWallet(provider, [])).address;
    feeAddress = (await freshWallet(provider, [])).address;
    ctx = { provider, network: await devnetNetwork(provider), payer };
    token = await mintTokenTo(funded.address);
  }, 300_000);

  it("reports balance, remaining budget, owed fee and pending changes", async () => {
    const config: PolicyConfig = {
      budgets: [ada(1_000n * ONE_ADA), { asset: token, amount: 1_000_000n }],
      payees: [vendor],
      payroll: {
        employees: [],
        minDuration: DAY,
        maxDuration: 31 * DAY,
        startMargin: 3_600_000,
        recoveryGrace: 30 * DAY,
      },
      maxTxFee: 2n * ONE_ADA,
      funders: [],
    };
    const created = await createAccount({
      quorum,
      hotKey: hot.keyHash,
      config,
      interval: DAY,
      feeBps: FEE_BPS,
      feeAddress,
      settleThresholds: [ada(100n * ONE_ADA), { asset: token, amount: 1_000_000n }],
      settleMinLovelace: 2n * ONE_ADA,
      initialFunds: [ada(100n * ONE_ADA), { asset: token, amount: 100_000n }],
    });
    const d = accountFromJson(accountToJson(created));
    expect(d).toEqual(created);

    const idle = await readAccount(ctx, d);
    expect(idle.remaining).toEqual(config.budgets);
    expect(idle.owedWhole).toEqual([]);

    const [collateral] = await provider.fetchAddressUTxOs(hot.address);
    const paid = await buildPay(
      ctx,
      d,
      [
        {
          kind: "vendor",
          address: vendor,
          assets: [ada(10n * ONE_ADA), { asset: token, amount: 50_000n }],
        },
      ],
      { collateral: collateral!, now: await devnetPayTime(provider, DAY) },
    );
    await submit(await signInTurn(paid.unsignedTx, [hot.wallet]));

    const accountConfig = { members: [hot.keyHash, successor.keyHash], threshold: 1 };
    const accountProposal = await proposeAccountConfig(ctx, d, accountConfig);
    await submit(await signInTurn(accountProposal.unsignedTx, [payer, members[0]!, members[1]!]));
    const lowered: PolicyConfig = { ...config, budgets: [ada(900n * ONE_ADA), config.budgets[1]!] };
    const policyProposal = await proposePolicy(ctx, d, lowered);
    await submit(await signInTurn(policyProposal.unsignedTx, [payer, members[0]!, members[1]!]));

    const adaCharge = 10n * ONE_ADA + feeForCap(10n * ONE_ADA, FEE_BPS) + paid.fee;
    const tokenCharge = 50_000n + feeForCap(50_000n, FEE_BPS);
    const status = await readAccount(ctx, d, paid.plan.validFrom);

    const { walletUtxo } = await fetchAccountState(ctx, d);
    expect(status.walletUtxo).toEqual(walletUtxo);
    expect(status.balance).toEqual(amountsOf(walletUtxo));
    expect(heldBy(status.balance)).toEqual({
      lovelace: 90n * ONE_ADA - paid.fee,
      [token.policyId + token.assetName]: 50_000n,
      [d.wallet.scriptHash + d.wallet.tokenName]: 1n,
    });
    expect(status.state).toEqual(paid.plan.nextState);
    expect(status.state.spent).toEqual([ada(adaCharge), { asset: token, amount: tokenCharge }]);
    expect(status.config).toEqual(config);
    expect(status.walletConfig).toEqual({ members: [hot.keyHash], threshold: 1 });
    expect(status.frozen).toBe(false);
    expect(status.remaining).toEqual([
      ada(1_000n * ONE_ADA - adaCharge),
      { asset: token, amount: 1_000_000n - tokenCharge },
    ]);
    expect(status.remaining).toEqual(paid.plan.remaining);
    expect(status.owedWhole).toEqual([ada(20_000n), { asset: token, amount: 100n }]);
    expect(status.pendingAccountConfig).toEqual({
      value: accountConfig,
      applyAfter: accountProposal.applyAfter,
    });
    expect(status.pendingPolicy).toEqual({ value: lowered, applyAfter: policyProposal.applyAfter });

    const periodEnd = paid.plan.period;
    const remainingAt = async (now: number) => (await readAccount(ctx, d, now)).remaining;
    expect(await remainingAt(periodEnd - 1)).toEqual(status.remaining);
    expect(await remainingAt(periodEnd)).toEqual(config.budgets);
    expect(await remainingAt(periodEnd + 3 * DAY)).toEqual(config.budgets);
  }, 900_000);
});
