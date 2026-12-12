import {
  applyParts,
  applyRedeemer,
  assertValidBundle,
  burnRedeemer,
  cancelParts,
  cancelRedeemer,
  claimParts,
  claimRedeemer,
  closeParts,
  closeRedeemer,
  type Credential,
  mintRedeemer,
  proposalTiming,
  proposeParts,
  proposeRedeemer,
  requiredRemainder,
  SETTINGS_TOKEN_NAME,
  type SettingsParams,
  settingsDatumToData,
  settingsScript,
  smartWalletScript,
  sortVestingBundle,
  vestedQuantity,
  type VestingDatum,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
  type WalletConfig,
  walletBurnRedeemer,
  walletCloseParts,
  walletCloseRedeemer,
  walletConfigToData,
  type WalletDatum,
  walletDatumToData,
  walletDepositParts,
  walletDepositRedeemer,
  walletMintRedeemer,
  walletSpendRedeemer,
  walletUpdatePermissionsParts,
  walletUpdatePermissionsRedeemer,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  certificate,
  core,
  type Data,
  guard,
  mConStr0,
  mConStr1,
  minCoin,
  mint,
  networkConfig,
  output,
  type OutputPart,
  type PartEntry,
  type PlutusScript,
  type Protocol,
  referenceInput,
  serializeData,
  serializeRewardAddress,
  spend,
  TxBuilder,
  type TxInput,
  type TxPart,
  type TxWallet,
  type Utxo,
  type UTxO,
  type UtxoInput,
  validity,
  withdrawal,
} from "@meshsdk/core";

import { type Payment, planSpend, type SpendPlan } from "./accounting.js";
import {
  chainTime,
  isRegistered,
  proposeTtlMs,
  rewardBalance,
  rewardBalances,
  SLOT_MS,
  type TxContext,
} from "./chain.js";
import { ConfigInvalidError, configProblems, isFrozen } from "./checks.js";
import {
  type AssetAmount,
  type AssetClass,
  type BudgetParams,
  canonicalAmounts,
  dataFromJson,
  type DepositParams,
  EMPTY_STATE,
  HASH_HEX,
  type PayrollRules,
  type PolicyConfig,
  policyConfigFromJson,
  policyConfigToData,
  type PolicyState,
  policyStateFromJson,
  policyStateToData,
  settingsDatumFromCbor,
  vestingDatumFromCbor,
  walletConfigFromJson,
  walletDatumFromCbor,
} from "./data.js";
import {
  assertConfigWithinLimits,
  assertFeeWithinMax,
  assertPayWithinLimits,
  assertSettleThresholdsWithinLimits,
  assertTxWithinLimits,
  CONFIG_LIMITS,
  type ConfigLimits,
  maxTxFeeErrorOf,
  PAY_LIMITS,
  type PayLimits,
  payLimitErrorOf,
} from "./limits.js";
import { assertParamsValid } from "./params.js";
import {
  allQuorumScript,
  QUORUM_AUTHORIZER,
  type Quorum,
  quorumAddress,
  quorumCredential,
  quorumRegisterParts,
  quorumRewardAddress,
  quorumWitnessParts,
} from "./quorum.js";
import {
  budgetPolicyScript,
  fundedDepositScript,
  policySettingsScript,
  scriptHash,
  scriptRewardAddress,
  scriptStoreAddress,
} from "./scripts.js";
import { fetchReferenceUtxos, publishReferenceScripts } from "./store.js";
import {
  assertFresh,
  buildWalletOnlyTx,
  minFee,
  replacingOne,
  type WalletOnlyTx,
} from "./txbuild.js";

const WALLET_TOKEN_NAME = "77616c6c6574";

export type RefName =
  | "wallet"
  | "budgetPolicy"
  | "fundedDeposit"
  | "policySettings"
  | "accountSettings"
  | "vesting";

type OwnRefName = Exclude<RefName, "vesting">;

export type PayrollPayment = Extract<Payment, { kind: "payroll" }>;

export type AccountDeployment = {
  networkId: 0 | 1;
  quorum: Quorum;
  hotKey: string;
  wallet: { seed: TxInput; tokenName: string; scriptHash: string; address: string };
  accountSettings: { seed: TxInput; scriptHash: string };
  policySettings: { seed: TxInput; scriptHash: string };
  budgetParams: BudgetParams;
  depositParams: DepositParams;
  refAddress: string;
  refs: Partial<Record<RefName, TxInput>>;
  retiredRefs: TxInput[];
};

export type CreateAccountInput = {
  quorum: Quorum;
  hotKey: string;
  config: PolicyConfig;
  interval: number;
  feeBps: number;
  feeAddress: string;
  settleThresholds: AssetAmount[];
  settleMinLovelace: bigint;
  initialFunds: AssetAmount[];
};

export class PreregisteredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreregisteredError";
  }
}

export class RewardsPendingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RewardsPendingError";
  }
}

export const MIN_START_MARGIN_MS = 300_000;
export const RECOMMENDED_START_MARGIN_MS = 600_000;
export const MIN_PAY_WINDOW_MS = 60_000;

export class PayWindowError extends Error {
  override readonly name = "PayWindowError";

  constructor(readonly remainingMs: number) {
    const need = `${MIN_PAY_WINDOW_MS / 1000} s`;
    const ends =
      remainingMs <= 0
        ? "has already ended"
        : remainingMs < 1000
          ? `ends in under a second, under the ${need} it needs to land`
          : `ends in ${Math.floor(remainingMs / 1000)} s, under the ${need} it needs to land`;
    super(
      `The Pay's validity window ${ends}. If the last block is old, build it again after a new ` +
        `block. A new block does not help when the current period ends in under ${need}, so ` +
        "build it once the next period starts, nor when the policy's payroll startMargin is " +
        `under ${need}, which caps the window of a Pay with payroll.`,
    );
  }
}

const ADA: AssetClass = { policyId: "", assetName: "" };
const SEED_ATTEMPTS = 3;
const FEE_MARGIN = 2_000n;
const PUBLISH_OVERHEAD_BYTES = 2_000;
const MAX_QUANTITY = 2n ** 64n - 1n;
const BUDGET_PAY: Data = mConStr0([]);
const SWEEP: Data = mConStr1([]);
const PUBLISH: Data = mConStr0([]);
const FUND: Data = mConStr0([]);
const WALLET_OUTPUT = "wallet";

const networkIdOf = (ctx: Pick<TxContext, "network">): 0 | 1 =>
  networkConfig(ctx.network).networkId === 1 ? 1 : 0;

const unitOf = ({ policyId, assetName }: AssetClass) =>
  policyId === "" ? "lovelace" : policyId + assetName;

const sameRef = (a: TxInput, b: { txHash: string; outputIndex: number }) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;

const slotStart = (builder: TxBuilder, time: number) => builder.timeAt(builder.slotAt(time));

function valueOf(amounts: readonly AssetAmount[]): Record<string, bigint> {
  return Object.fromEntries(
    canonicalAmounts(amounts).map(({ asset, amount }) => [unitOf(asset), amount]),
  );
}

export function amountsOf(utxo: UTxO): AssetAmount[] {
  return utxo.output.amount.map(({ unit, quantity }) => ({
    asset:
      unit === "lovelace" ? ADA : { policyId: unit.slice(0, 56), assetName: unit.slice(56) },
    amount: BigInt(quantity),
  }));
}

const enterpriseScriptAddress = (hash: string, networkId: 0 | 1): string =>
  core.scriptHashToBech32(hash, undefined, networkId);

const baseScriptAddress = (payment: string, stake: string, networkId: 0 | 1): string =>
  core.scriptHashToBech32(payment, stake, networkId, true);

