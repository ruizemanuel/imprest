import {
  CachedFetcher,
  core,
  type MeshWallet,
  mint,
  type NativeScript,
  output,
  resolveNativeScriptHash,
  TxBuilder,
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
import {
  type AttackContext,
  type AttackId,
  type AttackOutcome,
  ATTACKS,
  attackAvailable,
  leftInPlace,
  runAttack,
  runPayAs,
} from "./attacks.js";
import type { TxContext } from "./chain.js";
import { pickCollateral } from "./cip30.js";
import type { AssetAmount, AssetClass, PolicyConfig, PolicyState } from "./data.js";
import { applyAccountConfig, proposeAccountConfig } from "./governance.js";
import { waitUntil } from "./node.js";
import { type Quorum, signInTurn } from "./quorum.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash } from "./scripts.js";
import { readAccount } from "./status.js";
import { cip30Of } from "./testing/cip30.js";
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
const RANGE_MS = 600_000;
const NODE_TAGS: Record<string, string> = { spend: "SPEND", withdraw: "REWARD", mint: "MINT" };

type Holder = {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
  utxos: UTxO[];
};

const ada = (lovelace: bigint): AssetAmount[] => [{ asset: ADA, amount: lovelace }];

const refOf = ({ input }: UTxO) => `${input.txHash}#${input.outputIndex}`;

// Mesh's YaciProvider.evaluateTx rejects Ogmios' `withdraw:` redeemer key, so the
// devnet evaluates through the indexer's endpoint, as a Blockfrost provider does.
function evaluatingAtNode(provider: YaciProvider): YaciProvider {
  return Object.assign(Object.create(provider) as YaciProvider, {
    evaluateTx: async (tx: string) =>
      Object.entries(await evaluateAtNode(tx)).map(([key, { memory, steps }]) => {
        const [tag = "", index = "0"] = key.split(":");
        return { tag: NODE_TAGS[tag], index: Number(index), budget: { mem: memory, steps } };
      }),
  });
}

(canRunDevnet ? describe : describe.skip)(
  "attacks from a published hot key on a Yaci devnet",
  () => {
    let provider: YaciProvider;
    let ctx: TxContext;
    let attack: AttackContext;
    let payer: MeshWallet;
    let members: MeshWallet[];
    let quorum: Quorum;
    let d: AccountDeployment;
    let token: AssetClass;
    let vendors: string[];
    let employee: Holder;
    let funder: Holder;
    let stranger: Holder;
    let browserVisitor: Holder;
    let hot: Holder;
    let retired: Holder;
    let walletUtxo: UTxO;
    let state: PolicyState;
    let budgetHash: string;
    let depositHash: string;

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

    const now = () => devnetPayTime(provider, DAY);

    async function tried(id: AttackId, context: AttackContext = attack): Promise<AttackOutcome> {
      return runAttack(context, id, { now: await now() });
    }

    const refusedBy = (hash: string, purpose: string) => ({
      rejected: true,
      walletUtxo: walletUtxo.input,
      script: { hash, purpose },
    });

    const budgetPolicyRewarding = () => refusedBy(budgetHash, "RewardingScript");

    beforeAll(async () => {
      provider = devnetProvider();
      const funded = await freshWallet(provider, ["10", "10", "10", "10", "10", "10", "5000"]);
      payer = funded.wallet;
      const signers = [];
      for (let i = 0; i < 3; i++) signers.push(await freshWallet(provider, []));
      members = signers.map((s) => s.wallet);
      quorum = { members: signers.map((s) => s.keyHash), threshold: 2 };
      ctx = { provider, network: await devnetNetwork(provider), payer };

      vendors = [];
      for (let i = 0; i < 2; i++) vendors.push((await freshWallet(provider, [])).address);
      const feeAddress = (await freshWallet(provider, [])).address;
      employee = await holder([]);
      funder = await holder(["30", "30"]);
      stranger = await holder(["20", "20"]);
      browserVisitor = await holder(["20", "20"]);
      const original = await holder(["10"]);
      const rotatedTo = await holder([]);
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
          { collateral: original.utxos[0]!, now: await now() },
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

      hot = rotatedTo;
      retired = original;
      attack = {
        provider: evaluatingAtNode(provider),
        network: ctx.network,
        d: { ...d, hotKey: hot.keyHash },
        hotKey: hot.wallet,
        visitor: stranger.wallet,
        collateral: pickCollateral(stranger.utxos),
      };
      ({ walletUtxo, state } = await fetchAccountState(ctx, d));
      budgetHash = scriptHash(budgetPolicyScript(d.budgetParams));
      depositHash = scriptHash(fundedDepositScript(d.depositParams));
    }, 900_000);

    it("budget_policy rejects a payment to an address outside the payees", async () => {
      expect(await tried("unlisted-payee")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("budget_policy rejects a payment that takes the period's ADA one lovelace past its cap", async () => {
      expect(await tried("over-cap")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("budget_policy rejects a second input next to the wallet's, even when every output is an allowed payment", async () => {
      expect(await tried("extra-input")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("budget_policy rejects a spend that pays nothing and only burns a fee", async () => {
      expect(await tried("empty-spend")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("budget_policy rejects a payroll vesting that starts in the year 2100", async () => {
      expect(await tried("payroll-far-future")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("budget_policy rejects a payroll vesting whose locker is the hot key, not the quorum", async () => {
      expect(await tried("payroll-wrong-locker")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("budget_policy rejects a payment that leaves out the settlement it makes due", async () => {
      expect(await tried("skipped-settlement")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("the smart wallet rejects a payment signed with the hot key the quorum rotated out", async () => {
      expect(await runPayAs(attack, retired.wallet, { now: await now() })).toMatchObject(
        refusedBy(d.wallet.scriptHash, "SpendingScript"),
      );
    }, 600_000);

    it("budget_policy rejects a Sweep forged by the hot key that also spends the wallet, through a zero-balance withdrawal", async () => {
      expect(await tried("forged-sweep")).toMatchObject(budgetPolicyRewarding());
    }, 600_000);

    it("funded_deposit rejects a deposit signed by someone who is not a funder", async () => {
      expect(await tried("deposit-not-funder")).toMatchObject(
        refusedBy(depositHash, "RewardingScript"),
      );
    }, 300_000);

    it("rejects every attack in the catalog when a CIP-30 visitor puts up the collateral, and leaves the wallet UTxO where it was", async () => {
      const api = cip30Of(browserVisitor.wallet);
      const visitor: AttackContext = {
        ...attack,
        visitor: api,
        collateral: pickCollateral(browserVisitor.utxos),
      };
      const at = await now();
      const status = await readAccount(ctx, d, at);
      const offered = ATTACKS.filter(({ id }) => attackAvailable(id, status, attack.d, at));
      expect(offered.map(({ id }) => id)).toEqual(ATTACKS.map(({ id }) => id));
      for (const { id, rejectedBy } of offered) {
        const outcome = await tried(id, visitor);
        expect([id, outcome.rejected && outcome.script.name]).toEqual([id, rejectedBy]);
        expect(outcome).toMatchObject({ walletUtxo: walletUtxo.input });
      }
      expect(await leftInPlace(provider, d, visitor.collateral, walletUtxo.input)).toEqual({
        wallet: true,
        collateral: true,
      });
    }, 900_000);

    it("leaves the wallet UTxO and every attacker's collateral where they were", async () => {
      CachedFetcher.wrap(provider).clearVolatile();
      const after = await fetchAccountState(ctx, d);
      expect(after.walletUtxo).toEqual(walletUtxo);
      expect(after.state).toEqual(state);
      for (const attacker of [hot, retired, stranger, browserVisitor]) {
        const unspent = (await provider.fetchAddressUTxOs(attacker.address)).map(refOf);
        expect([...unspent].sort()).toEqual(attacker.utxos.map(refOf).sort());
      }
    }, 120_000);
  },
);
