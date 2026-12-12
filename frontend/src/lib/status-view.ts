import {
  type AccountDeployment,
  type AccountStatus,
  type AssetAmount,
  type AssetClass,
  amountOf,
  isFrozen,
  periodEnd,
  type PolicyConfig,
  spentInPeriod,
} from "imprest-off-chain";

export type AmountView = { unit: string; asset: string; policyId: string; quantity: string };
export type BudgetView = Omit<AmountView, "quantity"> & {
  cap: string;
  spent: string;
  remaining: string;
  usedShare: number;
};
export type SignersView = { frozen: boolean; members: string[]; threshold: number };
export type PolicyView = {
  budgets: AmountView[];
  payees: string[];
  employees: string[];
  funders: string[];
  maxTxFee: string;
  payroll: { minDuration: number; maxDuration: number; startMargin: number; recoveryGrace: number };
};
export type PendingView =
  | { kind: "account"; applyAfter: number; signers: SignersView }
  | { kind: "policy"; applyAfter: number; policy: PolicyView };
export type StatusView = {
  walletUtxo: { txHash: string; outputIndex: number };
  balance: AmountView[];
  budgets: BudgetView[];
  periodEnd: number;
  interval: number;
  feeOwed: AmountView[];
  feeBps: number;
  signers: SignersView;
  quorum: { members: string[]; threshold: number };
  frozen: boolean;
  pending: PendingView[];
  policy: PolicyView;
  config: PolicyConfig;
};

const LOVELACE_PER_ADA = 1_000_000n;

const grouped = (whole: bigint) => whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export function quantityText({ policyId }: AssetClass, amount: bigint): string {
  const sign = amount < 0n ? "-" : "";
  const size = amount < 0n ? -amount : amount;
  if (policyId !== "") return sign + grouped(size);
  const fraction = (size % LOVELACE_PER_ADA).toString().padStart(6, "0").replace(/0+$/, "");
  const whole = sign + grouped(size / LOVELACE_PER_ADA);
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

export function assetName({ policyId, assetName }: AssetClass): string {
  if (policyId === "") return "ADA";
  const bytes = (assetName.match(/../g) ?? []).map((byte) => parseInt(byte, 16));
  if (bytes.length === 0) return `${policyId.slice(0, 8)}…`;
  return bytes.every((code) => code >= 0x20 && code < 0x7f) ? String.fromCharCode(...bytes) : assetName;
}

const unitOf = ({ policyId, assetName }: AssetClass) =>
  policyId === "" ? "lovelace" : policyId + assetName;

export const amountView = ({ asset, amount }: AssetAmount): AmountView => ({
  unit: unitOf(asset),
  asset: assetName(asset),
  policyId: asset.policyId,
  quantity: quantityText(asset, amount),
});

function signersView(config: { members: string[]; threshold: number }): SignersView {
  if (isFrozen(config)) return { frozen: true, members: [], threshold: 0 };
  return { frozen: false, members: [...config.members], threshold: config.threshold };
}

function policyView(config: PolicyConfig): PolicyView {
  return {
    budgets: config.budgets.map(amountView),
    payees: [...config.payees],
    employees: config.payroll.employees.map(({ kind, hash }) => `${kind} ${hash}`),
    funders: [...config.funders],
    maxTxFee: quantityText({ policyId: "", assetName: "" }, config.maxTxFee),
    payroll: {
      minDuration: config.payroll.minDuration,
      maxDuration: config.payroll.maxDuration,
      startMargin: config.payroll.startMargin,
      recoveryGrace: config.payroll.recoveryGrace,
    },
  };
}

function budgetView(status: AccountStatus, spent: readonly AssetAmount[], asset: AssetClass): BudgetView {
  const cap = amountOf(status.config.budgets, asset);
  const used = amountOf(spent, asset);
  const left = cap > used ? cap - used : 0n;
  const share = cap > 0n ? Number((used * 10_000n) / cap) / 10_000 : 1;
  return {
    unit: unitOf(asset),
    asset: assetName(asset),
    policyId: asset.policyId,
    cap: quantityText(asset, cap),
    spent: quantityText(asset, used),
    remaining: quantityText(asset, left),
    usedShare: Math.min(share, 1),
  };
}

export function statusView(status: AccountStatus, d: AccountDeployment, now: number): StatusView {
  const { interval } = d.budgetParams;
  const end = periodEnd(now, interval);
  const spent = spentInPeriod(status.state, end);
  const nft = unitOf({ policyId: d.wallet.scriptHash, assetName: d.wallet.tokenName });
  const pending: PendingView[] = [];
  if (status.pendingAccountConfig !== null) {
    const { value, applyAfter } = status.pendingAccountConfig;
    pending.push({ kind: "account", applyAfter, signers: signersView(value) });
  }
  if (status.pendingPolicy !== null) {
    const { value, applyAfter } = status.pendingPolicy;
    pending.push({ kind: "policy", applyAfter, policy: policyView(value) });
  }
  return {
    walletUtxo: { ...status.walletUtxo.input },
    balance: status.balance.filter(({ asset }) => unitOf(asset) !== nft).map(amountView),
    budgets: status.remaining.map(({ asset }) => budgetView(status, spent, asset)),
    periodEnd: end,
    interval,
    feeOwed: status.owedWhole.map(amountView),
    feeBps: d.budgetParams.feeBps,
    signers: signersView(status.walletConfig),
    quorum: { members: [...d.quorum.members], threshold: d.quorum.threshold },
    frozen: status.frozen,
    pending,
    policy: policyView(status.config),
    config: status.config,
  };
}