function settingsParams(quorum: Credential, seedUtxo: TxInput): SettingsParams {
  return {
    seedUtxo,
    proposeAuth: quorum,
    applyAuth: quorum,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

function walletScript(
  seedUtxo: TxInput,
  accountSettingsPolicy: string,
  quorum: Credential,
): PlutusScript {
  return smartWalletScript({
    seedUtxo,
    settingsPolicy: accountSettingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: quorum,
  });
}

export function accountScripts(d: AccountDeployment): Record<OwnRefName, PlutusScript> {
  const quorum = quorumCredential(d.quorum);
  return {
    wallet: walletScript(d.wallet.seed, d.accountSettings.scriptHash, quorum),
    budgetPolicy: budgetPolicyScript(d.budgetParams),
    fundedDeposit: fundedDepositScript(d.depositParams),
    policySettings: policySettingsScript(settingsParams(quorum, d.policySettings.seed)),
    accountSettings: settingsScript(settingsParams(quorum, d.accountSettings.seed)),
  };
}

type DelegatedHashes = { budget: string; deposit: string };

function delegatedHashes(d: AccountDeployment): DelegatedHashes {
  return {
    budget: scriptHash(budgetPolicyScript(d.budgetParams)),
    deposit: scriptHash(fundedDepositScript(d.depositParams)),
  };
}

function walletDatumOf(hashes: DelegatedHashes, state: PolicyState): WalletDatum {
  return {
    spenders: [{ scriptHash: hashes.budget, data: policyStateToData(state) }],
    depositors: [{ scriptHash: hashes.deposit, data: 0 }],
  };
}

function walletDatum(hashes: DelegatedHashes, state: PolicyState): Data {
  return walletDatumToData(walletDatumOf(hashes, state));
}

function deploymentFor(
  networkId: 0 | 1,
  i: CreateAccountInput,
  seeds: { wallet: TxInput; accountSettings: TxInput; policySettings: TxInput },
): AccountDeployment {
  const quorum = quorumCredential(i.quorum);
  const accountSettings = scriptHash(settingsScript(settingsParams(quorum, seeds.accountSettings)));
  const policySettings = scriptHash(
    policySettingsScript(settingsParams(quorum, seeds.policySettings)),
  );
  const walletHash = scriptHash(walletScript(seeds.wallet, accountSettings, quorum));
  const wallet: Credential = { kind: "script", hash: walletHash };
  const custody = allQuorumScript(i.quorum).hash;
  return {
    networkId,
    quorum: i.quorum,
    hotKey: i.hotKey,
    wallet: {
      seed: seeds.wallet,
      tokenName: WALLET_TOKEN_NAME,
      scriptHash: walletHash,
      address: baseScriptAddress(walletHash, custody, networkId),
    },
    accountSettings: { seed: seeds.accountSettings, scriptHash: accountSettings },
    policySettings: { seed: seeds.policySettings, scriptHash: policySettings },
    budgetParams: {
      wallet,
      walletTokenName: WALLET_TOKEN_NAME,
      accountSettingsPolicy: accountSettings,
      policySettingsPolicy: policySettings,
      interval: i.interval,
      vestingHash: scriptHash(vestingScript()),
      quorum,
      feeBps: i.feeBps,
      feeAddress: i.feeAddress,
      settleThresholds: i.settleThresholds,
      settleMinLovelace: i.settleMinLovelace,
    },
    depositParams: {
      wallet,
      walletTokenName: WALLET_TOKEN_NAME,
      policySettingsPolicy: policySettings,
    },
    refAddress: enterpriseScriptAddress(custody, networkId),
    refs: {},
    retiredRefs: [],
  };
}

function settlementOutput(feeAddress: string, amounts: readonly AssetAmount[]): OutputPart {
  return output({
    address: feeAddress,
    value: valueOf(amounts.filter(({ asset }) => asset.policyId !== "")),
  });
}

function assertSettleable(
  p: Pick<BudgetParams, "feeAddress" | "settleThresholds" | "settleMinLovelace">,
  params: Protocol,
): void {
  const thresholdTokens = p.settleThresholds
    .filter(({ asset }) => asset.policyId !== "")
    .map(({ asset }) => ({ asset, amount: MAX_QUANTITY }));
  const least = minCoin(settlementOutput(p.feeAddress, thresholdTokens), params);
  if (p.settleMinLovelace < least) {
    throw new Error(
      `settleMinLovelace (${p.settleMinLovelace}) is below ${least}, the min-UTxO of a ` +
        "settlement carrying every token that has a threshold: a settlement of tokens alone " +
        "could not be made",
    );
  }
}

function quorumOutput(
  d: Pick<AccountDeployment, "quorum" | "networkId">,
  value: Record<string, bigint>,
  params: Protocol,
): OutputPart {
  const address = quorumAddress(d.quorum, d.networkId);
  const { lovelace = 0n, ...tokens } = value;
  const least = minCoin(output({ address, value: tokens }), params);
  return output({ address, value: { ...tokens, lovelace: lovelace > least ? lovelace : least } });
}

// What a quorum withdrawal takes belongs to the quorum, so it stays under M of N
// instead of going to the change of whichever member pays for the transaction.
function quorumWithdrawal(
  d: Pick<AccountDeployment, "quorum" | "networkId">,
  rewards: bigint,
  params: Protocol,
): PartEntry[] {
  return [
    quorumWitnessParts(d.quorum, d.networkId, rewards),
    rewards > 0n && quorumOutput(d, { lovelace: rewards }, params),
  ];
}

const byLovelace = (a: Utxo, b: Utxo) => {
  const diff = a.value.lovelace - b.value.lovelace;
  if (diff !== 0n) return diff < 0n ? -1 : 1;
  const ref = (u: Utxo) => `${u.txHash}#${String(u.outputIndex).padStart(5, "0")}`;
  return ref(a) < ref(b) ? -1 : 1;
};

export async function planAccount(
  ctx: TxContext,
  i: CreateAccountInput,
  o: { limits?: Partial<ConfigLimits> } = {},
): Promise<AccountDeployment> {
  const limits = { ...CONFIG_LIMITS, ...o.limits };
  assertConfigWithinLimits(i.config, limits);
  assertSettleThresholdsWithinLimits(i.settleThresholds, limits);
  const networkId = networkIdOf(ctx);
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  assertSettleable(i, params);

  const utxos = [...(await builder.readPayer(ctx.payer)).utxos].sort(byLovelace);
  if (utxos.length < 4) {
    throw new Error(
      `The paying wallet has ${utxos.length} UTxOs and needs at least four: a seed each for ` +
        "the wallet and the two Settings, kept unspent until their own transaction, and one " +
        "more to pay for publishing the reference scripts",
    );
  }
  const candidates = utxos.slice(0, -1);
  const attempts = Math.min(SEED_ATTEMPTS, candidates.length - 2);
  const taken: string[] = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    const [wallet, accountSettings, policySettings] = [0, 1, 2].map((k) => {
      const { txHash, outputIndex } = candidates[attempt + k]!;
      return { txHash, outputIndex };
    }) as [TxInput, TxInput, TxInput];
    const d = deploymentFor(networkId, i, { wallet, accountSettings, policySettings });
    assertParamsValid(d.budgetParams);
    const delegated = [budgetPolicyScript(d.budgetParams), fundedDepositScript(d.depositParams)];
    const registered = await Promise.all(
      delegated.map((script) => isRegistered(ctx, scriptRewardAddress(script, networkId))),
    );
    if (!registered.includes(true)) return d;
    taken.push(...delegated.filter((_, k) => registered[k]).map(scriptHash));
  }
  throw new PreregisteredError(
    `The credentials ${taken.join(", ")} were registered before their wallet was minted, ` +
      `for each of ${attempts} choices of seeds tried: plan the account with other UTxOs`,
  );
}

function publishGroups(
  scripts: Record<OwnRefName, PlutusScript>,
  maxBytes: number,
): OwnRefName[][] {
  const size = (name: OwnRefName) => scripts[name].code.length / 2;
  const groups: { names: OwnRefName[]; bytes: number }[] = [];
  for (const name of (Object.keys(scripts) as OwnRefName[]).sort((a, b) => size(b) - size(a))) {
    const group = groups.find((g) => g.bytes + size(name) <= maxBytes);
    if (group === undefined) {
      groups.push({ names: [name], bytes: size(name) });
    } else {
      group.names.push(name);
      group.bytes += size(name);
    }
  }
  return groups.map((g) => g.names);
}

// Propose and Apply carry the Settings' lovelace forward and cannot lower it.
function settingsLaunchParts(
  label: string,
  policyId: string,
  reference: Utxo,
  seed: TxInput,
  current: Data,
  networkId: 0 | 1,
  params: Protocol,
): PartEntry[] {
  const nft = policyId + SETTINGS_TOKEN_NAME;
  const address = enterpriseScriptAddress(policyId, networkId);
  const pending = settingsDatumToData({
    current,
    next: current,
    nextApply: Number.MAX_SAFE_INTEGER,
  });
  const lovelace = minCoin(
    output({ address, value: { [nft]: 1n }, datum: { type: "inline", data: pending } }),
    params,
  );
  return [
    mint.plutus({
      script: { reference },
      policyId,
      redeemer: { data: (tx) => mintRedeemer(tx.output(label)) },
      assets: { [SETTINGS_TOKEN_NAME]: 1n },
    }),
    spend.pubKey({ utxo: seed }),
    output({
      label,
      address,
      value: { lovelace, [nft]: 1n },
      datum: {
        type: "inline",
        data: settingsDatumToData({ current, next: null, nextApply: null }),
      },
    }),
  ];
}

const publishByReference = (reference: UtxoInput) => ({
  plutus: { reference },
  redeemer: { data: PUBLISH },
});

type DelegatedRefs = Record<"wallet" | "budgetPolicy" | "fundedDeposit", UtxoInput>;

function mintingWallet(
  d: AccountDeployment,
  refs: DelegatedRefs,
  value: Record<string, bigint>,
): PartEntry[] {
  const register = (script: PlutusScript, reference: UtxoInput) =>
    certificate.stakeRegistration({
      stake: scriptRewardAddress(script, d.networkId),
      witness: publishByReference(reference),
    });
  return [
    register(budgetPolicyScript(d.budgetParams), refs.budgetPolicy),
    register(fundedDepositScript(d.depositParams), refs.fundedDeposit),
    mint.plutus({
      script: { reference: refs.wallet },
      policyId: d.wallet.scriptHash,
      redeemer: { data: (tx) => walletMintRedeemer(tx.output(WALLET_OUTPUT)) },
      assets: { [d.wallet.tokenName]: 1n },
    }),
    spend.pubKey({ utxo: d.wallet.seed }),
    output({
      label: WALLET_OUTPUT,
      address: d.wallet.address,
      value: { ...value, [d.wallet.scriptHash + d.wallet.tokenName]: 1n },
      datum: { type: "inline", data: walletDatum(delegatedHashes(d), EMPTY_STATE) },
    }),
  ];
}

export async function createAccountTxs(
  ctx: TxContext,
  d: AccountDeployment,
  i: CreateAccountInput,
  o: { vestingRef?: TxInput } = {},
): Promise<string[]> {
  const prepared = await preparedAccount(ctx, d, i, o);
  await prepared.build(
    [prepared.quorumWitness(), mintingWallet(d, prepared.refs, valueOf(i.initialFunds))],
    [],
  );
  return prepared.txs();
}

export async function prepareMigrationTxs(
  ctx: TxContext,
  next: AccountDeployment,
  i: CreateAccountInput,
  o: { vestingRef?: TxInput } = {},
): Promise<string[]> {
  return (await preparedAccount(ctx, next, i, o)).txs();
}

async function preparedAccount(
  ctx: TxContext,
  d: AccountDeployment,
  i: CreateAccountInput,
  o: { vestingRef?: TxInput },
) {
  const scripts = accountScripts(d);
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  const chain: BuiltTx[] = [];
  const seeds = [d.wallet.seed, d.accountSettings.seed, d.policySettings.seed];
  const keeping = (reserved: TxInput[]) => (utxo: Utxo) =>
    !reserved.some((ref) => sameRef(ref, utxo));

  let stored: TxInput | undefined = (
    o.vestingRef !== undefined
      ? await hintedVestingReference(ctx, o.vestingRef)
      : await storedVestingReference(ctx, d.networkId)
  )?.input;
  if (stored === undefined) {
    const { built, refs } = await publishReferenceScripts(ctx, [vestingScript()], {
      after: [...chain],
      canSelect: keeping(seeds),
    });
    chain.push(built);
    stored = refs[0]!;
  }
  const vesting = stored;

  const published: Partial<Record<OwnRefName, Utxo>> = {};
  for (const names of publishGroups(scripts, params.maxTxSize - PUBLISH_OVERHEAD_BYTES)) {
    const { built, refs } = await publishReferenceScripts(
      ctx,
      names.map((name) => scripts[name]),
      { address: d.refAddress, after: [...chain], canSelect: keeping(seeds) },
    );
    chain.push(built);
    names.forEach((name, k) => {
      published[name] = built.outputs.find((o) => sameRef(refs[k]!, o))!;
    });
  }
  const refs = published as Record<OwnRefName, Utxo>;
  const build = async (parts: PartEntry[], reserved: TxInput[]) => {
    const options = { payer: ctx.payer, after: [...chain], canSelect: keeping(reserved) };
    chain.push(await builder.build(parts, options));
  };

  const custody = allQuorumScript(d.quorum);
  const quorumAccount = quorumRewardAddress(d.quorum, d.networkId);
  const custodyAccount = serializeRewardAddress(custody.hash, true, d.networkId);
  const registrations: PartEntry[] = [];
  if (!(await isRegistered(ctx, quorumAccount))) {
    registrations.push(...quorumRegisterParts(d.quorum, d.networkId));
  }
  if (!(await isRegistered(ctx, custodyAccount))) {
    registrations.push(
      certificate.stakeRegistration({ stake: custodyAccount, witness: { native: custody.cbor } }),
    );
  }
  if (registrations.length > 0) await build(registrations, seeds);

  // A withdrawal takes the reward account's whole balance, so the first one empties it.
  let quorumRewards = await rewardBalance(ctx, quorumAccount);
  const quorumWitness = () => {
    const parts = quorumWithdrawal(d, quorumRewards, params);
    quorumRewards = 0n;
    return parts;
  };
  await build(
    [
      quorumWitness(),
      settingsLaunchParts(
        "account-settings",
        d.accountSettings.scriptHash,
        refs.accountSettings,
        d.accountSettings.seed,
        walletConfigToData({ members: [d.hotKey], threshold: 1 }),
        d.networkId,
        params,
      ),
      settingsLaunchParts(
        "policy-settings",
        d.policySettings.scriptHash,
        refs.policySettings,
        d.policySettings.seed,
        policyConfigToData(i.config),
        d.networkId,
        params,
      ),
    ],
    [d.wallet.seed],
  );

  return {
    refs,
    build,
    quorumWitness,
    txs: () => {
      for (const [name, utxo] of Object.entries(refs) as [OwnRefName, Utxo][]) {
        d.refs[name] = { txHash: utxo.txHash, outputIndex: utxo.outputIndex };
      }
      d.refs.vesting = { txHash: vesting.txHash, outputIndex: vesting.outputIndex };
      return chain.map((built) => built.tx);
    },
  };
}

async function findWalletUtxo(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
): Promise<UTxO | undefined> {
  const nft = d.wallet.scriptHash + d.wallet.tokenName;
  return (await ctx.provider.fetchAddressUTxOs(d.wallet.address, nft)).find((u) =>
    u.output.amount.some((a) => a.unit === nft && a.quantity === "1"),
  );
}

export async function fetchAccountState(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
): Promise<{ walletUtxo: UTxO; state: PolicyState }> {
  const walletUtxo = await findWalletUtxo(ctx, d);
  if (walletUtxo === undefined) {
    const nft = d.wallet.scriptHash + d.wallet.tokenName;
    throw new Error(`No UTxO at ${d.wallet.address} holds the wallet NFT ${nft}`);
  }
  const { plutusData } = walletUtxo.output;
  if (plutusData === undefined) throw new Error("The wallet UTxO holds no inline datum");
  const { budget } = delegatedHashes(d);
  const entry = walletDatumFromCbor(plutusData).spenders.find((s) => s.scriptHash === budget);
  if (entry === undefined) throw new Error(`The wallet datum holds no state for ${budget}`);
  return { walletUtxo, state: policyStateFromJson(entry.data) };
}

async function findSettingsUtxo(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
  policyId: string,
): Promise<UTxO | undefined> {
  const address = enterpriseScriptAddress(policyId, d.networkId);
  const [utxo] = await ctx.provider.fetchAddressUTxOs(address, policyId + SETTINGS_TOKEN_NAME);
  return utxo;
}

export async function settingsUtxo(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
  policyId: string,
): Promise<UTxO> {
  const utxo = await findSettingsUtxo(ctx, d, policyId);
  if (utxo === undefined) {
    const address = enterpriseScriptAddress(policyId, d.networkId);
    throw new Error(`No Settings UTxO at ${address} holds ${policyId + SETTINGS_TOKEN_NAME}`);
  }
  return utxo;
}

async function referenceUtxos(ctx: TxContext, d: AccountDeployment, names: RefName[]) {
  return fetchReferenceUtxos(
    ctx,
    names.map((name) => {
      const ref = d.refs[name];
      if (ref === undefined) {
        throw new Error(
          `The account has no ${name} reference script: createAccountTxs, or ` +
            "prepareMigrationTxs for a migration, publishes it",
        );
      }
      return ref;
    }),
  );
}

async function storedVestingReference(
  ctx: Pick<TxContext, "provider">,
  networkId: 0 | 1,
): Promise<UTxO | undefined> {
  const hash = scriptHash(vestingScript());
  const stored = await ctx.provider.fetchAddressUTxOs(scriptStoreAddress(networkId));
  return stored.find((utxo) => utxo.output.scriptHash === hash);
}

function holdingVesting(utxo: UTxO): UTxO {
  const hash = scriptHash(vestingScript());
  if (utxo.output.scriptHash !== hash) {
    const { txHash, outputIndex } = utxo.input;
    throw new Error(
      `${txHash}#${outputIndex} does not hold the linear_vesting reference script ${hash}`,
    );
  }
  return utxo;
}

async function hintedVestingReference(ctx: TxContext, hint: TxInput): Promise<UTxO> {
  return holdingVesting((await fetchReferenceUtxos(ctx, [hint]))[0]!);
}

function signableBy(
  hotKey: string,
  walletConfig: { members: string[]; threshold: number },
): { members: string[]; threshold: number } {
  const { members, threshold } = walletConfig;
  if (!members.includes(hotKey) || threshold > 1) {
    throw new Error(
      `The hot key ${hotKey} cannot sign for the account alone: its WalletConfig has members ` +
        `[${members.join(", ")}] and threshold ${threshold}, so the account is frozen or the ` +
        "key was rotated",
    );
  }
  return walletConfig;
}

function checkedOutput(what: string, part: OutputPart, lovelace: bigint, params: Protocol) {
  const least = minCoin(part, params);
  if (lovelace < least) {
    throw new Error(`${what} would hold ${lovelace} lovelace, below its min-UTxO of ${least}`);
  }
  return part;
}

// The window starts at the last block, which is what the mempool checks it against, so a
// stale block leaves less than the window's length to land in.
function assertPayWindowOpen(until: number): void {
  const remainingMs = until - Date.now();
  if (remainingMs < MIN_PAY_WINDOW_MS) throw new PayWindowError(remainingMs);
}

export async function buildPay(
  ctx: TxContext,
  d: AccountDeployment,
  payments: Payment[],
  o: { collateral: UTxO; now?: number; limits?: Partial<PayLimits>; accountSettings?: UTxO },
): Promise<WalletOnlyTx & { plan: SpendPlan }> {
  const limits = { ...PAY_LIMITS, ...o.limits };
  assertPayWithinLimits(payments, limits);
  const budget = budgetPolicyScript(d.budgetParams);
  const pending = await rewardBalance(ctx, scriptRewardAddress(budget, d.networkId));
  if (pending > 0n) {
    throw new RewardsPendingError(
      `The budget_policy reward account holds ${pending} lovelace, which a Pay would have to ` +
        "withdraw outside the budget: sweep it first",
    );
  }

  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  const { walletUtxo, state } = await fetchAccountState(ctx, d);
  const [accountSettings, policySettings, [walletRef, budgetRef]] = await Promise.all([
    o.accountSettings ?? settingsUtxo(ctx, d, d.accountSettings.scriptHash),
    settingsUtxo(ctx, d, d.policySettings.scriptHash),
    referenceUtxos(ctx, d, ["wallet", "budgetPolicy"]),
  ]);
  const config = policyConfigFromJson(
    settingsDatumFromCbor(policySettings.output.plutusData!).current,
    d.networkId,
  );
  const { members } = signableBy(
    d.hotKey,
    walletConfigFromJson(settingsDatumFromCbor(accountSettings.output.plutusData!).current),
  );
  payments.forEach((payment, k) => {
    if (payment.kind !== "vendor") return;
    if (!config.payees.includes(payment.address)) {
      throw new Error(`Payment ${k} goes to ${payment.address}, not one of the policy's payees`);
    }
    if (members.includes(paymentKeyOf(payment.address))) {
      throw new Error(
        `Payment ${k} goes to ${payment.address}, whose key signs for the account, and the ` +
          "validator never pays a member of its WalletConfig",
      );
    }
  });
  // Mesh rounds a lower bound up to the next slot start, which could open the
  // next period; a bound already on a slot start stays in the planned one.
  const now = slotStart(builder, o.now ?? (await chainTime(ctx.provider)));
  const walletValue = amountsOf(walletUtxo);
  const hashes = delegatedHashes(d);
  const feeAddress = d.budgetParams.feeAddress;

  const plan = (networkFee: bigint, settleLovelace: bigint) =>
    planSpend({
      state,
      config,
      params: d.budgetParams,
      payments,
      walletValue,
      networkFee,
      now,
      settleLovelace,
    });
  const first = plan(0n, 1n);
  const range = { from: first.validFrom, until: slotStart(builder, first.validUntil) };
  if (o.now === undefined) assertPayWindowOpen(range.until);
  payments.forEach((payment, k) => {
    if (payment.kind !== "payroll") return;
    assertPayrollPayable(payment, k, {
      rules: config.payroll,
      members,
      quorum: d.budgetParams.quorum,
      ...range,
    });
  });
  const due = first.settlement;
  const settleLovelace = due === null ? 0n : minCoin(settlementOutput(feeAddress, due), params);

  const paymentOutput = (payment: Payment, k: number) => {
    const value = valueOf(payment.assets);
    const part =
      payment.kind === "vendor"
        ? output({ address: payment.address, value })
        : output({
            address: vestingScriptAddress(d.networkId),
            value,
            datum: { type: "inline", data: vestingDatumToData(payment.datum) },
          });
    return checkedOutput(`Payment ${k}`, part, value.lovelace ?? 0n, params);
  };

  const parts = (p: SpendPlan, fee: bigint): PartEntry[] => {
    const outflow = [...p.paid, ...(p.settlement ?? []), { asset: ADA, amount: fee }];
    const left = canonicalAmounts([
      ...walletValue,
      ...outflow.map(({ asset, amount }) => ({ asset, amount: -amount })),
    ]);
    const continuation = valueOf(left);
    return [
      withdrawal.plutus({
        script: { reference: budgetRef! },
        redeemer: { data: BUDGET_PAY },
        amount: 0n,
      }),
      validity({ from: p.validFrom, until: p.validUntil }),
      spend.plutus({
        utxo: walletUtxo,
        script: { reference: walletRef! },
        redeemer: { data: walletSpendRedeemer() },
      }),
      payments.map(paymentOutput),
      p.settlement !== null && output({ address: feeAddress, value: valueOf(p.settlement) }),
      checkedOutput(
        "The wallet continuation",
        output({
          address: walletUtxo.output.address,
          value: continuation,
          datum: { type: "inline", data: walletDatum(hashes, p.nextState) },
        }),
        continuation.lovelace ?? 0n,
        params,
      ),
    ];
  };

  const build = async (p: SpendPlan, fee: bigint) => {
    try {
      const tx = await buildWalletOnlyTx(ctx, parts(p, fee), {
        fee,
        collateral: o.collateral,
        requiredSigners: [d.hotKey],
        referenceInputs: [accountSettings, policySettings, walletRef!, budgetRef!],
      });
      assertTxWithinLimits({ size: tx.size, ...tx.exUnits }, limits.headroom);
      return tx;
    } catch (error) {
      throw maxTxFeeErrorOf(payLimitErrorOf(error, limits.headroom), config.maxTxFee, FEE_MARGIN);
    }
  };

  const draft = await build(plan(config.maxTxFee, settleLovelace), config.maxTxFee);
  let fee = minFee(params, draft.size, draft.exUnits, draft.refScriptBytes) + FEE_MARGIN;
  for (let pass = 0; pass < 2; pass++, fee += FEE_MARGIN) {
    assertFeeWithinMax(fee, config.maxTxFee);
    const p = plan(fee, settleLovelace);
    const tx = await build(p, fee);
    if (minFee(params, tx.size, tx.exUnits, tx.refScriptBytes) <= fee) {
      await assertFresh(ctx, [walletUtxo.input]);
      return { ...tx, plan: p };
    }
  }
  throw new Error(`The payment's minimum fee kept rising past ${fee - FEE_MARGIN} lovelace`);
}

export async function buildDeposit(
  ctx: TxContext,
  d: AccountDeployment,
  funder: TxWallet,
  assets: AssetAmount[],
  o: { policySettings?: UTxO } = {},
): Promise<BuiltTx> {
  const funderKey = paymentKeyOf(await funder.getChangeAddress());
  if (funderKey === "") {
    throw new Error("The funder's change address has no payment key to sign with");
  }
  const depositScript = fundedDepositScript(d.depositParams);
  const [{ walletUtxo, state }, policySettings, [walletRef, depositRef], rewards] =
    await Promise.all([
      fetchAccountState(ctx, d),
      o.policySettings ?? settingsUtxo(ctx, d, d.policySettings.scriptHash),
      referenceUtxos(ctx, d, ["wallet", "fundedDeposit"]),
      rewardBalance(ctx, scriptRewardAddress(depositScript, d.networkId)),
    ]);

  const fromLibrary = walletDepositParts({
    script: walletScript(d.wallet.seed, d.accountSettings.scriptHash, quorumCredential(d.quorum)),
    walletUtxo,
    datum: walletDatumOf(delegatedHashes(d), state),
    deposit: canonicalAmounts(assets).map(({ asset, amount }) => ({
      unit: unitOf(asset),
      quantity: String(amount),
    })),
    depositorScripts: [depositScript],
  });
  // The ledger requires a withdrawal to take the whole balance, stray rewards included (spec §9.7).
  const spending = spend.plutus({
    utxo: walletUtxo,
    script: { reference: walletRef! },
    redeemer: { data: (tx) => walletDepositRedeemer(tx.output(WALLET_OUTPUT)) },
  });
  const withdrawing = withdrawal.plutus({
    script: { reference: depositRef! },
    redeemer: { data: FUND },
    amount: rewards,
  });
  const parts = replacingOne(
    replacingOne(fromLibrary, "spend", spending),
    "withdrawal",
    withdrawing,
  );

  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const built = await builder.build(
    [parts, guard.pubKey({ keyHash: funderKey }), referenceInput({ utxo: policySettings })],
    { payer: funder },
  );
  await assertFresh(ctx, [walletUtxo.input]);
  return built;
}

const sameCredential = (a: Credential, b: Credential) => a.kind === b.kind && a.hash === b.hash;

export function assertPayrollPayable(
  payment: PayrollPayment,
  k: number,
  at: {
    rules: PayrollRules;
    members: string[];
    quorum: Credential;
    from: number;
    until: number;
  },
): void {
  const { rules } = at;
  const { beneficiary, locker, startTime, endTime, recoveryTime, vesting } = payment.datum;
  if (!rules.employees.some((employee) => sameCredential(employee, beneficiary))) {
    throw new Error(
      `Payment ${k} pays ${beneficiary.hash}, not one of the policy's payroll employees`,
    );
  }
  if (beneficiary.kind === "key" && at.members.includes(beneficiary.hash)) {
    throw new Error(
      `Payment ${k} pays ${beneficiary.hash}, whose key signs for the account, and the ` +
        "validator never pays payroll to a member of its WalletConfig",
    );
  }
  if (!sameCredential(locker, at.quorum)) {
    throw new Error(
      `Payment ${k} has the locker ${locker.hash}, which is not the quorum ${at.quorum.hash}, ` +
        "so the quorum could not recover it",
    );
  }
  const lastStart = at.until + rules.startMargin;
  if (startTime < at.from || startTime > lastStart) {
    throw new Error(
      `Payment ${k} starts at ${startTime}, outside ${at.from} to ${lastStart}, the range its ` +
        "Pay's validity allows",
    );
  }
  const duration = endTime - startTime;
  if (duration < rules.minDuration || duration > rules.maxDuration) {
    throw new Error(
      `Payment ${k} lasts ${duration} ms, outside the policy's ${rules.minDuration} to ` +
        `${rules.maxDuration}`,
    );
  }
  if (recoveryTime <= endTime || recoveryTime > endTime + rules.recoveryGrace) {
    throw new Error(
      `Payment ${k} recovers at ${recoveryTime}, which must fall after its end ${endTime} and ` +
        `within ${rules.recoveryGrace} ms of it`,
    );
  }
  assertValidBundle(vesting);
}

export function payrollPayment(
  d: Pick<AccountDeployment, "budgetParams">,
  employee: Credential,
  assets: AssetAmount[],
  start: number,
  durationMs: number,
  recoveryGraceMs: number,
): PayrollPayment {
  if (![start, durationMs, recoveryGraceMs].every(Number.isSafeInteger)) {
    throw new Error("The start, the duration and the recovery grace must be whole milliseconds");
  }
  if (!assets.some(({ asset, amount }) => asset.policyId === "" && amount > 0n)) {
    throw new Error(
      "A payroll bundle must list a positive amount of ADA: the vesting output holds exactly " +
        "the bundle, and an output cannot exist without ADA",
    );
  }
  const nonPositive = assets.find(({ amount }) => amount <= 0n);
  if (nonPositive !== undefined) {
    throw new Error(`Every amount of a payroll bundle must be positive, got ${nonPositive.amount}`);
  }
  if (durationMs <= 0) {
    throw new Error(`The duration must be positive, got ${durationMs} ms`);
  }
  if (recoveryGraceMs <= 0) {
    throw new Error(`The recovery grace must be positive, got ${recoveryGraceMs} ms`);
  }
  const vesting = sortVestingBundle(
    assets.map(({ asset, amount }) => ({ ...asset, total: amount })),
  );
  assertValidBundle(vesting);
  const endTime = start + durationMs;
  return {
    kind: "payroll",
    datum: {
      beneficiary: employee,
      locker: d.budgetParams.quorum,
      vesting,
      startTime: start,
      endTime,
      recoveryTime: endTime + recoveryGraceMs,
    },
    assets: vesting.map(({ policyId, assetName, total }) => ({
      asset: { policyId, assetName },
      amount: total,
    })),
  };
}

function vestingDatumOf(utxo: UTxO): VestingDatum {
  const { plutusData } = utxo.output;
  if (plutusData === undefined) throw new Error("The vesting UTxO holds no inline datum");
  return vestingDatumFromCbor(plutusData);
}

function throughReference(
  parts: PartEntry[],
  vestingUtxo: UTxO,
  reference: UTxO,
  redeemer: Data,
): PartEntry[] {
  return replacingOne(
    parts,
    "spend",
    spend.plutus({ utxo: vestingUtxo, script: { reference }, redeemer: { data: redeemer } }),
  );
}

export async function buildClaim(
  ctx: TxContext,
  vestingUtxo: UTxO,
  employee: TxWallet,
  now?: number,
  o: { vestingRef?: TxInput } = {},
): Promise<BuiltTx> {
  const datum = vestingDatumOf(vestingUtxo);
  if (datum.beneficiary.kind !== "key") {
    throw new Error("The vesting's beneficiary is a script, and a wallet can only claim for a key");
  }
  const networkId = networkIdOf(ctx);
  if (vestingUtxo.output.address !== vestingScriptAddress(networkId)) {
    throw new Error(`${vestingUtxo.output.address} is not the linear_vesting address`);
  }
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const validFrom = slotStart(builder, now ?? (await chainTime(ctx.provider)));
  const vested = ({ total }: { total: bigint }) =>
    vestedQuantity(total, datum.startTime, datum.endTime, validFrom);
  if (datum.vesting.every((asset) => vested(asset) === 0n)) {
    throw new Error(`Nothing has vested at ${validFrom}: the vesting starts at ${datum.startTime}`);
  }
  const reference =
    o.vestingRef !== undefined
      ? await hintedVestingReference(ctx, o.vestingRef)
      : await storedVestingReference(ctx, networkId);
  if (reference === undefined) {
    throw new Error(
      "The linear_vesting reference script is not at script_store " +
        `(${scriptStoreAddress(networkId)}): createAccountTxs publishes it`,
    );
  }

  const { params } = await builder.chain();
  const tokens = requiredRemainder(datum, validFrom)
    .filter(({ policyId }) => policyId !== "")
    .map(({ policyId, assetName, total }) => ({ asset: { policyId, assetName }, amount: total }));
  const minUtxoLovelace = minCoin(
    output({
      address: vestingUtxo.output.address,
      value: valueOf(tokens),
      datum: { type: "inline", data: vestingDatumToData(datum) },
    }),
    params,
  );
  return builder.build(
    throughReference(
      claimParts({ vestingUtxo, datum, validFrom, minUtxoLovelace }),
      vestingUtxo,
      reference,
      claimRedeemer(),
    ),
    { payer: employee },
  );
}

export async function vestingUtxos(
  ctx: Pick<TxContext, "provider">,
  networkId: 0 | 1,
): Promise<UTxO[]> {
  return ctx.provider.fetchAddressUTxOs(vestingScriptAddress(networkId));
}

export async function buildCancel(
  ctx: TxContext,
  d: AccountDeployment,
  vestingUtxo: UTxO,
  now?: number,
): Promise<string> {
  const datum = vestingDatumOf(vestingUtxo);
  if (vestingUtxo.output.address !== vestingScriptAddress(d.networkId)) {
    throw new Error(`${vestingUtxo.output.address} is not the linear_vesting address`);
  }
  const { quorum } = d.budgetParams;
  if (!sameCredential(datum.locker, quorum)) {
    throw new Error(
      `The vesting's locker ${datum.locker.hash} is not the quorum ${quorum.hash} of this account`,
    );
  }
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const validFrom = slotStart(builder, now ?? (await chainTime(ctx.provider)));
  if (validFrom <= datum.recoveryTime) {
    throw new Error(
      `Cannot cancel from ${validFrom}: the validity range must start after recovery_time ` +
        `${datum.recoveryTime}`,
    );
  }
  const reference = holdingVesting((await referenceUtxos(ctx, d, ["vesting"]))[0]!);
  const rewards = await rewardBalance(ctx, quorumRewardAddress(d.quorum, d.networkId));
  const { params } = await builder.chain();
  const recovered = totalValue([vestingUtxo]);
  recovered.lovelace = (recovered.lovelace ?? 0n) + rewards;
  const built = await builder.build(
    [
      throughReference(
        cancelParts({ vestingUtxo, datum, validFrom, authorizer: QUORUM_AUTHORIZER }),
        vestingUtxo,
        reference,
        cancelRedeemer(),
      ),
      quorumWitnessParts(d.quorum, d.networkId, rewards),
      quorumOutput(d, recovered, params),
    ],
    { payer: ctx.payer },
  );
  return built.tx;
}

// The validator needs the start at or after the range's lower bound, which buildPay reads
// again from the last block; a minute covers a block that lands in between.
export const PAYROLL_START_DELAY_MS = 60_000;

export { FROZEN_KEY, freezeConfig, isFrozen } from "./checks.js";

export type SettingsProposal = { unsignedTx: string; applyAfter: number };

type SettingsName = "accountSettings" | "policySettings";

const SETTINGS_LABEL: Record<SettingsName, string> = {
  accountSettings: "account Settings",
  policySettings: "policy Settings",
};

const SETTINGS_OUTPUT = "settings";

function settingsScriptOf(d: AccountDeployment, name: SettingsName): PlutusScript {
  const params = settingsParams(quorumCredential(d.quorum), d[name].seed);
  return name === "accountSettings" ? settingsScript(params) : policySettingsScript(params);
}

async function settingsInputs(ctx: TxContext, d: AccountDeployment, name: SettingsName) {
  const [utxo, [reference], rewards] = await Promise.all([
    settingsUtxo(ctx, d, d[name].scriptHash),
    referenceUtxos(ctx, d, [name]),
    rewardBalance(ctx, quorumRewardAddress(d.quorum, d.networkId)),
  ]);
  const { plutusData } = utxo.output;
  if (plutusData === undefined) {
    throw new Error(`The ${SETTINGS_LABEL[name]} UTxO holds no inline datum`);
  }
  return { utxo, reference: reference!, rewards, datum: settingsDatumFromCbor(plutusData) };
}

function throughSettingsReference(
  parts: PartEntry[],
  utxo: UTxO,
  reference: UTxO,
  redeemer: (outIx: number) => Data,
  datum: Data,
  value: Record<string, bigint>,
): TxPart[] {
  const spending = spend.plutus({
    utxo,
    script: { reference },
    redeemer: { data: (tx) => redeemer(tx.output(SETTINGS_OUTPUT)) },
  });
  const continuation = output({
    label: SETTINGS_OUTPUT,
    address: utxo.output.address,
    value,
    datum: { type: "inline", data: datum },
  });
  return replacingOne(replacingOne(parts, "spend", spending), "output", continuation);
}

async function proposeSettings(
  ctx: TxContext,
  d: AccountDeployment,
  name: SettingsName,
  next: Data,
  ttlMs: number,
  now?: number,
): Promise<SettingsProposal> {
  const { utxo, reference, rewards, datum } = await settingsInputs(ctx, d, name);
  const current = dataFromJson(datum.current);
  if (serializeData(current) === serializeData(next)) {
    throw new Error(
      `The ${SETTINGS_LABEL[name]} already holds this value as current, and the Settings ` +
        "validator rejects a proposal that changes nothing",
    );
  }
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  const validFrom = slotStart(builder, now ?? (await chainTime(ctx.provider)));
  // The last block can be a block interval old, and that lag would come out of the
  // quorum's time to sign. The builders round now down to a slot start, so an Apply at
  // applyAfter lands only if applyAfter is a slot start.
  const lag = now === undefined ? Math.max(0, Date.now() - validFrom) : 0;
  const windowMs = Math.ceil((ttlMs + lag) / SLOT_MS) * SLOT_MS;
  const timing = { validFrom, applyDelay: 0, ttlMs: windowMs };
  const { nextApply } = proposalTiming(timing);
  const proposed = settingsDatumToData({ current, next, nextApply });
  const { lovelace: held = 0n, ...tokens } = totalValue([utxo]);
  // The Settings accept a continuation with more lovelace than the input (`value >=`).
  const least = minCoin(
    output({
      address: utxo.output.address,
      value: tokens,
      datum: { type: "inline", data: proposed },
    }),
    params,
  );
  const quorum = quorumCredential(d.quorum);
  const parts = throughSettingsReference(
    proposeParts({
      script: settingsScriptOf(d, name),
      settingsUtxo: utxo,
      datum: {
        current,
        next: datum.next === null ? null : dataFromJson(datum.next),
        nextApply: datum.nextApply,
      },
      newValue: next,
      proposeAuth: quorum,
      authorizer: QUORUM_AUTHORIZER,
      ...timing,
    }),
    utxo,
    reference,
    proposeRedeemer,
    proposed,
    { lovelace: held > least ? held : least, ...tokens },
  );
  const built = await builder.build([parts, quorumWithdrawal(d, rewards, params)], {
    payer: ctx.payer,
  });
  return { unsignedTx: built.tx, applyAfter: nextApply };
}

async function applySettings(
  ctx: TxContext,
  d: AccountDeployment,
  name: SettingsName,
  now?: number,
): Promise<string> {
  const { utxo, reference, rewards, datum } = await settingsInputs(ctx, d, name);
  if (datum.next === null || datum.nextApply === null) {
    throw new Error(`The ${SETTINGS_LABEL[name]} UTxO holds no proposal to apply`);
  }
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  const next = dataFromJson(datum.next);
  const quorum = quorumCredential(d.quorum);
  const validFrom = slotStart(builder, now ?? (await chainTime(ctx.provider)));
  if (validFrom < datum.nextApply) {
    throw new Error(
      `The ${SETTINGS_LABEL[name]} proposal applies from ${new Date(datum.nextApply).toISOString()}, ` +
        `and the chain's clock is at ${new Date(validFrom).toISOString()}: apply it once that ` +
        "time has passed, as the Settings validator refuses an Apply before next_apply",
    );
  }
  const parts = throughSettingsReference(
    applyParts({
      script: settingsScriptOf(d, name),
      settingsUtxo: utxo,
      datum: { current: dataFromJson(datum.current), next, nextApply: datum.nextApply },
      validFrom,
      applyAuth: quorum,
      authorizer: QUORUM_AUTHORIZER,
    }),
    utxo,
    reference,
    applyRedeemer,
    settingsDatumToData({ current: next, next: null, nextApply: null }),
    totalValue([utxo]),
  );
  const built = await builder.build([parts, quorumWithdrawal(d, rewards, params)], {
    payer: ctx.payer,
  });
  return built.tx;
}

function assertSignable({ members, threshold }: WalletConfig): void {
  const malformed = members.find((member) => !HASH_HEX.test(member));
  if (malformed !== undefined) {
    throw new Error(
      `WalletConfig member ${malformed} is not a payment key hash (56 lowercase hex)`,
    );
  }
  const distinct = new Set(members).size;
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > distinct) {
    throw new Error(
      `The WalletConfig threshold must be a whole number from 1 to ${distinct}, the number of ` +
        `distinct members, got ${threshold}, or the wallet refuses every Spend`,
    );
  }
}

