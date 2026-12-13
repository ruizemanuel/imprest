import { core, resolveTxHash, type UTxO } from "@meshsdk/core";
import {
  type AccountDeployment,
  applyAfterOf,
  type AssetAmount,
  type AssetClass,
  assertConfigWithinLimits,
  configProblems,
  configWarnings,
  envelopeFromJson,
  envelopeSummary,
  formatTxSummary,
  type PolicyConfig,
  policyConfigFromText,
  type ResolvedInput,
  signatureProgress,
  signaturesShort,
  type SpendsOwnFundsError,
  type TxEnvelope,
  type TxSummary,
  txValidUntil,
  vestingDatumFromCbor,
} from "imprest-off-chain";

import { countdownText } from "./format";
import { parseQuantity } from "./pay-view";
import { type AmountView, amountView, quantityText } from "./status-view";

export const TIME_UNITS = ["milliseconds", "seconds", "minutes", "hours", "days"] as const;
export type TimeUnit = (typeof TIME_UNITS)[number];
const UNIT_MS: Record<TimeUnit, number> = {
  milliseconds: 1,
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

export type TimeField = { text: string; unit: TimeUnit };
export type ListEntry = { id: number; value: string };
export type BudgetEntry = { id: number; unit: string; amount: string };
export type EmployeeEntry = { id: number; kind: "key" | "script"; hash: string };
export type PolicyDraft = {
  budgets: BudgetEntry[];
  payees: ListEntry[];
  employees: EmployeeEntry[];
  funders: ListEntry[];
  maxTxFee: string;
  minDuration: TimeField;
  maxDuration: TimeField;
  startMargin: TimeField;
  recoveryGrace: TimeField;
};
export type DraftReview = { config?: PolicyConfig; problems: string[]; warnings: string[] };

type Credential = AccountDeployment["budgetParams"]["quorum"];

const ADA: AssetClass = { policyId: "", assetName: "" };
const KEY_HASH = /^[0-9a-f]{56}$/;
const TOKEN_UNIT = /^[0-9a-f]{56}(?:[0-9a-f]{2}){0,32}$/;
const WHOLE = /^(0|[1-9][0-9]*)$/;

export function timeField(ms: number): TimeField {
  for (const unit of ["days", "hours", "minutes", "seconds"] as const) {
    if (ms >= UNIT_MS[unit] && ms % UNIT_MS[unit] === 0) return { text: String(ms / UNIT_MS[unit]), unit };
  }
  return { text: String(ms), unit: "milliseconds" };
}

export function draftOf(config: PolicyConfig): PolicyDraft {
  let id = 0;
  const { payroll } = config;
  return {
    budgets: config.budgets.map(({ asset, amount }) => ({
      id: id++,
      unit: asset.policyId === "" ? "ADA" : asset.policyId + asset.assetName,
      amount: quantityText(asset, amount).replace(/,/g, ""),
    })),
    payees: config.payees.map((value) => ({ id: id++, value })),
    employees: payroll.employees.map(({ kind, hash }) => ({ id: id++, kind, hash })),
    funders: config.funders.map((value) => ({ id: id++, value })),
    maxTxFee: quantityText(ADA, config.maxTxFee).replace(/,/g, ""),
    minDuration: timeField(payroll.minDuration),
    maxDuration: timeField(payroll.maxDuration),
    startMargin: timeField(payroll.startMargin),
    recoveryGrace: timeField(payroll.recoveryGrace),
  };
}

const assetOfText = (text: string): AssetClass | undefined => {
  const written = text.trim();
  if (/^(ada|lovelace)$/i.test(written)) return ADA;
  return TOKEN_UNIT.test(written) ? { policyId: written.slice(0, 56), assetName: written.slice(56) } : undefined;
};

function isTestnetAddress(text: string): boolean {
  try {
    const address = core.Address.fromBech32(text);
    return address.getNetworkId() === 0;
  } catch {
    return false;
  }
}

const TIME_LABELS = {
  minDuration: "The shortest vesting",
  maxDuration: "The longest vesting",
  startMargin: "The start margin",
  recoveryGrace: "The recovery grace",
} as const;

export function reviewDraft(
  draft: PolicyDraft,
  o: { hotKeys: readonly string[]; feeAddress?: string },
): DraftReview {
  const problems: string[] = [];
  const budgets = draft.budgets.map(({ unit, amount }, k) => {
    const asset = assetOfText(unit);
    if (asset === undefined) {
      problems.push(`Budget ${k + 1}: "${unit.trim()}" is neither ADA nor a token unit, a policy ID and asset name in hex.`);
      return undefined;
    }
    try {
      return { unit: asset.policyId === "" ? "lovelace" : unit.trim(), amount: parseQuantity(asset, amount).toString() };
    } catch (error) {
      problems.push(`Budget ${k + 1}: ${(error as Error).message}.`);
      return undefined;
    }
  });
  const payees = draft.payees.map(({ value }) => value.trim());
  payees.forEach((payee, k) => {
    if (!isTestnetAddress(payee)) problems.push(`Payee ${k + 1} is not a preprod address.`);
  });
  const hashes = (entries: readonly { hash: string }[], label: string) =>
    entries.map(({ hash }, k) => {
      const written = hash.trim();
      if (!KEY_HASH.test(written)) problems.push(`${label} ${k + 1} is not a hash: give its 56 hex characters.`);
      return written;
    });
  const employees = hashes(draft.employees, "Employee").map((hash, k) => ({ kind: draft.employees[k]!.kind, hash }));
  const funders = hashes(
    draft.funders.map(({ value }) => ({ hash: value })),
    "Funder",
  );
  let maxTxFee = 0n;
  try {
    maxTxFee = parseQuantity(ADA, draft.maxTxFee);
  } catch (error) {
    problems.push(`Network fee cap: ${(error as Error).message}.`);
  }
  const times = Object.fromEntries(
    (Object.keys(TIME_LABELS) as (keyof typeof TIME_LABELS)[]).map((name) => {
      const { text, unit } = draft[name];
      const written = text.trim();
      if (!WHOLE.test(written)) {
        problems.push(`${TIME_LABELS[name]}: "${written}" is not a whole number of ${unit}.`);
        return [name, 0];
      }
      return [name, Number(written) * UNIT_MS[unit]];
    }),
  ) as Record<keyof typeof TIME_LABELS, number>;
  if (problems.length > 0) return { problems, warnings: [] };

  let config: PolicyConfig;
  try {
    config = policyConfigFromText(
      JSON.stringify({ budgets, payees, payroll: { employees, ...times }, maxTxFee: maxTxFee.toString(), funders }),
      0,
    );
  } catch (error) {
    return { problems: [`${(error as Error).message}.`], warnings: [] };
  }
  const keys = o.hotKeys.length === 0 ? [""] : o.hotKeys;
  const warnings = [...new Set(keys.flatMap((key) => configWarnings(config, key, o.feeAddress)))];
  return { config, problems: [...configProblems(config), ...limitProblems(config)], warnings };
}

function limitProblems(config: PolicyConfig): string[] {
  try {
    assertConfigWithinLimits(config);
    return [];
  } catch (error) {
    return [`${(error as Error).message}.`];
  }
}

export type VestingView = {
  ref: string;
  utxo: UTxO;
  beneficiary: string;
  recoveryTime: number;
  amounts: AmountView[];
};

const sameCredential = (a: Credential, b: Credential) => a.kind === b.kind && a.hash === b.hash;

export function cancellableVestings(
  utxos: readonly UTxO[],
  d: Pick<AccountDeployment, "budgetParams">,
  employees: readonly Credential[],
  now: number,
): VestingView[] {
  const views: VestingView[] = [];
  for (const utxo of utxos) {
    if (utxo.output.plutusData === undefined) continue;
    let datum;
    try {
      datum = vestingDatumFromCbor(utxo.output.plutusData);
    } catch {
      continue;
    }
    if (!sameCredential(datum.locker, d.budgetParams.quorum)) continue;
    if (!employees.some((employee) => sameCredential(employee, datum.beneficiary))) continue;
    if (datum.recoveryTime >= now) continue;
    views.push({
      ref: `${utxo.input.txHash}#${utxo.input.outputIndex}`,
      utxo,
      beneficiary: `${datum.beneficiary.kind === "script" ? "script " : ""}${datum.beneficiary.hash}`,
      recoveryTime: datum.recoveryTime,
      amounts: utxo.output.amount.map(({ unit, quantity }) =>
        amountView({
          asset: unit === "lovelace" ? ADA : { policyId: unit.slice(0, 56), assetName: unit.slice(56) },
          amount: BigInt(quantity),
        }),
      ),
    });
  }
  return views.sort((a, b) => a.recoveryTime - b.recoveryTime);
}

export function applyView(applyAfter: number, now: number): { ready: boolean; wait?: string } {
  return now >= applyAfter ? { ready: true } : { ready: false, wait: countdownText(applyAfter - now) };
}

export type EnvelopeView = {
  envelope: TxEnvelope;
  summary: TxSummary;
  headline: string;
  details: string[];
  txHash: string;
  signed: string[];
  missing: string[];
  threshold: number;
  enough: boolean;
  validUntil?: number;
  applyAfter?: number;
  short?: string;
};

export async function readEnvelope(
  text: string,
  d: AccountDeployment,
  resolved: readonly ResolvedInput[] = [],
): Promise<EnvelopeView> {
  const envelope = envelopeFromJson(text);
  if (envelope.network !== "preprod") {
    throw new Error(`This file is a transaction for ${envelope.network}, and this page works on preprod.`);
  }
  const summary = envelopeSummary(envelope, d, "preprod", resolved);
  const [headline = "", ...details] = formatTxSummary(summary).split("\n");
  const progress = await signatureProgress(envelope.tx, d.quorum);
  const validUntil = txValidUntil(envelope.tx, "preprod");
  const applyAfter = applyAfterOf(summary);
  const short = await signaturesShort(envelope.tx, resolved);
  return {
    envelope,
    summary,
    headline,
    details,
    txHash: resolveTxHash(envelope.tx),
    ...progress,
    ...(validUntil === undefined ? {} : { validUntil }),
    ...(applyAfter === undefined ? {} : { applyAfter }),
    ...(short === undefined ? {} : { short }),
  };
}

export function readsEvery(txHex: string, read: readonly ResolvedInput[]): boolean {
  const body = core.deserializeTx(txHex).body();
  const have = new Set(read.map(({ ref }) => ref));
  return [
    ...body.inputs().values(),
    ...(body.collateral()?.values() ?? []),
    ...(body.referenceInputs()?.values() ?? []),
  ].every((input) => have.has(`${input.transactionId()}#${input.index()}`));
}

type OwnSpendShown = Pick<
  SpendsOwnFundsError,
  | "refs"
  | "leaves"
  | "collateral"
  | "atRisk"
  | "unread"
  | "withdrawals"
  | "certificates"
  | "votes"
  | "minted"
  | "keysUnconfirmed"
>;

const actsFor = (e: Pick<OwnSpendShown, "votes" | "minted">) =>
  e.votes.length + e.minted.length > 0 ? "keys" : "stake key";

const acts = (e: Pick<OwnSpendShown, "withdrawals" | "certificates" | "votes" | "minted">) =>
  e.withdrawals.length + e.certificates.length + e.votes.length + e.minted.length > 0;

export function ownSpendNote(e: OwnSpendShown): string {
  const outputs = (refs: readonly string[]) =>
    refs.length === 1 ? "one of this wallet's outputs" : `${refs.length} of this wallet's outputs`;
  const amounts = (values: readonly AssetAmount[]) =>
    values.map(amountView).map(({ quantity, asset }) => `${quantity} ${asset}`).join(", ");
  const said: string[] = [];
  if (e.refs.length > 0) {
    const leaving =
      e.leaves.length === 0 ? "nothing leaves it beyond what comes back" : `${amounts(e.leaves)} leave it`;
    said.push(`it spends ${outputs(e.refs)}, and ${leaving}`);
  }
  if (e.collateral.length > 0) {
    const lost =
      e.atRisk.length === 0
        ? "the collateral return gives all of it back"
        : `${amounts(e.atRisk)} of it goes to whoever the collateral return names`;
    said.push(`it puts up ${outputs(e.collateral)} as collateral, and if a script fails ${lost}`);
  }
  if (e.unread.length > 0) {
    const what = e.unread.length === 1 ? "an output" : `${e.unread.length} outputs`;
    said.push(
      `it spends ${what} the page could not read, which may be this wallet's change from a ` +
        "transaction that has not landed yet",
    );
  }
  const unsure = e.keysUnconfirmed;
  if (e.withdrawals.length > 0) {
    const total = e.withdrawals.reduce((sum, { amount }) => sum + amount, 0n);
    const one = e.withdrawals.length === 1;
    const from = unsure
      ? one
        ? "a reward account this wallet may hold a key for"
        : "reward accounts this wallet may hold keys for"
      : `this wallet's reward ${one ? "account" : "accounts"}`;
    said.push(`it withdraws ${amounts([{ asset: ADA, amount: total }])} from ${from}`);
  }
  if (e.certificates.length > 0) {
    const key = unsure ? "a stake key this wallet may hold" : "this wallet's stake key";
    said.push(`it acts for ${key}: ${e.certificates.join("; ")}`);
  }
  if (e.votes.length > 0) {
    said.push(`it votes with ${unsure ? "a key this wallet may hold" : "a key of this wallet"}: ${e.votes.join("; ")}`);
  }
  if (e.minted.length > 0) {
    const what = e.minted.map(({ asset, amount }) => {
      const unit = asset.policyId + asset.assetName;
      return `${amount < 0n ? "burns" : "mints"} ${quantityText(asset, amount < 0n ? -amount : amount)} ${unit}`;
    });
    said.push(
      `it ${what.join(" and ")}, under a policy that is not the account's own, which a key this wallet may ` +
        "hold could authorize",
    );
  }
  return (
    `Signing this transaction may pay from the connected wallet${acts(e) ? ` or act for its ${actsFor(e)}` : ""}: ` +
    `${said.join("; ")}. That is on top of its signature for the quorum. Sign it only if you built it or ` +
    `agree to ${acts(e) ? "it" : "that payment"}.`
  );
}

export function ownSpendConfirm(
  e: Pick<OwnSpendShown, "refs" | "collateral" | "unread" | "withdrawals" | "certificates" | "votes" | "minted">,
): string {
  if (!acts(e)) return "Sign and pay from this wallet";
  return e.refs.length + e.collateral.length + e.unread.length > 0
    ? `Sign, pay from this wallet, and let it act for its ${actsFor(e)}`
    : `Sign, and let it act for this wallet's ${actsFor(e)}`;
}

export type PassState = {
  expired: boolean;
  left?: string;
  canSign: boolean;
  signNote?: string;
  canSubmit: boolean;
  submitNote?: string;
};

export function passState(view: EnvelopeView, key: string | undefined, now: number): PassState {
  const expired = view.validUntil !== undefined && now >= view.validUntil;
  const left = view.validUntil === undefined || expired ? undefined : countdownText(view.validUntil - now);
  let signNote: string | undefined;
  if (expired) signNote = "Its window has closed, so no signature can make it land.";
  else if (key === undefined) signNote = "Connect a member's wallet to sign it.";
  else if (!view.signed.includes(key) && !view.missing.includes(key)) {
    signNote = `This wallet's key ${key} is not one of the quorum's members, so its signature would not count.`;
  } else if (view.signed.includes(key)) signNote = "This wallet's key has signed it already.";
  const submitNote = view.enough && !expired ? view.short : undefined;
  return {
    expired,
    ...(left === undefined ? {} : { left }),
    canSign: signNote === undefined,
    ...(signNote === undefined ? {} : { signNote }),
    canSubmit: view.enough && view.short === undefined && !expired,
    ...(submitNote === undefined ? {} : { submitNote }),
  };
}

export const envelopeFileName = (view: Pick<EnvelopeView, "envelope" | "txHash">) =>
  `${view.envelope.action}-${view.txHash.slice(0, 8)}.json`;
