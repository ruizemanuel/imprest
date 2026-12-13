import {
  applyParts,
  applyRedeemer,
  burnRedeemer,
  closeParts,
  closeRedeemer,
  proposalTiming,
  proposeParts,
  proposeRedeemer,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  type WalletConfig,
  walletBurnRedeemer,
  walletCloseParts,
  walletCloseRedeemer,
  walletConfigToData,
  walletUpdatePermissionsParts,
  walletUpdatePermissionsRedeemer,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  certificate,
  type Data,
  minCoin,
  mint,
  output,
  type PartEntry,
  type PlutusScript,
  serializeData,
  spend,
  TxBuilder,
  type TxPart,
  type UTxO,
  type UtxoInput,
} from "@meshsdk/core";

import {
  assertSettleable,
  delegatedHashes,
  type DelegatedRefs,
  findSettingsUtxo,
  findWalletUtxo,
  mintingWallet,
  type OwnRefName,
  publishByReference,
  quorumWithdrawal,
  referenceUtxos,
  sameRef,
  settingsParams,
  slotStart,
  WALLET_OUTPUT,
  walletDatumOf,
  walletScript,
} from "./account-parts.js";
import {
  type AccountDeployment,
  fetchAccountState,
  PreregisteredError,
  RewardsPendingError,
  settingsUtxo,
  totalValue,
} from "./account.js";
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
  type BudgetParams,
  dataFromJson,
  EMPTY_STATE,
  HASH_HEX,
  type PolicyConfig,
  policyConfigToData,
  settingsDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";
import { assertConfigWithinLimits, assertSettleThresholdsWithinLimits } from "./limits.js";
import { assertParamsValid } from "./params.js";
import {
  allQuorumScript,
  QUORUM_AUTHORIZER,
  quorumAddress,
  quorumCredential,
  quorumRewardAddress,
  quorumWitnessParts,
} from "./quorum.js";
import {
  budgetPolicyScript,
  fundedDepositScript,
  policySettingsScript,
  scriptHash,
  scriptRewardAddress,
} from "./scripts.js";
import { publishReferenceScripts } from "./store.js";
import { assertFresh, replacingOne } from "./txbuild.js";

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

const SETTINGS_NAMES: SettingsName[] = ["accountSettings", "policySettings"];

type ClosingSettings = { name: SettingsName; utxo: UTxO };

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