export async function proposeAccountConfig(
  ctx: TxContext,
  d: AccountDeployment,
  config: WalletConfig,
  now?: number,
  ttlMs?: number,
): Promise<SettingsProposal> {
  assertSignable(config);
  const window = proposeTtlMs(ctx, ttlMs);
  return proposeSettings(ctx, d, "accountSettings", walletConfigToData(config), window, now);
}

export async function applyAccountConfig(
  ctx: TxContext,
  d: AccountDeployment,
  now?: number,
): Promise<string> {
  return applySettings(ctx, d, "accountSettings", now);
}

export async function proposePolicy(
  ctx: TxContext,
  d: AccountDeployment,
  config: PolicyConfig,
  now?: number,
  ttlMs?: number,
): Promise<SettingsProposal> {
  const problems = configProblems(config);
  if (problems.length > 0) throw new ConfigInvalidError(problems);
  return proposePolicyUnchecked(ctx, d, config, now, ttlMs);
}

// Skips configProblems, so a test can show policy_settings refusing what that check catches.
export async function proposePolicyUnchecked(
  ctx: TxContext,
  d: AccountDeployment,
  config: PolicyConfig,
  now?: number,
  ttlMs?: number,
): Promise<SettingsProposal> {
  assertConfigWithinLimits(config);
  const window = proposeTtlMs(ctx, ttlMs);
  return proposeSettings(ctx, d, "policySettings", policyConfigToData(config), window, now);
}

