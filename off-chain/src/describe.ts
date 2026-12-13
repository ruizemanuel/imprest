import {
  SETTINGS_TOKEN_NAME,
  vestingScriptAddress,
  type WalletConfig,
} from "@contracts-library/meshjs";
import {
  core,
  type NetworkInput,
  resolveTxHash,
  signedKeyHashes,
  timeAt,
  type UTxO,
} from "@meshsdk/core";

import type { AccountDeployment } from "./account.js";
import { isFrozen } from "./checks.js";
import {
  type AssetAmount,
  type PolicyConfig,
  policyConfigFromJson,
  settingsDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";
import { integerOf, parsedJson, show, strictJson } from "./json.js";
import { type Quorum, quorumAddress } from "./quorum.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash, scriptRewardAddress } from "./scripts.js";
import { adaText, durationText } from "./text.js";

export const TX_ACTIONS = [
  "propose-account",
  "apply-account",
  "propose-policy",
  "apply-policy",
  "pay",
  "deposit",
  "cancel",
  "swap",
  "close",
  "migrate",
  "sweep",
  "publish-instance",
  "other",
] as const;

export type TxAction = (typeof TX_ACTIONS)[number];

export type OutputRole =
  | "wallet"
  | "quorum"
  | "fee"
  | "payee"
  | "vesting"
  | "settings"
  | "references"
  | "other";

export type SettingsChange =
  | { settings: "account"; current: WalletConfig; next: WalletConfig | null; nextApply: number | null }
  | { settings: "policy"; current: PolicyConfig; next: PolicyConfig | null; nextApply: number | null };

export type InputKind = "spend" | "collateral" | "reference";

export type InputSummary = {
  ref: string;
  kind: InputKind;
  address?: string;
  role?: OutputRole;
  value?: AssetAmount[];
};

export type ResolvedInput = { ref: string; address: string; value: AssetAmount[] };

export type CloseCheck = "to-quorum" | "elsewhere" | "unread";

export type OutputSummary = { address: string; role: OutputRole; value: AssetAmount[] };

export type TxSummary = {
  action: TxAction;
  isValid: boolean;
  inputs: InputSummary[];
  outputs: OutputSummary[];
  collateralReturn?: OutputSummary;
  totalCollateral?: bigint;
  withdrawals: { rewardAddress: string; amount: bigint }[];
  certificates: string[];
  votes: string[];
  minted: AssetAmount[];
  validFrom?: number;
  validUntil?: number;
  requiredSigners: string[];
  fee: bigint;
  settingsChanges: SettingsChange[];
  settingsLaunched: boolean;
  closeCheck?: CloseCheck;
};

export const ENVELOPE_NETWORKS = ["preprod", "preview", "mainnet"] as const;

export type TxEnvelope = {
  version: 1;
  network: (typeof ENVELOPE_NETWORKS)[number];
  account: string;
  action: TxAction;
  tx: string;
  applyAfter?: number;
};

export class TxExpiredError extends Error {
  override readonly name = "TxExpiredError";

  constructor(readonly validUntil: number) {
    super(
      `This transaction could land only until ${new Date(validUntil).toISOString()}, and that ` +
        "time has passed: build it again and pass the new one around for signatures.",
    );
  }
}

export class EnvelopeMismatchError extends Error {
  override readonly name = "EnvelopeMismatchError";
}

export class MarkedInvalidError extends Error {
  override readonly name = "MarkedInvalidError";

  constructor() {
    super(
      "This transaction is marked invalid, so the ledger would apply none of it and take its " +
        "collateral instead. No builder of this account makes one: do not sign or send it.",
    );
  }
}

export function assertMarkedValid(txHex: string): void {
  if (!core.deserializeTx(txHex).isValid()) throw new MarkedInvalidError();
}

const ADA = { policyId: "", assetName: "" };
const HEX = /^(?:[0-9a-f]{2})+$/;

const defaultNetwork = (networkId: 0 | 1): NetworkInput =>
  networkId === 1 ? "mainnet" : "preprod";

const refText = ({ txHash, outputIndex }: { txHash: string; outputIndex: number }) =>
  `${txHash}#${outputIndex}`;

const inputText = (input: core.TransactionInput) =>
  `${input.transactionId()}#${Number(input.index())}`;

function valueOf(value: core.Value): AssetAmount[] {
  const tokens = [...(value.multiasset() ?? new Map()).entries()]
    .map(([unit, amount]) => ({
      asset: { policyId: String(unit).slice(0, 56), assetName: String(unit).slice(56) },
      amount: BigInt(amount),
    }))
    .sort((a, b) =>
      a.asset.policyId + a.asset.assetName < b.asset.policyId + b.asset.assetName ? -1 : 1,
    );
  return [{ asset: ADA, amount: value.coin() }, ...tokens];
}

export function resolvedOf(utxo: UTxO): ResolvedInput {
  const tokens = utxo.output.amount
    .filter(({ unit }) => unit !== "lovelace")
    .map(({ unit, quantity }) => ({
      asset: { policyId: unit.slice(0, 56), assetName: unit.slice(56) },
      amount: BigInt(quantity),
    }))
    .sort((a, b) =>
      a.asset.policyId + a.asset.assetName < b.asset.policyId + b.asset.assetName ? -1 : 1,
    );
  const lovelace = utxo.output.amount.find(({ unit }) => unit === "lovelace")?.quantity ?? "0";
  return {
    ref: refText(utxo.input),
    address: utxo.output.address,
    value: [{ asset: ADA, amount: BigInt(lovelace) }, ...tokens],
  };
}

export function pendingOutputs(txHex: string): ResolvedInput[] {
  const txHash = resolveTxHash(txHex);
  return core
    .deserializeTx(txHex)
    .body()
    .outputs()
    .map((o, outputIndex) => ({
      ref: refText({ txHash, outputIndex }),
      address: o.address().toBech32(),
      value: valueOf(o.amount()),
    }));
}

const unitOf = ({ asset }: AssetAmount) => asset.policyId + asset.assetName;

function totals(values: readonly AssetAmount[][]): Map<string, bigint> {
  const sum = new Map<string, bigint>();
  for (const value of values) {
    for (const entry of value) sum.set(unitOf(entry), (sum.get(unitOf(entry)) ?? 0n) + entry.amount);
  }
  return sum;
}

export type OwnSpend = {
  refs: string[];
  collateral: string[];
  unread: string[];
  leaves: AssetAmount[];
  atRisk: AssetAmount[];
  withdrawals: { rewardAddress: string; amount: bigint }[];
  certificates: string[];
  votes: string[];
  minted: AssetAmount[];
  keysUnconfirmed: boolean;
};

export const accountPolicies = (d: AccountDeployment): string[] => [
  d.wallet.scriptHash,
  d.accountSettings.scriptHash,
  d.policySettings.scriptHash,
];

function beyond(out: Map<string, bigint>, back: Map<string, bigint>): AssetAmount[] {
  return [...out].flatMap(([unit, amount]) => {
    const net = amount - (back.get(unit) ?? 0n);
    const asset = { policyId: unit.slice(0, 56), assetName: unit.slice(56) };
    return net > 0n ? [{ asset, amount: net }] : [];
  });
}

// An input whose output was not read may be the signer's, such as the change of a transaction
// of theirs still gathering signatures, so it is reported until the caller reads it. A wallet
// asked for a partial signature may sign with every key it holds, its stake and DRep keys too.
export function ownSpend(
  txHex: string,
  key: string,
  o: {
    read: readonly ResolvedInput[];
    own?: readonly ResolvedInput[];
    keys?: readonly string[];
    stakeKeysUnknown?: boolean;
    voteKeysUnknown?: boolean;
    policies?: readonly string[];
  },
): OwnSpend {
  const body = core.deserializeTx(txHex).body();
  const own = o.own ?? [];
  const keys = new Set([key, ...(o.keys ?? [])]);
  const heldBy = (address: string) => keys.has(paymentKey(address) ?? "");
  const held = (hash: string | undefined) => hash !== undefined && keys.has(hash);
  const signedFor = (unknown: boolean | undefined) => (hash: string | undefined) =>
    hash !== undefined && (unknown === true || keys.has(hash));
  const origins = new Map([...o.read, ...own].map((input) => [input.ref, input]));
  const mine = new Set(
    [...own, ...o.read.filter(({ address }) => heldBy(address))].map(({ ref }) => ref),
  );
  const spent = body.inputs().values().map(inputText);
  const pledged = (body.collateral()?.values() ?? []).map(inputText);
  const refs = spent.filter((ref) => mine.has(ref));
  const collateral = pledged.filter((ref) => mine.has(ref));
  const unread = [...new Set([...spent, ...pledged])].filter((ref) => !origins.has(ref));
  const toKey = (outputs: readonly core.TransactionOutput[]) =>
    totals(
      outputs
        .filter((output) => heldBy(output.address().toBech32()))
        .map((output) => valueOf(output.amount())),
    );
  const returned = body.collateralReturn();
  const valueAt = (refs: string[]) => totals(refs.map((ref) => origins.get(ref)!.value));
  const byStakeKey = signedFor(o.stakeKeysUnknown);
  const byVoteKey = signedFor(o.voteKeysUnknown);
  const withdrawn = [...(body.withdrawals() ?? new Map()).entries()].filter(([account]) =>
    byStakeKey(stakeKey(String(account))),
  );
  const certified = (body.certs()?.values() ?? []).filter((cert) => certificateKeys(cert).some(byStakeKey));
  const voted = votingOf(body).filter(({ voter }) => byVoteKey(keyHashOf(voter.credential)));
  const keysUnconfirmed = [
    ...withdrawn.map(([account]) => [stakeKey(String(account))]),
    ...certified.map(certificateKeys),
    ...voted.map(({ voter }) => [keyHashOf(voter.credential)]),
  ].some((hashes) => !hashes.some(held));
  // A native policy may need the wallet's key, and a redeemer does not rule one out: the
  // witness set is not signed. Only the account's own policies mint without asking.
  const policies = new Set(o.policies ?? []);
  const minted = [...(body.mint() ?? new Map()).entries()]
    .map(([unit, amount]) => ({
      asset: { policyId: String(unit).slice(0, 56), assetName: String(unit).slice(56) },
      amount: BigInt(amount),
    }))
    .filter(({ asset }) => !policies.has(asset.policyId));
  return {
    refs,
    collateral,
    unread,
    leaves: beyond(valueAt(refs), toKey(body.outputs())),
    atRisk: beyond(valueAt(collateral), toKey(returned === undefined ? [] : [returned])),
    withdrawals: withdrawn.map(([account, amount]) => ({ rewardAddress: String(account), amount: BigInt(amount) })),
    certificates: certified.map((cert) => certificateText(cert, new Map())),
    votes: voted.flatMap(voteTexts),
    minted,
    keysUnconfirmed,
  };
}

const keyHashOf = (credential: { type: number; hash: string } | undefined) =>
  credential?.type === core.CredentialType.KeyHash ? String(credential.hash) : undefined;

function paymentKey(address: string): string | undefined {
  try {
    return keyHashOf(core.Address.fromBech32(address).getProps().paymentPart);
  } catch {
    return undefined;
  }
}

// A reward address keeps its stake credential where other addresses keep the payment part.
function stakeKey(rewardAddress: string): string | undefined {
  try {
    const props = core.Address.fromBech32(rewardAddress).getProps();
    return props.type === core.AddressType.RewardKey ? keyHashOf(props.paymentPart) : undefined;
  } catch {
    return undefined;
  }
}

type CredentialCore = { type: number; hash: string };

type CertificateCore = {
  __typename: string;
  stakeCredential?: CredentialCore;
  dRepCredential?: CredentialCore;
  coldCredential?: CredentialCore;
  poolId?: string;
  dRep?: CredentialCore | { __typename: string };
  epoch?: number;
  poolParameters?: { id?: string; owners?: string[] };
};

function certificateKeys(cert: core.Certificate): string[] {
  const { stakeCredential, dRepCredential, coldCredential, poolParameters } =
    cert.toCore() as CertificateCore;
  return [
    ...[stakeCredential, dRepCredential, coldCredential].map(keyHashOf),
    ...(poolParameters?.owners ?? []).map(stakeKey),
  ].filter((hash): hash is string => hash !== undefined);
}

function dRepText(dRep: NonNullable<CertificateCore["dRep"]>): string {
  if ("hash" in dRep) return `the DRep ${dRep.hash}`;
  if (dRep.__typename === "AlwaysAbstain") return "always abstain";
  return dRep.__typename === "AlwaysNoConfidence" ? "always no confidence" : dRep.__typename;
}

function certificateText(cert: core.Certificate, names: Map<string, string>): string {
  const c = cert.toCore() as CertificateCore;
  const kind = c.__typename;
  if (c.stakeCredential !== undefined) {
    const { hash } = c.stakeCredential;
    const name = names.get(hash);
    const credential = `the staking credential ${hash}${name === undefined ? "" : ` (${name})`}`;
    if (/UnRegistration|Deregistration/.test(kind)) return `unregister ${credential}`;
    const delegated = [
      ...(c.poolId === undefined ? [] : [`its stake to the pool ${c.poolId}`]),
      ...(c.dRep === undefined ? [] : [`its vote to ${dRepText(c.dRep)}`]),
    ].join(" and ");
    if (/Registration/.test(kind)) {
      return `register ${credential}${delegated === "" ? "" : ` and delegate ${delegated}`}`;
    }
    return delegated === "" ? `${kind} for ${credential}` : `delegate, for ${credential}, ${delegated}`;
  }
  if (c.dRepCredential !== undefined) {
    const verb = /^Unregister/.test(kind) ? "unregister" : /^Update/.test(kind) ? "update" : "register";
    return `${verb} the DRep ${c.dRepCredential.hash}`;
  }
  if (c.poolParameters !== undefined) return `register the pool ${c.poolParameters.id ?? ""}`.trim();
  if (c.poolId !== undefined) {
    return `retire the pool ${c.poolId}${c.epoch === undefined ? "" : ` at epoch ${c.epoch}`}`;
  }
  if (c.coldCredential !== undefined) return `${kind} for the committee member ${c.coldCredential.hash}`;
  return kind;
}

type Voting = { voter: { __typename: string; credential: CredentialCore }; votes: VoteCore[] };
type VoteCore = { actionId: { id: string; actionIndex: number }; votingProcedure: { vote: number } };

const VOTERS: Record<string, string> = {
  dRepKeyHash: "the DRep",
  dRepScriptHash: "the DRep script",
  stakePoolKeyHash: "the pool",
  ccHotKeyHash: "the committee hot key",
  ccHotScriptHash: "the committee hot script",
};
const VOTES = ["no", "yes", "abstain"];

const votingOf = (body: core.TransactionBody): Voting[] =>
  (body.votingProcedures()?.toCore() ?? []) as Voting[];

function voteTexts({ voter, votes }: Voting): string[] {
  const who = `${VOTERS[voter.__typename] ?? voter.__typename} ${voter.credential.hash}`;
  return votes.map(
    ({ actionId, votingProcedure }) =>
      `${who} votes ${VOTES[votingProcedure.vote] ?? votingProcedure.vote} on the governance action ` +
      `${actionId.id}#${actionId.actionIndex}`,
  );
}

function settingsChangeOf(
  d: AccountDeployment,
  settings: "account" | "policy",
  datumCbor: string,
): SettingsChange {
  const { current, next, nextApply } = settingsDatumFromCbor(datumCbor);
  if (settings === "account") {
    return {
      settings,
      current: walletConfigFromJson(current),
      next: next === null ? null : walletConfigFromJson(next),
      nextApply,
    };
  }
  return {
    settings,
    current: policyConfigFromJson(current, d.networkId),
    next: next === null ? null : policyConfigFromJson(next, d.networkId),
    nextApply,
  };
}

export function applyAfterOf(s: Pick<TxSummary, "action" | "settingsChanges">): number | undefined {
  const [change] = s.settingsChanges;
  if ((s.action !== "propose-account" && s.action !== "propose-policy") || change === undefined) return undefined;
  return change.nextApply ?? undefined;
}

export function describeTx(
  txHex: string,
  d: AccountDeployment,
  network: NetworkInput = defaultNetwork(d.networkId),
  resolved: readonly ResolvedInput[] = [],
): TxSummary {
  const tx = core.deserializeTx(txHex);
  const body = tx.body();
  const isValid = tx.isValid();
  const { networkId } = d;
  const settingsAt = new Map<string, "account" | "policy">([
    [core.scriptHashToBech32(d.accountSettings.scriptHash, undefined, networkId), "account"],
    [core.scriptHashToBech32(d.policySettings.scriptHash, undefined, networkId), "policy"],
  ]);
  const budget = budgetPolicyScript(d.budgetParams);
  const deposit = fundedDepositScript(d.depositParams);
  const budgetReward = scriptRewardAddress(budget, networkId);
  const depositReward = scriptRewardAddress(deposit, networkId);
  const quorumAt = quorumAddress(d.quorum, networkId);
  const vestingAt = vestingScriptAddress(networkId);

  const minted = new Map(
    [...(body.mint() ?? new Map()).entries()].map(([unit, n]) => [String(unit), BigInt(n)]),
  );
  const withdrawals = [...(body.withdrawals() ?? new Map()).entries()].map(([account, n]) => ({
    rewardAddress: String(account),
    amount: BigInt(n),
  }));
  const names = new Map([
    [scriptHash(budget), "this account's budget_policy"],
    [scriptHash(deposit), "this account's funded_deposit"],
  ]);
  const certificates = (body.certs()?.values() ?? []).map((cert) => certificateText(cert, names));
  const requiredSigners = (body.requiredSigners()?.values() ?? []).map((key) => String(key.value()));
  const raw = body.outputs().map((o) => ({
    address: o.address().toBech32(),
    value: valueOf(o.amount()),
    datum: o.datum()?.asInlineData()?.toCbor(),
    script: o.scriptRef()?.hash(),
  }));

  const settingsChanges = raw.flatMap(({ address, datum }) => {
    const settings = settingsAt.get(address);
    return settings === undefined || datum === undefined ? [] : [settingsChangeOf(d, settings, datum)];
  });
  const settingsChange = settingsChanges.length === 1 ? settingsChanges[0] : undefined;
  const walletNft = d.wallet.scriptHash + d.wallet.tokenName;
  const settingsTokens = [d.accountSettings.scriptHash, d.policySettings.scriptHash].map((policy) =>
    minted.get(policy + SETTINGS_TOKEN_NAME),
  );
  const settingsBurned = settingsTokens.some((n) => n === -1n);
  const settingsLaunched = settingsTokens.every((n) => n === 1n);
  const ownRefs = new Set(
    [
      ...Object.entries(d.refs).flatMap(([name, ref]) => (name === "vesting" || !ref ? [] : [ref])),
      ...d.retiredRefs,
    ].map(refText),
  );
  const spendsOwnRefs = body
    .inputs()
    .values()
    .some((input) => ownRefs.has(inputText(input)));
  const readsVesting =
    d.refs.vesting !== undefined &&
    (body.referenceInputs()?.values() ?? []).some(
      (input) => inputText(input) === refText(d.refs.vesting!),
    );
  const paysTo = (address: string) => raw.some((o) => o.address === address);
  const withdrawsFrom = (address: string) => withdrawals.some((w) => w.rewardAddress === address);
  const mintsAnything = [...minted.values()].some((n) => n > 0n);

  const action: TxAction = !isValid
    ? "other"
    : minted.get(walletNft) === -1n
      ? mintsAnything
        ? "migrate"
        : "close"
      : settingsBurned || spendsOwnRefs
        ? "close"
        : mintsAnything || settingsChanges.length > 1
          ? "other"
          : settingsChange !== undefined
            ? `${settingsChange.next === null ? "apply" : "propose"}-${settingsChange.settings}`
            : certificates.length > 0 && paysTo(d.wallet.address)
              ? "swap"
              : withdrawsFrom(depositReward) && paysTo(d.wallet.address)
                ? "deposit"
                : withdrawsFrom(budgetReward) && paysTo(d.wallet.address)
                  ? "pay"
                  : readsVesting && paysTo(quorumAt)
                    ? "cancel"
                    : withdrawsFrom(budgetReward)
                      ? "sweep"
                      : raw.some((o) => o.address === d.refAddress && o.script !== undefined)
                        ? "publish-instance"
                        : "other";

  const signers = new Set(requiredSigners);
  const placeOf = (address: string): OutputRole => {
    if (address === d.wallet.address) return "wallet";
    if (address === quorumAt) return "quorum";
    if (address === d.budgetParams.feeAddress) return "fee";
    if (address === vestingAt) return "vesting";
    if (settingsAt.has(address)) return "settings";
    if (address === d.refAddress) return "references";
    return "other";
  };
  const roleOf = (address: string): OutputRole => {
    const place = placeOf(address);
    const key = paymentKey(address);
    return place === "other" && action === "pay" && !(key !== undefined && signers.has(key))
      ? "payee"
      : place;
  };

  const origins = new Map(resolved.map((input) => [input.ref, input]));
  const inputOf = (kind: InputKind) => (input: core.TransactionInput): InputSummary => {
    const ref = inputText(input);
    const origin = origins.get(ref);
    if (origin !== undefined) {
      return { ref, kind, address: origin.address, role: placeOf(origin.address), value: origin.value };
    }
    return ownRefs.has(ref) ? { ref, kind, role: "references" } : { ref, kind };
  };
  const inputs = [
    ...body.inputs().values().map(inputOf("spend")),
    ...(body.collateral()?.values() ?? []).map(inputOf("collateral")),
    ...(body.referenceInputs()?.values() ?? []).map(inputOf("reference")),
  ];
  const outputs = raw.map(({ address, value }) => ({ address, role: roleOf(address), value }));
  const returned = body.collateralReturn();
  const returnedTo = returned?.address().toBech32();
  const totalCollateral = body.totalCollateral();

  const from = body.validityStartInterval();
  const until = body.ttl();
  return {
    action,
    isValid,
    inputs,
    outputs,
    ...(returned === undefined || returnedTo === undefined
      ? {}
      : {
          collateralReturn: {
            address: returnedTo,
            role: placeOf(returnedTo),
            value: valueOf(returned.amount()),
          },
        }),
    ...(totalCollateral === undefined ? {} : { totalCollateral: BigInt(totalCollateral) }),
    withdrawals,
    certificates,
    votes: votingOf(body).flatMap(voteTexts),
    minted: [...minted].map(([unit, amount]) => ({
      asset: { policyId: unit.slice(0, 56), assetName: unit.slice(56) },
      amount,
    })),
    ...(from === undefined ? {} : { validFrom: timeAt(network, Number(from)) }),
    ...(until === undefined ? {} : { validUntil: timeAt(network, Number(until)) }),
    requiredSigners,
    fee: body.fee(),
    settingsChanges,
    settingsLaunched,
    ...(action === "close" ? { closeCheck: closeCheckOf(inputs, outputs, minted) } : {}),
  };
}

// What a close spends from the quorum's address or from a vesting has to reach the quorum too,
// or a close could carry the quorum's own funds away under the same headline.
const RETURNED_IN_CLOSE = new Set<OutputRole>(["wallet", "settings", "references", "quorum", "vesting"]);

function closeCheckOf(
  inputs: readonly InputSummary[],
  outputs: readonly TxSummary["outputs"][number][],
  minted: ReadonlyMap<string, bigint>,
): CloseCheck {
  const spent = inputs.filter(({ kind }) => kind === "spend");
  if (spent.some(({ value }) => value === undefined)) return "unread";
  const own = spent.filter(({ role }) => role !== undefined && RETURNED_IN_CLOSE.has(role));
  const held = totals(own.map(({ value }) => value!));
  const received = totals(outputs.filter(({ role }) => role === "quorum").map(({ value }) => value));
  for (const [unit, amount] of held) {
    const left = amount + (minted.get(unit) ?? 0n);
    if (left > 0n && (received.get(unit) ?? 0n) < left) return "elsewhere";
  }
  return "to-quorum";
}

export async function signatureProgress(
  txHex: string,
  quorum: Quorum,
): Promise<{ signed: string[]; missing: string[]; threshold: number; enough: boolean }> {
  const keys = new Set(await signedKeyHashes(txHex));
  const signed = quorum.members.filter((member) => keys.has(member));
  const missing = quorum.members.filter((member) => !keys.has(member));
  return { signed, missing, threshold: quorum.threshold, enough: signed.length >= quorum.threshold };
}

export function txValidUntil(
  txHex: string,
  network: NetworkInput = "preprod",
): number | undefined {
  const until = core.deserializeTx(txHex).body().ttl();
  return until === undefined ? undefined : timeAt(network, Number(until));
}

// The ledger takes a transaction only while its slot is below the upper bound.
export function txExpired(txHex: string, now: number, network: NetworkInput = "preprod"): boolean {
  const until = txValidUntil(txHex, network);
  return until !== undefined && now >= until;
}

export function assertUnexpired(txHex: string, now: number, network?: NetworkInput): void {
  const until = txValidUntil(txHex, network);
  if (until !== undefined && now >= until) throw new TxExpiredError(until);
}

const unitText = ({ policyId, assetName }: AssetAmount["asset"]) =>
  policyId === "" ? "ADA" : policyId + assetName;

const amountText = ({ asset, amount }: AssetAmount) =>
  asset.policyId === "" ? `${adaText(amount)} ADA` : `${amount} ${unitText(asset)}`;

const listText = (items: readonly string[]) => (items.length === 0 ? "none" : items.join(", "));

function signersText(config: WalletConfig): string {
  if (isFrozen(config)) return "frozen, no key can pay.";
  return `${config.members.join(", ")}, ${config.threshold} of ${config.members.length} signs a payment.`;
}

function policyLines(c: PolicyConfig): string[] {
  const { payroll } = c;
  return [
    `  Budgets per period: ${listText(c.budgets.map(amountText))}.`,
    `  Payees: ${listText(c.payees)}.`,
    `  Employees: ${listText(payroll.employees.map(({ kind, hash }) => (kind === "key" ? hash : `script ${hash}`)))}.`,
    `  Vestings last ${durationText(payroll.minDuration)} to ${durationText(payroll.maxDuration)} and start ` +
      `within ${durationText(payroll.startMargin)} of the payment; the quorum can take back what is ` +
      `unclaimed ${durationText(payroll.recoveryGrace)} after one ends.`,
    `  A payment's network fee may be at most ${adaText(c.maxTxFee)} ADA.`,
    `  Funders: ${listText(c.funders)}.`,
  ];
}

function headline(s: TxSummary): string {
  const change = s.settingsChanges.length === 1 ? s.settingsChanges[0] : undefined;
  switch (s.action) {
    case "propose-account": {
      if (change?.settings !== "account" || change.next === null) return "Propose a new hot key";
      if (isFrozen(change.next)) return "Propose freezing the hot key";
      if (isFrozen(change.current)) return "Propose unfreezing the account with a new hot key";
      return "Propose a new hot key";
    }
    case "apply-account":
      return change?.settings === "account" && isFrozen(change.current)
        ? "Apply the freeze the quorum proposed"
        : "Apply the hot key the quorum proposed";
    case "propose-policy":
      return "Propose a new policy";
    case "apply-policy":
      return "Apply the policy the quorum proposed";
    case "pay":
      return "Pay from the account with its hot key";
    case "deposit":
      return "Deposit into the account";
    case "cancel":
      return "Take back what is unclaimed of a payroll vesting, for the quorum";
    case "swap":
      return "Swap the account's budget_policy instance";
    case "close":
      return s.closeCheck === "to-quorum"
        ? "Close the account: everything it holds goes to the quorum"
        : s.closeCheck === "elsewhere"
          ? "Close the account, and not everything it holds goes to the quorum: read the outputs"
          : "Close the account. Its inputs were not read, so only the outputs show where its value goes";
    case "migrate":
      return "Migrate the account to a new quorum";
    case "sweep":
      return "Sweep the stray rewards of the account's budget_policy";
    case "publish-instance":
      return "Publish the reference script of a new budget_policy instance";
    case "other":
      if (!s.isValid) {
        return (
          "A transaction marked invalid, which would only take its collateral: no builder of " +
          "this account makes one"
        );
      }
      if (s.settingsChanges.length < 2) return "A transaction the account file does not describe";
      return s.settingsLaunched
        ? "Launch both Settings of the account, as its creation or a migration does"
        : "A transaction that changes both Settings at once, which no builder of this account makes";
  }
}

function changeLines(change: SettingsChange): string[] {
  if (change.settings === "account") {
    if (change.next === null) return [`Hot key from now on: ${signersText(change.current)}`];
    return [`Hot key now: ${signersText(change.current)}`, `Proposed: ${signersText(change.next)}`];
  }
  if (change.next === null) return ["Policy from now on:", ...policyLines(change.current)];
  return ["Policy now:", ...policyLines(change.current), "Proposed policy:", ...policyLines(change.next)];
}

const outputLine = (o: OutputSummary) =>
  `  ${o.role.padEnd(12)}${o.address}  ${o.value.map(amountText).join(", ")}`;

export function formatTxSummary(s: TxSummary): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  const lines = [`${headline(s)}.`];
  for (const change of s.settingsChanges) lines.push(...changeLines(change));
  if (s.validFrom !== undefined && s.validUntil !== undefined) {
    lines.push(`Valid from ${iso(s.validFrom)} until ${iso(s.validUntil)}.`);
  } else if (s.validFrom !== undefined) {
    lines.push(`Valid from ${iso(s.validFrom)}.`);
  } else if (s.validUntil !== undefined) {
    lines.push(`Valid until ${iso(s.validUntil)}.`);
  }
  lines.push("Inputs:");
  for (const i of s.inputs) {
    const origin =
      i.address === undefined
        ? i.role === undefined
          ? "not read"
          : `${i.role}, not read`
        : `${i.role}  ${i.address}  ${i.value!.map(amountText).join(", ")}`;
    lines.push(`  ${i.kind.padEnd(12)}${i.ref}  ${origin}`);
  }
  lines.push("Outputs:");
  for (const o of s.outputs) lines.push(outputLine(o));
  if (s.collateralReturn !== undefined) {
    lines.push("Collateral return, if a script fails:", outputLine(s.collateralReturn));
  }
  if (s.totalCollateral !== undefined) {
    lines.push(`Total collateral, taken if a script fails: ${adaText(s.totalCollateral)} ADA.`);
  }
  if (s.withdrawals.length > 0) {
    lines.push("Withdrawals:");
    for (const w of s.withdrawals) lines.push(`  ${w.rewardAddress}  ${adaText(w.amount)} ADA`);
  }
  if (s.certificates.length > 0) {
    lines.push("Certificates:");
    for (const c of s.certificates) lines.push(`  ${c}`);
  }
  if (s.votes.length > 0) {
    lines.push("Votes:");
    for (const v of s.votes) lines.push(`  ${v}`);
  }
  if (s.minted.length > 0) {
    lines.push("Minted and burned:");
    for (const { asset, amount } of s.minted) {
      lines.push(`  ${amount < 0n ? "burns" : "mints"} ${amount < 0n ? -amount : amount} ${unitText(asset)}`);
    }
  }
  if (s.requiredSigners.length > 0) {
    lines.push(`Required signers: ${s.requiredSigners.join(", ")}.`);
  }
  lines.push(`Network fee: ${adaText(s.fee)} ADA.`);
  return lines.join("\n");
}

