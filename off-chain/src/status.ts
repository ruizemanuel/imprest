import type { WalletConfig } from "@contracts-library/meshjs";
import type { UTxO } from "@meshsdk/core";

import {
  type AccountDeployment,
  amountsOf,
  fetchAccountState,
  FROZEN_KEY,
  settingsUtxo,
} from "./account.js";
import { amountOf, FEE_SCALE, periodEnd } from "./accounting.js";
import type { TxContext } from "./chain.js";
import {
  type AssetAmount,
  type AssetClass,
  canonicalAmounts,
  type PlutusJson,
  type PolicyConfig,
  policyConfigFromJson,
  type PolicyState,
  settingsDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";

export type AccountStatus = {
  walletUtxo: UTxO;
  balance: AssetAmount[];
  state: PolicyState;
  config: PolicyConfig;
  walletConfig: WalletConfig;
  frozen: boolean;
  remaining: AssetAmount[];
  owedWhole: AssetAmount[];
  pendingAccountConfig: { value: WalletConfig; applyAfter: number } | null;
  pendingPolicy: { value: PolicyConfig; applyAfter: number } | null;
};

type Pending<T> = { value: T; applyAfter: number } | null;

const isFrozen = ({ members, threshold }: WalletConfig): boolean =>
  threshold === 1 && members.length === 1 && members[0] === FROZEN_KEY;

const spentInPeriod = (state: PolicyState, interval: number, now: number) =>
  state.period === periodEnd(now, interval) ? state.spent : [];

function remainingBudget(
  config: PolicyConfig,
  state: PolicyState,
  interval: number,
  now: number,
): AssetAmount[] {
  const spent = spentInPeriod(state, interval, now);
  const budgeted = canonicalAmounts(config.budgets.map(({ asset }) => ({ asset, amount: 1n })));
  return budgeted.map(({ asset }) => {
    const left = amountOf(config.budgets, asset) - amountOf(spent, asset);
    return { asset, amount: left > 0n ? left : 0n };
  });
}

const wholeOwed = (state: PolicyState): AssetAmount[] =>
  canonicalAmounts(state.owed.map(({ asset, amount }) => ({ asset, amount: amount / FEE_SCALE })));

async function readSettings<T>(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
  policyId: string,
  label: string,
  decode: (json: PlutusJson) => T,
): Promise<{ current: T; pending: Pending<T> }> {
  const { plutusData } = (await settingsUtxo(ctx, d, policyId)).output;
  if (plutusData === undefined) throw new Error(`The ${label} UTxO holds no inline datum`);
  const { current, next, nextApply } = settingsDatumFromCbor(plutusData);
  if (next === null || nextApply === null) {
    if (next !== nextApply) {
      throw new Error(`The ${label} datum holds a proposal without its apply time, or the reverse`);
    }
    return { current: decode(current), pending: null };
  }
  return { current: decode(current), pending: { value: decode(next), applyAfter: nextApply } };
}

export async function readAccount(
  ctx: Pick<TxContext, "provider" | "network">,
  d: AccountDeployment,
  now: number = Date.now(),
): Promise<AccountStatus> {
  const [{ walletUtxo, state }, accountSettings, policySettings] = await Promise.all([
    fetchAccountState(ctx, d),
    readSettings(ctx, d, d.accountSettings.scriptHash, "account Settings", walletConfigFromJson),
    readSettings(ctx, d, d.policySettings.scriptHash, "policy Settings", (json) =>
      policyConfigFromJson(json, d.networkId),
    ),
  ]);
  return {
    walletUtxo,
    balance: amountsOf(walletUtxo),
    state,
    config: policySettings.current,
    walletConfig: accountSettings.current,
    frozen: isFrozen(accountSettings.current),
    remaining: remainingBudget(policySettings.current, state, d.budgetParams.interval, now),
    owedWhole: wholeOwed(state),
    pendingAccountConfig: accountSettings.pending,
    pendingPolicy: policySettings.pending,
  };
}


const LOVELACE_PER_ADA = 1_000_000n;
const ADA: AssetClass = { policyId: "", assetName: "" };

function readableName(assetName: string): string {
  const codes = (assetName.match(/../g) ?? []).map((byte) => parseInt(byte, 16));
  if (codes.length === 0) return "(no name)";
  const printable = codes.every((code) => code >= 0x20 && code < 0x7f);
  return printable ? String.fromCharCode(...codes) : assetName;
}

function assetLabel({ policyId, assetName }: AssetClass): string {
  return policyId === "" ? "ADA" : `${readableName(assetName)} (${policyId.slice(0, 8)}...)`;
}

function quantity({ policyId }: AssetClass, amount: bigint): string {
  if (policyId !== "") return amount.toString();
  const fraction = (amount % LOVELACE_PER_ADA).toString().padStart(6, "0").replace(/0+$/, "");
  const whole = (amount / LOVELACE_PER_ADA).toString();
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

const amountText = ({ asset, amount }: AssetAmount): string =>
  `${quantity(asset, amount)} ${assetLabel(asset)}`;

const listText = (amounts: readonly AssetAmount[], none: string): string =>
  amounts.length === 0 ? none : amounts.map(amountText).join(", ");

function dateText(time: number): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? String(time) : date.toISOString();
}

function signersText({ members, threshold }: WalletConfig): string {
  if (isFrozen({ members, threshold })) return "frozen, no key can sign for the account";
  return `${members.join(", ")} (${threshold} of ${members.length} must sign)`;
}

function policyText(config: PolicyConfig): string {
  const fee = amountText({ asset: ADA, amount: config.maxTxFee });
  return [
    `budgets ${listText(config.budgets, "none")}`,
    `payees ${config.payees.length}`,
    `payroll employees ${config.payroll.employees.length}`,
    `funders ${config.funders.length}`,
    `max network fee ${fee}`,
  ].join("; ");
}

export function formatStatus(
  status: AccountStatus,
  d: Pick<AccountDeployment, "wallet" | "budgetParams">,
  now: number,
): string {
  const { interval } = d.budgetParams;
  const walletNft = d.wallet.scriptHash + d.wallet.tokenName;
  const spent = spentInPeriod(status.state, interval, now);
  const held = status.balance.filter(({ asset }) => asset.policyId + asset.assetName !== walletNft);
  const { txHash, outputIndex } = status.walletUtxo.input;
  const lines = [
    `Wallet: ${d.wallet.address}`,
    `Wallet UTxO: ${txHash}#${outputIndex}`,
    `Signers: ${signersText(status.walletConfig)}`,
    `Balance: ${listText(held, "empty")}`,
    `Budget for the current period, which ends ${dateText(periodEnd(now, interval))}:`,
  ];
  for (const { asset, amount } of status.remaining) {
    const cap = quantity(asset, amountOf(status.config.budgets, asset));
    lines.push(
      `  ${assetLabel(asset)}: cap ${cap}, spent ${quantity(asset, amountOf(spent, asset))}, ` +
        `remaining ${quantity(asset, amount)}`,
    );
  }
  if (status.remaining.length === 0) lines.push("  no budgets");
  lines.push(`Fee owed: ${listText(status.owedWhole, "none")}`);

  const { pendingAccountConfig: account, pendingPolicy: policy } = status;
  lines.push("Pending changes:");
  if (account === null && policy === null) lines.push("  none");
  if (account !== null) {
    lines.push(
      `  account config, applies after ${dateText(account.applyAfter)}: ` +
        signersText(account.value),
    );
  }
  if (policy !== null) {
    lines.push(
      `  policy, applies after ${dateText(policy.applyAfter)}: ${policyText(policy.value)}`,
    );
  }
  return lines.join("\n");
}