export async function applyPolicy(
  ctx: TxContext,
  d: AccountDeployment,
  now?: number,
): Promise<string> {
  return applySettings(ctx, d, "policySettings", now);
}

export type InstanceChanges = Partial<
  Pick<
    BudgetParams,
    "interval" | "feeBps" | "feeAddress" | "settleThresholds" | "settleMinLovelace"
  >
>;

async function assertFrozen(ctx: TxContext, d: AccountDeployment): Promise<void> {
  const utxo = await settingsUtxo(ctx, d, d.accountSettings.scriptHash);
  const config = walletConfigFromJson(settingsDatumFromCbor(utxo.output.plutusData!).current);
  if (!isFrozen(config)) {
    const { members, threshold } = config;
    throw new Error(
      `The account is not frozen: its WalletConfig has members [${members.join(", ")}] and ` +
        `threshold ${threshold}. A new budget_policy instance starts with an empty spent, so ` +
        "freeze the account before swapping it in",
    );
  }
}

export class InstanceNotPublishedError extends Error {
  override readonly name = "InstanceNotPublishedError";

  constructor(
    readonly scriptHash: string,
    refAddress: string,
  ) {
    super(
      `No output at ${refAddress} holds the reference script of the new budget_policy instance ` +
        `${scriptHash}: publish it first with publishInstanceTx (publish-instance in the CLI), ` +
        "and build the swap once that transaction lands",
    );
  }
}