const ENVELOPE = strictJson("a transaction envelope", "The envelope");
const ENVELOPE_FIELDS = ["version", "network", "account", "action", "tx"] as const;

export function envelopeToJson(e: TxEnvelope): string {
  const { version, network, account, action, tx, applyAfter } = e;
  const ordered = { version, network, account, action, tx, ...(applyAfter === undefined ? {} : { applyAfter }) };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export function envelopeFromJson(text: string): TxEnvelope {
  const value = parsedJson(text, "The envelope");
  const given = ENVELOPE.objectOf("", value);
  const names = Object.hasOwn(given, "applyAfter")
    ? [...ENVELOPE_FIELDS, "applyAfter"]
    : [...ENVELOPE_FIELDS];
  const fields = ENVELOPE.fieldsOf("", value, names);
  if (fields.version !== 1) throw new Error(`version must be 1, got ${show(fields.version)}`);
  const network = fields.network as TxEnvelope["network"];
  if (!ENVELOPE_NETWORKS.includes(network)) {
    throw new Error(
      `network must be one of ${ENVELOPE_NETWORKS.join(", ")}, got ${show(fields.network)}`,
    );
  }
  let accountNetwork: number;
  try {
    accountNetwork = core.Address.fromBech32(fields.account as string).getNetworkId();
  } catch {
    throw new Error(`account must be a bech32 address, got ${show(fields.account)}`);
  }
  if ((accountNetwork === 1) !== (network === "mainnet")) {
    throw new Error(`account is on network ${accountNetwork}, and the envelope is for ${network}`);
  }
  const action = fields.action as TxAction;
  if (!TX_ACTIONS.includes(action)) {
    throw new Error(`action must be one of ${TX_ACTIONS.join(", ")}, got ${show(fields.action)}`);
  }
  const { tx } = fields;
  let parsed = false;
  if (typeof tx === "string" && HEX.test(tx)) {
    try {
      core.deserializeTx(tx);
      parsed = true;
    } catch {
      parsed = false;
    }
  }
  if (!parsed) throw new Error("tx must be a transaction in CBOR hex");
  const envelope: TxEnvelope = {
    version: 1,
    network,
    account: fields.account as string,
    action,
    tx: tx as string,
  };
  if (Object.hasOwn(fields, "applyAfter")) {
    envelope.applyAfter = integerOf("applyAfter", fields.applyAfter, 0);
  }
  return envelope;
}

// What a signer is shown is read from the transaction itself, never from the envelope's labels.
export function envelopeSummary(
  e: TxEnvelope,
  d: AccountDeployment,
  network?: NetworkInput,
  resolved: readonly ResolvedInput[] = [],
): TxSummary {
  if (e.account !== d.wallet.address) {
    throw new EnvelopeMismatchError(
      `The envelope is for the account ${e.account}, and the account file is for ` +
        `${d.wallet.address}: open the file of the account it names.`,
    );
  }
  const summary = describeTx(e.tx, d, network, resolved);
  if (summary.action !== e.action) {
    throw new EnvelopeMismatchError(
      `The envelope calls its transaction ${e.action}, and the transaction is ${summary.action}: ` +
        "do not sign it.",
    );
  }
  const applyAfter = applyAfterOf(summary);
  if (e.applyAfter !== undefined && e.applyAfter !== applyAfter) {
    const says = applyAfter === undefined ? "proposes no change" : `says from ${dateText(applyAfter)}`;
    throw new EnvelopeMismatchError(
      `The envelope says the change applies from ${dateText(e.applyAfter)}, and the transaction ` +
        `${says}: do not sign it.`,
    );
  }
  return summary;
}

function dateText(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? `${ms} ms` : date.toISOString();
}
