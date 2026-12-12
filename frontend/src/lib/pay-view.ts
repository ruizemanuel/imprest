import {
  type AssetAmount,
  type AssetClass,
  feeForCap,
  type PayOrder,
  type SpendPlan,
} from "imprest-off-chain";

import { type AmountView, amountView, assetName, quantityText } from "./status-view";

export type PlanView = {
  paid: AmountView[];
  operatorFee: AmountView[];
  feePercent: string;
  settlement: AmountView[];
  networkFee: string;
  remaining: AmountView[];
  validUntil: number;
};

const ADA: AssetClass = { policyId: "", assetName: "" };
const LOVELACE_PER_ADA = 1_000_000n;
const ADA_TEXT = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/;
const WHOLE = /^(0|[1-9][0-9]*)$/;
const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;

export type DurationUnit = keyof typeof UNIT_MS;

type Amounts = Record<string, string>;
export type Row =
  | { id: number; kind: "payee"; address: string; amounts: Amounts }
  | {
      id: number;
      kind: "payroll";
      employee: string;
      amounts: Amounts;
      duration: string;
      durationUnit: DurationUnit;
      grace: string;
      graceUnit: DurationUnit;
    };

export function planView(built: { plan: SpendPlan; fee: bigint }, feeBps: number): PlanView {
  const { plan } = built;
  return {
    paid: plan.paid.map(amountView),
    operatorFee: plan.paid.map(({ asset, amount }) =>
      amountView({ asset, amount: feeForCap(amount, feeBps) }),
    ),
    feePercent: `${feeBps / 100}%`,
    settlement: (plan.settlement ?? []).filter(({ amount }) => amount > 0n).map(amountView),
    networkFee: quantityText(ADA, built.fee),
    remaining: plan.remaining.map(amountView),
    validUntil: plan.validUntil,
  };
}

export function parseQuantity(asset: AssetClass, text: string): bigint {
  const written = text.replace(/[\s,]/g, "");
  if (written === "") return 0n;
  const name = assetName(asset);
  if (asset.policyId === "") {
    const ada = ADA_TEXT.exec(written);
    if (ada === null) {
      throw new Error(`${text.trim()} is not an amount of ${name}: write it with at most six decimals`);
    }
    return BigInt(ada[1]!) * LOVELACE_PER_ADA + BigInt((ada[2] ?? "").padEnd(6, "0"));
  }
  if (!WHOLE.test(written)) throw new Error(`${text.trim()} is not an amount of ${name}: write a whole number`);
  return BigInt(written);
}

export function bundleOf(fields: readonly { asset: AssetClass; text: string }[]): AssetAmount[] {
  return fields
    .map(({ asset, text }) => ({ asset, amount: parseQuantity(asset, text) }))
    .filter(({ amount }) => amount > 0n);
}

export function durationOf(text: string, unit: DurationUnit): number {
  const written = text.trim();
  if (!WHOLE.test(written) || written === "0") throw new Error(`${written} is not a whole number of ${unit}`);
  return Number(written) * UNIT_MS[unit];
}

export function splitDuration(ms: number, round: "up" | "down"): { text: string; unit: DurationUnit } {
  for (const unit of ["days", "hours"] as const) {
    if (ms >= UNIT_MS[unit] && ms % UNIT_MS[unit] === 0) return { text: String(ms / UNIT_MS[unit]), unit };
  }
  const minutes = (round === "up" ? Math.ceil : Math.floor)(ms / UNIT_MS.minutes);
  return { text: String(Math.max(1, minutes)), unit: "minutes" };
}

export function assetOf(unit: string): AssetClass {
  return unit === "lovelace" ? ADA : { policyId: unit.slice(0, 56), assetName: unit.slice(56) };
}

type Employee = Extract<PayOrder, { kind: "payroll" }>["employee"];

function credentialOf(employee: string): Employee {
  const [kind, hash = ""] = employee.split(" ");
  return { kind: kind === "script" ? "script" : "key", hash };
}

export function ordersOf(rows: readonly Row[], units: readonly string[]): PayOrder[] {
  if (rows.length === 0) throw new Error("Add a payment first.");
  return rows.map((row, k) => {
    const assets = bundleOf(units.map((unit) => ({ asset: assetOf(unit), text: row.amounts[unit] ?? "" })));
    if (assets.length === 0) throw new Error(`Payment ${k + 1} pays nothing: fill in at least one amount.`);
    if (row.kind === "payee") {
      if (row.address === "") throw new Error(`Payment ${k + 1} has no payee: choose one.`);
      return { kind: "vendor", address: row.address, assets };
    }
    if (row.employee === "") throw new Error(`Payment ${k + 1} has no employee: choose one.`);
    return {
      kind: "payroll",
      employee: credentialOf(row.employee),
      assets,
      durationMs: durationOf(row.duration, row.durationUnit),
      recoveryGraceMs: durationOf(row.grace, row.graceUnit),
    };
  });
}