// Whoever pays to the custody address, an output there holding the script under this hash
// holds this very script, and only the quorum can spend it.
async function instanceReference(
  ctx: TxContext,
  d: AccountDeployment,
  hash: string,
): Promise<UTxO | undefined> {
  const held = (await ctx.provider.fetchAddressUTxOs(d.refAddress)).filter(
    (utxo) => utxo.output.scriptHash === hash,
  );
  return held.find((utxo) => d.retiredRefs.some((ref) => sameRef(ref, utxo.input))) ?? held[0];
}

export async function publishInstanceTx(
  ctx: TxContext,
  d: AccountDeployment,
  changes: InstanceChanges,
): Promise<BuiltTx | null> {
  const budgetParams = { ...d.budgetParams, ...changes };
  assertParamsValid(budgetParams);
  const script = budgetPolicyScript(budgetParams);
  if ((await instanceReference(ctx, d, scriptHash(script))) !== undefined) return null;
  const { built } = await publishReferenceScripts(ctx, [script], { address: d.refAddress });
  return built;
}

export async function buildSwapPolicy(
  ctx: TxContext,
  d: AccountDeployment,
  changes: InstanceChanges,
): Promise<{ unsignedTx: string; next: AccountDeployment }> {
  const budgetParams = { ...d.budgetParams, ...changes };
  assertParamsValid(budgetParams);
  const current = budgetPolicyScript(d.budgetParams);
  const replacement = budgetPolicyScript(budgetParams);
  if (scriptHash(replacement) === scriptHash(current)) {
    throw new Error("The changes leave budget_policy's parameters as they are: nothing to swap");
  }
  assertSettleThresholdsWithinLimits(budgetParams.settleThresholds);
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  assertSettleable(budgetParams, params);

  await assertFrozen(ctx, d);
  const pending = await rewardBalance(ctx, scriptRewardAddress(current, d.networkId));
  if (pending > 0n) {
    throw new RewardsPendingError(
      `The budget_policy reward account holds ${pending} lovelace, and the ledger refuses to ` +
        "unregister a credential with a balance: sweep it first",
    );
  }
  const [{ walletUtxo }, [walletRef, currentRef], preregistered, [squatted, quorumRewards]] =
    await Promise.all([
      fetchAccountState(ctx, d),
      referenceUtxos(ctx, d, ["wallet", "budgetPolicy"]),
      isRegistered(ctx, scriptRewardAddress(replacement, d.networkId)),
      rewardBalances(ctx, [
        scriptRewardAddress(replacement, d.networkId),
        quorumRewardAddress(d.quorum, d.networkId),
      ]),
    ]);
  if (preregistered && squatted > 0n) {
    throw new RewardsPendingError(
      `The new budget_policy credential ${scriptHash(replacement)} is already registered and its ` +
        `reward account holds ${squatted} lovelace, and the ledger refuses to unregister a ` +
        "credential with a balance, so the swap cannot take it over. Sweep it through the new " +
        `instance first: publish that instance's reference script at ${d.refAddress} with ` +
        "publishInstanceTx, then call buildSweep on the deployment with the new budgetParams " +
        "and that output as refs.budgetPolicy",
    );
  }
  const reference = await instanceReference(ctx, d, scriptHash(replacement));
  if (reference === undefined) {
    throw new InstanceNotPublishedError(scriptHash(replacement), d.refAddress);
  }

  const quorum = quorumCredential(d.quorum);
  const fromLibrary = walletUpdatePermissionsParts({
    script: walletScript(d.wallet.seed, d.accountSettings.scriptHash, quorum),
    walletUtxo,
    newDatum: walletDatumOf(
      { ...delegatedHashes(d), budget: scriptHash(replacement) },
      EMPTY_STATE,
    ),
    admin: quorum,
    authorizer: QUORUM_AUTHORIZER,
  });
  const stake = (script: PlutusScript) => scriptRewardAddress(script, d.networkId);
  // The ledger rejects a second registration of a credential, and an unregistration
  // refunds the deposit to the transaction that makes it (spec §9.8).
  const certificates = [
    certificate.stakeDeregistration({
      stake: stake(current),
      witness: publishByReference(currentRef!),
    }),
    preregistered &&
      certificate.stakeDeregistration({
        stake: stake(replacement),
        witness: publishByReference(reference),
      }),
    certificate.stakeRegistration({
      stake: stake(replacement),
      witness: publishByReference(reference),
    }),
  ];
  const built = await builder.build(
    [
      quorumWithdrawal(d, quorumRewards, params),
      certificates,
      replacingOne(
        fromLibrary,
        "spend",
        spend.plutus({
          utxo: walletUtxo,
          script: { reference: walletRef! },
          redeemer: { data: (tx) => walletUpdatePermissionsRedeemer(tx.output(WALLET_OUTPUT)) },
        }),
      ),
    ],
    { payer: ctx.payer },
  );
  await assertFresh(ctx, [walletUtxo.input]);
  const retiredRefs = [...d.retiredRefs, currentRef!.input].filter(
    (ref) => !sameRef(ref, reference.input),
  );
  return {
    unsignedTx: built.tx,
    next: { ...d, budgetParams, refs: { ...d.refs, budgetPolicy: reference.input }, retiredRefs },
  };
}

export async function buildSweep(
  ctx: TxContext,
  d: AccountDeployment,
  to: string,
): Promise<BuiltTx> {
  const rewardAddress = scriptRewardAddress(budgetPolicyScript(d.budgetParams), d.networkId);
  const [rewards, [reference]] = await Promise.all([
    rewardBalance(ctx, rewardAddress),
    referenceUtxos(ctx, d, ["budgetPolicy"]),
  ]);
  if (rewards === 0n) {
    throw new Error(`The budget_policy reward account ${rewardAddress} holds no rewards to sweep`);
  }
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  const least = minCoin(output({ address: to, value: {} }), params);
  return builder.build(
    [
      withdrawal.plutus({
        script: { reference: reference! },
        redeemer: { data: SWEEP },
        amount: rewards,
      }),
      output({ address: to, value: { lovelace: rewards > least ? rewards : least } }),
    ],
    { payer: ctx.payer },
  );
}

const SETTINGS_NAMES: SettingsName[] = ["accountSettings", "policySettings"];

type ClosingSettings = { name: SettingsName; utxo: UTxO };

export function totalValue(utxos: UTxO[], burned: string[] = []): Record<string, bigint> {
  const total: Record<string, bigint> = {};
  for (const utxo of utxos) {
    for (const { unit, quantity } of utxo.output.amount) {
      if (!burned.includes(unit)) total[unit] = (total[unit] ?? 0n) + BigInt(quantity);
    }
  }
  return total;
}

async function assertNoDelegatedRewards(ctx: TxContext, d: AccountDeployment): Promise<void> {
  const [budget, deposit] = await rewardBalances(ctx, [
    scriptRewardAddress(budgetPolicyScript(d.budgetParams), d.networkId),
    scriptRewardAddress(fundedDepositScript(d.depositParams), d.networkId),
  ]);
  if (budget > 0n) {
    throw new RewardsPendingError(
      `The budget_policy reward account holds ${budget} lovelace, and the ledger refuses to ` +
        "unregister a credential with a balance: sweep it first",
    );
  }
  if (deposit > 0n) {
    throw new RewardsPendingError(
      `The funded_deposit reward account holds ${deposit} lovelace, and the ledger refuses to ` +
        "unregister a credential with a balance: only a funder's Deposit withdraws it",
    );
  }
}

function closingWallet(d: AccountDeployment, walletUtxo: UTxO, refs: DelegatedRefs): PartEntry[] {
  const quorum = quorumCredential(d.quorum);
  const fromLibrary = walletCloseParts({
    script: walletScript(d.wallet.seed, d.accountSettings.scriptHash, quorum),
    walletTokenName: d.wallet.tokenName,
    walletUtxo,
    admin: quorum,
    authorizer: QUORUM_AUTHORIZER,
  });
  const unregister = (script: PlutusScript, reference: UtxoInput) =>
    certificate.stakeDeregistration({
      stake: scriptRewardAddress(script, d.networkId),
      witness: publishByReference(reference),
    });
  const spending = spend.plutus({
    utxo: walletUtxo,
    script: { reference: refs.wallet },
    redeemer: { data: walletCloseRedeemer() },
  });
  const burning = mint.plutus({
    script: { reference: refs.wallet },
    policyId: d.wallet.scriptHash,
    redeemer: { data: walletBurnRedeemer() },
    assets: { [d.wallet.tokenName]: -1n },
  });
  return [
    unregister(budgetPolicyScript(d.budgetParams), refs.budgetPolicy),
    unregister(fundedDepositScript(d.depositParams), refs.fundedDeposit),
    replacingOne(replacingOne(fromLibrary, "spend", spending), "mint", burning),
  ];
}

function closingSettings(
  d: AccountDeployment,
  { name, utxo }: ClosingSettings,
  reference: UtxoInput,
): TxPart[] {
  const fromLibrary = closeParts({
    script: settingsScriptOf(d, name),
    settingsUtxo: utxo,
    applyAuth: quorumCredential(d.quorum),
    authorizer: QUORUM_AUTHORIZER,
  });
  const spending = spend.plutus({
    utxo,
    script: { reference },
    redeemer: { data: closeRedeemer() },
  });
  const burning = mint.plutus({
    script: { reference },
    policyId: d[name].scriptHash,
    redeemer: { data: burnRedeemer() },
    assets: { [SETTINGS_TOKEN_NAME]: -1n },
  });
  return replacingOne(replacingOne(fromLibrary, "spend", spending), "mint", burning);
}

async function closingTx(
  ctx: TxContext,
  d: AccountDeployment,
  walletUtxo: UTxO | undefined,
  settings: ClosingSettings[],
): Promise<BuiltTx> {
  const delegated: OwnRefName[] =
    walletUtxo === undefined ? [] : ["wallet", "budgetPolicy", "fundedDeposit"];
  const names = [...delegated, ...settings.map(({ name }) => name)];
  const [found, quorumRewards] = await Promise.all([
    referenceUtxos(ctx, d, names),
    rewardBalance(ctx, quorumRewardAddress(d.quorum, d.networkId)),
  ]);
  const refs = Object.fromEntries(names.map((name, k) => [name, found[k]!])) as Record<
    OwnRefName,
    UTxO
  >;
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const { params } = await builder.chain();
  const spent = settings.map(({ utxo }) => utxo);
  const burned = settings.map(({ name }) => d[name].scriptHash + SETTINGS_TOKEN_NAME);
  if (walletUtxo !== undefined) {
    spent.push(walletUtxo);
    burned.push(d.wallet.scriptHash + d.wallet.tokenName);
  }
  const returned = totalValue(spent, burned);
  // The ledger refunds to this transaction the deposit of each credential it unregisters.
  const refunds = walletUtxo === undefined ? 0n : 2n * BigInt(params.keyDeposit);
  returned.lovelace = (returned.lovelace ?? 0n) + quorumRewards + refunds;
  return builder.build(
    [
      quorumWitnessParts(d.quorum, d.networkId, quorumRewards),
      walletUtxo !== undefined && closingWallet(d, walletUtxo, refs),
      settings.map((closing) => closingSettings(d, closing, refs[closing.name])),
      output({ address: quorumAddress(d.quorum, d.networkId), value: returned }),
    ],
    { payer: ctx.payer },
  );
}

async function reclaimingReferences(
  ctx: TxContext,
  d: AccountDeployment,
  after?: BuiltTx,
): Promise<BuiltTx | undefined> {
  const own = [
    ...Object.entries(d.refs).flatMap(([name, ref]) => (name === "vesting" || !ref ? [] : [ref])),
    ...d.retiredRefs,
  ];
  const held = (await ctx.provider.fetchAddressUTxOs(d.refAddress)).filter((utxo) =>
    own.some((ref) => sameRef(ref, utxo.input)),
  );
  if (held.length === 0) return undefined;
  const change = after?.change[0];
  if (after !== undefined && change === undefined) {
    throw new Error("The close leaves its payer no change for the reclaim to spend");
  }
  const custody = allQuorumScript(d.quorum).cbor;
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  return builder.build(
    [
      held.map((utxo) => spend.native({ utxo, script: custody })),
      // Spending an output of the close keeps the reclaim from landing before the
      // close, which reads these scripts as reference inputs.
      change !== undefined && spend.pubKey({ utxo: change }),
      output({ address: quorumAddress(d.quorum, d.networkId), value: totalValue(held) }),
    ],
    { payer: ctx.payer, after: after === undefined ? [] : [after] },
  );
}

export async function buildClose(
  ctx: TxContext,
  d: AccountDeployment,
  options: { walletGone?: boolean } = {},
): Promise<string[]> {
  const [walletUtxo, ...found] = await Promise.all([
    findWalletUtxo(ctx, d),
    ...SETTINGS_NAMES.map((name) => findSettingsUtxo(ctx, d, d[name].scriptHash)),
  ]);
  if (walletUtxo !== undefined) {
    if (options.walletGone === true) {
      throw new Error(
        `The caller asserts that the wallet is gone, yet ${walletUtxo.input.txHash}#` +
          `${walletUtxo.input.outputIndex} still holds the wallet NFT: close the account ` +
          "without walletGone",
      );
    }
    await assertNoDelegatedRewards(ctx, d);
  } else if (options.walletGone !== true) {
    // Closing the Settings of a live wallet that the indexer hides would stop every Pay,
    // and no on-chain signal can rule that out: anyone can register funded_deposit again
    // once no wallet holds it (spec §9.8).
    throw new Error(
      `No UTxO at ${d.wallet.address} holds the wallet NFT. If the wallet was closed, ` +
        "migrated or never minted, call buildClose with { walletGone: true } to close its " +
        "Settings and reference scripts",
    );
  }
  const settings = SETTINGS_NAMES.flatMap((name, k) =>
    found[k] === undefined ? [] : [{ name, utxo: found[k]! }],
  );
  const built: BuiltTx[] = [];
  if (walletUtxo !== undefined || settings.length > 0) {
    built.push(await closingTx(ctx, d, walletUtxo, settings));
  }
  const reclaim = await reclaimingReferences(ctx, d, built[0]);
  if (reclaim !== undefined) built.push(reclaim);
  if (built.length === 0) {
    throw new Error(
      "Nothing of the account is left to close: its wallet, both Settings and its reference " +
        "scripts are gone",
    );
  }
  if (walletUtxo !== undefined) await assertFresh(ctx, [walletUtxo.input]);
  return built.map(({ tx }) => tx);
}

export async function buildMigrate(
  ctx: TxContext,
  d: AccountDeployment,
  next: AccountDeployment,
): Promise<string> {
  if (quorumCredential(next.quorum).hash === quorumCredential(d.quorum).hash) {
    throw new Error(
      "The new deployment has the same quorum as the account, and a migration moves the " +
        "account to another quorum",
    );
  }
  await assertNoDelegatedRewards(ctx, d);
  const delegated = [
    budgetPolicyScript(next.budgetParams),
    fundedDepositScript(next.depositParams),
  ];
  const registered = await Promise.all(
    delegated.map((script) => isRegistered(ctx, scriptRewardAddress(script, next.networkId))),
  );
  if (registered.includes(true)) {
    const taken = delegated.filter((_, k) => registered[k]).map(scriptHash);
    throw new PreregisteredError(
      `The credentials ${taken.join(", ")} of the new account were registered before its ` +
        "wallet was minted, so its Mint would fail: take back the Settings and reference " +
        "scripts it launched with buildClose(ctx, next, { walletGone: true }), then plan the " +
        "new account again with planAccount, which picks other seeds",
    );
  }
  const launched = await Promise.all(
    SETTINGS_NAMES.map((name) => findSettingsUtxo(ctx, next, next[name].scriptHash)),
  );
  const unlaunched = SETTINGS_NAMES.filter((_, k) => launched[k] === undefined);
  if (unlaunched.length > 0) {
    throw new Error(
      `The new account has no ${unlaunched.join(" or ")} UTxO: the transactions of ` +
        "prepareMigrationTxs launch both Settings, and they land before the migration",
    );
  }
  const names: OwnRefName[] = ["wallet", "budgetPolicy", "fundedDeposit"];
  const [{ walletUtxo }, oldRefs, newRefs, [oldRewards, newRewards]] = await Promise.all([
    fetchAccountState(ctx, d),
    referenceUtxos(ctx, d, names),
    referenceUtxos(ctx, next, names),
    rewardBalances(ctx, [
      quorumRewardAddress(d.quorum, d.networkId),
      quorumRewardAddress(next.quorum, next.networkId),
    ]),
  ]);
  const byName = ([wallet, budgetPolicy, fundedDeposit]: UTxO[]): DelegatedRefs => ({
    wallet: wallet!,
    budgetPolicy: budgetPolicy!,
    fundedDeposit: fundedDeposit!,
  });
  const value = totalValue([walletUtxo], [d.wallet.scriptHash + d.wallet.tokenName]);
  value.lovelace = (value.lovelace ?? 0n) + oldRewards + newRewards;
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const built = await builder.build(
    [
      quorumWitnessParts(d.quorum, d.networkId, oldRewards),
      quorumWitnessParts(next.quorum, next.networkId, newRewards),
      closingWallet(d, walletUtxo, byName(oldRefs)),
      mintingWallet(next, byName(newRefs), value),
    ],
    { payer: ctx.payer },
  );
  await assertFresh(ctx, [walletUtxo.input]);
  return built.tx;
}

export async function submitAccountTx(
  ctx: Pick<TxContext, "provider">,
  signedTx: string,
): Promise<string> {
  const inputs = core
    .deserializeTx(signedTx)
    .body()
    .inputs()
    .values()
    .map((input) => ({
      txHash: String(input.transactionId()),
      outputIndex: Number(input.index()),
    }));
  await assertFresh(ctx, inputs);
  return ctx.provider.submitTx(signedTx);
}

// A browser wallet gives its change address in hex, which deserializeAddress does not read.
function paymentKeyOf(address: string): string {
  const payment = core.Address.fromString(address)?.getProps().paymentPart;
  return payment?.type === core.CredentialType.KeyHash ? String(payment.hash) : "";
}

export function configWarnings(
  config: PolicyConfig,
  hotKey: string,
  feeAddress?: string,
): string[] {
  const warnings: string[] = [];
  if (config.payees.some((payee) => paymentKeyOf(payee) === hotKey)) {
    warnings.push(
      "The hot key is in payees, and the validator never pays a member of the account's " +
        "WalletConfig.",
    );
  }
  if (config.funders.includes(hotKey)) {
    warnings.push(
      "The hot key is in funders, so a leaked hot key could also deposit and keep the wallet " +
        "UTxO busy.",
    );
  }
  if (config.payroll.employees.some((e) => e.kind === "key" && e.hash === hotKey)) {
    warnings.push(
      "The hot key is in payroll employees, and the validator never pays payroll to a member " +
        "of the account's WalletConfig.",
    );
  }
  if (feeAddress !== undefined && config.payees.includes(feeAddress)) {
    warnings.push("The fee address is in payees, so a payment to it counts as a fee settlement.");
  }
  const { employees, startMargin } = config.payroll;
  if (employees.length > 0 && startMargin < MIN_START_MARGIN_MS) {
    const margin = `The payroll start margin of ${startMargin} ms`;
    warnings.push(
      startMargin < SLOT_MS
        ? `${margin} is under one slot (${SLOT_MS} ms), so every payroll payment fails.`
        : `${margin} is under five minutes, so a payroll payment has little time to land.`,
    );
  }
  return warnings;
}
