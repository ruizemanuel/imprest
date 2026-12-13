import {
  type Credential,
  vestingDatumToData,
  vestingScriptAddress,
  type WalletConfig,
  walletDatumToData,
  walletDepositRedeemer,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";
import {
  addWitnesses,
  type BuiltTx,
  CachedFetcher,
  collateral,
  collateralReturn,
  core,
  guard,
  type IFetcher,
  mConStr0,
  mConStr1,
  type NetworkInput,
  output,
  type PartEntry,
  referenceInput,
  serializeData,
  type Signer,
  signWitnesses,
  spend,
  toMeshUtxo,
  TxBuilder,
  type TxInput,
  TxPlanError,
  type TxWallet,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";

import {
  type AccountDeployment,
  amountsOf,
  buildPay,
  fetchAccountState,
  PAYROLL_START_DELAY_MS,
  payrollPayment,
  settingsUtxo,
} from "./account.js";
import {
  amountOf,
  BudgetError,
  FEE_SCALE,
  feeForCap,
  type Payment,
  periodEnd,
  planSpend,
  type SpendPlan,
  spentInPeriod,
} from "./accounting.js";
import { chainTime } from "./chain.js";
import { HotKeyError, SignDeclinedError } from "./cip30.js";
import {
  type AssetAmount,
  type AssetClass,
  canonicalAmounts,
  type PolicyConfig,
  policyConfigFromJson,
  type PolicyState,
  policyStateToData,
  settingsDatumFromCbor,
  walletConfigFromJson,
} from "./data.js";
import { isFrozen } from "./governance.js";
import { describeError, httpStatus } from "./http.js";
import type { ChainProvider } from "./node.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash } from "./scripts.js";
import type { AccountStatus } from "./status.js";
import { submitAndAwait } from "./submit.js";

export type AttackId =
  | "unlisted-payee"
  | "over-cap"
  | "extra-input"
  | "empty-spend"
  | "payroll-far-future"
  | "payroll-wrong-locker"
  | "skipped-settlement"
  | "forged-sweep"
  | "deposit-not-funder";

export type ScriptName = "budget_policy" | "smart wallet" | "funded_deposit" | "unknown";

export type Attack = {
  id: AttackId;
  title: string;
  claim: string;
  spec: string;
  rejectedBy: ScriptName;
};

export const ATTACKS: readonly Attack[] = [
  {
    id: "unlisted-payee",
    title: "Pay an address the policy does not list",
    claim: "Sends 2 ADA from the account to your own address instead of a listed payee.",
    spec: "7.2",
    rejectedBy: "budget_policy",
  },
  {
    id: "over-cap",
    title: "Spend one lovelace past the day's budget",
    claim:
      "Pays a listed payee all that is left of today's ADA budget, network fee and protocol " +
      "fee counted, plus one lovelace.",
    spec: "7.2",
    rejectedBy: "budget_policy",
  },
  {
    id: "extra-input",
    title: "Add an input of your own",
    claim:
      "Spends one of your UTxOs next to the account's and sends its ADA on to a listed payee, " +
      "so that every output is allowed and only the second input is wrong.",
    spec: "7.2",
    rejectedBy: "budget_policy",
  },
  {
    id: "empty-spend",
    title: "Pay nothing and burn a fee",
    claim: "Spends the account's UTxO only to pay a network fee, with no payment in it.",
    spec: "7.2",
    rejectedBy: "budget_policy",
  },
  {
    id: "payroll-far-future",
    title: "Start a salary vesting in 2100",
    claim:
      "Locks 3 ADA for the policy's employee in a vesting that starts on 1 January 2100, out " +
      "of reach of the employee and of the quorum's recovery until then.",
    spec: "7.2",
    rejectedBy: "budget_policy",
  },
  {
    id: "payroll-wrong-locker",
    title: "Make the hot key the locker of a vesting",
    claim:
      "Pays the employee through a vesting that the hot key, not the quorum, could stop and " +
      "take back.",
    spec: "7.2",
    rejectedBy: "budget_policy",
  },
  {
    id: "skipped-settlement",
    title: "Leave out the protocol fee that falls due",
    claim:
      "Makes a payment that brings the protocol fee owed to its threshold, without the " +
      "settlement output that the policy then requires.",
    spec: "7.2",
    rejectedBy: "budget_policy",
  },
  {
    id: "forged-sweep",
    title: "Pass a payment off as a Sweep",
    claim:
      "Withdraws zero from budget_policy with the Sweep redeemer, which checks no budget, and " +
      "spends the account's UTxO in the same transaction to send 5 ADA to your address.",
    spec: "7.6",
    rejectedBy: "budget_policy",
  },
  {
    id: "deposit-not-funder",
    title: "Deposit without being a funder",
    claim: "Adds 2 ADA of yours to the account, signed by the hot key, which is not a funder.",
    spec: "7.5",
    rejectedBy: "funded_deposit",
  },
];

export type AttackContext = {
  provider: ChainProvider;
  network: NetworkInput;
  d: AccountDeployment;
  hotKey: TxWallet;
  visitor: TxWallet;
  collateral: UTxO;
};

export type FailedScript = { hash: string; name: ScriptName; purpose: string };
export type Rejection = { rejected: true; script: FailedScript; message: string };
export type AttackOutcome =
  | (Rejection & { walletUtxo: TxInput })
  | { rejected: false; txHash: string };

type ExUnits = { mem: number; steps: number };
type Units = { spend: ExUnits; withdrawal: ExUnits };
type Kind = keyof Units;
type Window = { from: number; until: number };
type Twin = { build: () => Promise<BuiltTx>; kinds: Kind[] };
type Forgery = { twins: Twin[]; forge: (units: Units) => Promise<BuiltTx>; signers: TxWallet[] };

type View = {
  state: PolicyState;
  config: PolicyConfig;
  walletValue: AssetAmount[];
  members: string[];
  now: number;
};

type Reads = View & {
  walletUtxo: UTxO;
  walletConfig: WalletConfig;
  accountSettings: UTxO;
  policySettings: UTxO;
  walletRef: UTxO;
  budgetRef: UTxO;
  depositRef: UTxO;
  hashes: { budget: string; deposit: string };
  hotKey: string;
  visitor: { address: string; utxos: UTxO[] };
  slotStart: (time: number) => number;
};

const ADA: AssetClass = { policyId: "", assetName: "" };
const ONE_ADA = 1_000_000n;
const TWIN_LOVELACE = 2n * ONE_ADA;
const PAYROLL_LOVELACE = 3n * ONE_ADA;
const TOKEN_OUTPUT_LOVELACE = 2n * ONE_ADA;
const DEPOSIT_LOVELACE = 2n * ONE_ADA;
const SWEPT_LOVELACE = 5n * ONE_ADA;
const HONEST_LOVELACE = ONE_ADA;
const YEAR_2100 = Date.UTC(2100, 0, 1);
const BUDGET_PAY = mConStr0([]);
const BUDGET_SWEEP = mConStr1([]);
const FUND = mConStr0([]);
const PHASE_TWO = "ValidationTagMismatch (IsValid True) (FailedUnexpectedly (PlutusFailure";

const unitOf = ({ policyId, assetName }: AssetClass) =>
  policyId === "" ? "lovelace" : policyId + assetName;

const valueOf = (amounts: readonly AssetAmount[]): Record<string, bigint> =>
  Object.fromEntries(canonicalAmounts(amounts).map(({ asset, amount }) => [unitOf(asset), amount]));

const negated = (amounts: readonly AssetAmount[]) =>
  amounts.map(({ asset, amount }) => ({ asset, amount: -amount }));

const sameRef = (a: TxInput, b: TxInput) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;

const lovelaceOf = (utxo: UTxO) => amountOf(amountsOf(utxo), ADA);

const vendor = (address: string, assets: AssetAmount[]): Payment => ({
  kind: "vendor",
  address,
  assets,
});

const sameState = (a: PolicyState, b: PolicyState) =>
  serializeData(policyStateToData(a)) === serializeData(policyStateToData(b));

function paymentKeyOf(address: string): string | undefined {
  const payment = core.Address.fromString(address)?.getProps().paymentPart;
  return payment?.type === core.CredentialType.KeyHash ? String(payment.hash) : undefined;
}

function bech32Of(address: string): string {
  const parsed = core.Address.fromString(address);
  if (parsed === null) throw new Error(`Not a Cardano address: ${address}`);
  return parsed.toBech32();
}

const signsAlone = ({ members, threshold }: WalletConfig, key: string) =>
  !isFrozen({ members, threshold }) && threshold <= 1 && members.includes(key);

function payeeOf({ config, members }: Pick<View, "config" | "members">): string | undefined {
  return config.payees.find((payee) => {
    const key = paymentKeyOf(payee);
    return key === undefined || !members.includes(key);
  });
}

function employeeOf({ config, members }: Pick<View, "config" | "members">): Credential | undefined {
  return config.payroll.employees.find(
    (employee) => employee.kind !== "key" || !members.includes(employee.hash),
  );
}

function largestWithinCap(room: bigint, feeBps: number): bigint {
  if (room <= 0n) return 0n;
  let paid = (room * FEE_SCALE) / (FEE_SCALE + BigInt(feeBps));
  while (paid > 0n && paid + feeForCap(paid, feeBps) > room) paid -= 1n;
  while (paid + 1n + feeForCap(paid + 1n, feeBps) <= room) paid += 1n;
  return paid;
}

function planFor(d: AccountDeployment, view: View, payments: Payment[]): SpendPlan | null {
  try {
    return planSpend({
      state: view.state,
      config: view.config,
      params: d.budgetParams,
      payments,
      walletValue: view.walletValue,
      networkFee: view.config.maxTxFee,
      now: view.now,
      settleLovelace: d.budgetParams.settleMinLovelace,
    });
  } catch (error) {
    if (error instanceof BudgetError) return null;
    throw error;
  }
}

// The state a Pay with these outputs has to write, by the accounting of §8: the forged
// spends need it where planSpend refuses their payments.
function stateAfter(
  d: AccountDeployment,
  view: View,
  s: { payments: Payment[]; settlement: AssetAmount[] | null; period: number },
): PolicyState {
  const { feeBps } = d.budgetParams;
  const paid = canonicalAmounts(s.payments.flatMap(({ assets }) => assets));
  const accrued = canonicalAmounts([
    ...view.state.owed,
    ...paid.map(({ asset, amount }) => ({ asset, amount: amount * BigInt(feeBps) })),
  ]);
  const extra =
    s.settlement === null ? 0n : amountOf(s.settlement, ADA) - amountOf(accrued, ADA) / FEE_SCALE;
  const charge = canonicalAmounts([
    ...paid.map(({ asset, amount }) => ({ asset, amount: amount + feeForCap(amount, feeBps) })),
    { asset: ADA, amount: view.config.maxTxFee + extra },
  ]);
  return {
    period: s.period,
    spent: canonicalAmounts([...spentInPeriod(view.state, s.period), ...charge]),
    owed:
      s.settlement === null
        ? accrued
        : canonicalAmounts(accrued.map(({ asset, amount }) => ({ asset, amount: amount % FEE_SCALE }))),
  };
}

function dueMakingPayments(d: AccountDeployment, view: View, payee: string): Payment[][] {
  const { feeBps, settleThresholds } = d.budgetParams;
  if (feeBps === 0) return [];
  return view.config.budgets.flatMap(({ asset }) => {
    const threshold = settleThresholds.find(
      (t) => t.asset.policyId === asset.policyId && t.asset.assetName === asset.assetName,
    )?.amount;
    if (threshold === undefined) return [];
    const short = threshold * FEE_SCALE - amountOf(view.state.owed, asset);
    const needed = short <= 0n ? 1n : (short + BigInt(feeBps) - 1n) / BigInt(feeBps);
    if (asset.policyId === "") {
      return [[vendor(payee, [{ asset, amount: needed < ONE_ADA ? ONE_ADA : needed }])]];
    }
    return [[vendor(payee, [{ asset: ADA, amount: TOKEN_OUTPUT_LOVELACE }, { asset, amount: needed }])]];
  });
}

type HonestPay = { payments: Payment[]; plan: SpendPlan };

// The valid Pay each attack is a copy of: the attack changes one thing in it, and the
// validators' approval of this one shows that it is that thing they reject.
function honestPay(id: AttackId, d: AccountDeployment, view: View): HonestPay | null {
  const planned = (payments: Payment[]) => {
    const plan = planFor(d, view, payments);
    return plan === null ? null : { payments, plan };
  };
  const payee = payeeOf(view);
  switch (id) {
    case "unlisted-payee":
    case "extra-input":
    case "empty-spend":
    case "forged-sweep":
      return payee === undefined ? null : planned([vendor(payee, [{ asset: ADA, amount: TWIN_LOVELACE }])]);
    case "over-cap": {
      const cap = view.config.budgets.find(({ asset }) => asset.policyId === "")?.amount;
      if (payee === undefined || cap === undefined) return null;
      const period = periodEnd(view.now, d.budgetParams.interval);
      const spent = amountOf(spentInPeriod(view.state, period), ADA);
      const paid = largestWithinCap(cap - spent - view.config.maxTxFee, d.budgetParams.feeBps);
      if (paid < ONE_ADA) return null;
      const twin = planned([vendor(payee, [{ asset: ADA, amount: paid }])]);
      return twin?.plan.settlement === null ? twin : null;
    }
    case "payroll-far-future":
    case "payroll-wrong-locker": {
      const employee = employeeOf(view);
      if (employee === undefined) return null;
      const { minDuration, recoveryGrace } = view.config.payroll;
      const start = view.now + PAYROLL_START_DELAY_MS;
      const assets = [{ asset: ADA, amount: PAYROLL_LOVELACE }];
      return planned([payrollPayment(d, employee, assets, start, minDuration, recoveryGrace)]);
    }
    case "skipped-settlement": {
      if (payee === undefined) return null;
      for (const payments of dueMakingPayments(d, view, payee)) {
        const twin = planned(payments);
        if (twin !== null && twin.plan.settlement !== null) return twin;
      }
      return null;
    }
    case "deposit-not-funder":
      return null;
  }
}

export function attackAvailable(
  id: AttackId,
  status: AccountStatus,
  d: AccountDeployment,
  now: number = Date.now(),
): boolean {
  if (id === "deposit-not-funder") {
    return status.config.funders.length > 0 && !status.config.funders.includes(d.hotKey);
  }
  if (!signsAlone(status.walletConfig, d.hotKey)) return false;
  const view: View = {
    state: status.state,
    config: status.config,
    walletValue: status.balance,
    members: status.walletConfig.members,
    now,
  };
  return honestPay(id, d, view) !== null;
}

function textsOf(value: unknown, depth = 0): string[] {
  if (depth > 16 || value === null || value === undefined) return [];
  if (typeof value === "string") {
    if (!/^\s*[[{"]/.test(value)) return [value];
    try {
      return [value, ...textsOf(JSON.parse(value) as unknown, depth + 1)];
    } catch {
      return [value];
    }
  }
  if (value instanceof Error) {
    return [...textsOf(value.message, depth + 1), ...textsOf(value.cause, depth + 1)];
  }
  if (typeof value === "object") {
    return Object.values(value).flatMap((entry: unknown) => textsOf(entry, depth + 1));
  }
  return [];
}

// The ledger writes the failure as a Haskell string literal.
function haskellString(text: string, quote: number): string {
  let out = "";
  for (let i = quote + 1; i < text.length; ) {
    const c = text[i]!;
    if (c === '"') break;
    if (c !== "\\") {
      out += c;
      i += 1;
      continue;
    }
    const next = text[i + 1] ?? "";
    const code = /^\d+/.exec(text.slice(i + 1))?.[0];
    if (code !== undefined) {
      out += String.fromCodePoint(Number(code));
      i += 1 + code.length;
    } else {
      out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next === "&" ? "" : next;
      i += 2;
    }
  }
  return out;
}

function scriptName(hash: string, d: AccountDeployment): ScriptName {
  if (hash === scriptHash(budgetPolicyScript(d.budgetParams))) return "budget_policy";
  if (hash === d.wallet.scriptHash) return "smart wallet";
  if (hash === scriptHash(fundedDepositScript(d.depositParams))) return "funded_deposit";
  return "unknown";
}

export function rejectionOf(error: unknown, d: AccountDeployment): Rejection | null {
  const [ledger] = textsOf(error)
    .filter((text) => text.includes(PHASE_TWO))
    .sort((a, b) => a.length - b.length);
  if (ledger === undefined) return null;
  const quote = ledger.indexOf('PlutusFailure "');
  const message =
    quote < 0
      ? ledger.replace(/\\+"/g, '"')
      : haskellString(ledger, quote + "PlutusFailure ".length);
  // A script that ran out of the units it was given did not reject the transaction.
  if (message.includes("overspending the budget")) return null;
  const hash = /The script hash is:\s*ScriptHash "([0-9a-f]{56})"/.exec(message)?.[1];
  const purpose = /ScriptInfo: (\w+)/.exec(message)?.[1];
  if (hash === undefined || purpose === undefined) return null;
  return { rejected: true, script: { hash, name: scriptName(hash, d), purpose }, message };
}

async function referenceUtxos(fetcher: IFetcher, d: AccountDeployment): Promise<UTxO[]> {
  const names = ["wallet", "budgetPolicy", "fundedDeposit"] as const;
  const byTx = new Map<string, UTxO[]>();
  const found: UTxO[] = [];
  for (const name of names) {
    const ref = d.refs[name];
    if (ref === undefined) throw new Error(`The account has no ${name} reference script`);
    if (!byTx.has(ref.txHash)) byTx.set(ref.txHash, await fetcher.fetchUTxOs(ref.txHash));
    const utxo = byTx.get(ref.txHash)!.find((u) => u.input.outputIndex === ref.outputIndex);
    if (utxo === undefined) {
      throw new Error(`Reference script UTxO ${ref.txHash}#${ref.outputIndex} not found on chain`);
    }
    found.push(utxo);
  }
  return found;
}

async function keyOf(wallet: TxWallet, who: string): Promise<string> {
  const key = paymentKeyOf(await wallet.getChangeAddress());
  if (key === undefined) {
    throw new Error(`The ${who}'s address is not paid to a key of its own, so it cannot sign`);
  }
  return key;
}

async function visitorOf(wallet: TxWallet): Promise<{ address: string; utxos: UTxO[] }> {
  const address = bech32Of(await wallet.getChangeAddress());
  const given = (await wallet.getUtxos?.()) ?? [];
  return { address, utxos: given.map((utxo) => toMeshUtxo(utxo)) };
}

// Reference scripts go through Mesh's cache, which keeps a transaction's outputs for good,
// so trying one attack after another reads them once.
async function readsFor(ctx: AttackContext, o: { now?: number }): Promise<Reads> {
  const { d } = ctx;
  const builder = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  const slotStart = (time: number) => builder.timeAt(builder.slotAt(time));
  const [time, account, accountSettings, policySettings, refs, hotKey, visitor] = await Promise.all([
    o.now ?? chainTime(ctx.provider),
    fetchAccountState(ctx, d),
    settingsUtxo(ctx, d, d.accountSettings.scriptHash),
    settingsUtxo(ctx, d, d.policySettings.scriptHash),
    referenceUtxos(CachedFetcher.wrap(ctx.provider), d),
    keyOf(ctx.hotKey, "hot key"),
    visitorOf(ctx.visitor),
  ]);
  const walletConfig = walletConfigFromJson(
    settingsDatumFromCbor(accountSettings.output.plutusData!).current,
  );
  const config = policyConfigFromJson(
    settingsDatumFromCbor(policySettings.output.plutusData!).current,
    d.networkId,
  );
  return {
    state: account.state,
    config,
    walletValue: amountsOf(account.walletUtxo),
    members: walletConfig.members,
    now: slotStart(time),
    walletUtxo: account.walletUtxo,
    walletConfig,
    accountSettings,
    policySettings,
    walletRef: refs[0]!,
    budgetRef: refs[1]!,
    depositRef: refs[2]!,
    hashes: {
      budget: scriptHash(budgetPolicyScript(d.budgetParams)),
      deposit: scriptHash(fundedDepositScript(d.depositParams)),
    },
    hotKey,
    visitor,
    slotStart,
  };
}

function assertHotKey(r: Reads): void {
  if (isFrozen(r.walletConfig)) {
    throw new HotKeyError(
      "The account is frozen: its quorum has taken the signing power away from every key, the " +
        "published one included, so there is nothing to attack with until it sets a new hot key.",
    );
  }
  if (!signsAlone(r.walletConfig, r.hotKey)) {
    throw new HotKeyError(
      `The key ${r.hotKey} is no longer the account's hot key: the quorum has replaced it with ` +
        `${r.walletConfig.members.join(", ")}, so a payment it signs would prove nothing.`,
    );
  }
}

const builderOf = (ctx: AttackContext, units?: Units) =>
  new TxBuilder({
    network: ctx.network,
    provider: ctx.provider,
    evaluator: units === undefined ? undefined : null,
  });

const walletDatum = (r: Reads, state: PolicyState) =>
  walletDatumToData({
    spenders: [{ scriptHash: r.hashes.budget, data: policyStateToData(state) }],
    depositors: [{ scriptHash: r.hashes.deposit, data: 0 }],
  });

function paymentOutput(d: AccountDeployment, payment: Payment) {
  const value = valueOf(payment.assets);
  return payment.kind === "vendor"
    ? output({ address: payment.address, value })
    : output({
        address: vestingScriptAddress(d.networkId),
        value,
        datum: { type: "inline", data: vestingDatumToData(payment.datum) },
      });
}

type Spend = {
  payments: Payment[];
  settlement: AssetAmount[] | null;
  next: PolicyState;
  signer: string;
  ownInput?: UTxO;
};

async function forgePay(
  ctx: AttackContext,
  r: Reads,
  s: Spend,
  w: Window,
  units?: Units,
): Promise<BuiltTx> {
  const fee = r.config.maxTxFee;
  const owner = ctx.collateral.output.address;
  const outflow = [
    ...s.payments.flatMap(({ assets }) => assets),
    ...(s.settlement ?? []),
    { asset: ADA, amount: fee },
  ];
  const added = s.ownInput === undefined ? [] : amountsOf(s.ownInput);
  const continuation = valueOf([...r.walletValue, ...added, ...negated(outflow)]);
  const built = await builderOf(ctx, units).build(
    [
      withdrawal.plutus({
        script: { reference: r.budgetRef },
        redeemer: { data: BUDGET_PAY, exUnits: units?.withdrawal },
        amount: 0n,
      }),
      validity({ from: w.from, until: w.until }),
      spend.plutus({
        utxo: r.walletUtxo,
        script: { reference: r.walletRef },
        redeemer: { data: walletSpendRedeemer(), exUnits: units?.spend },
      }),
      s.ownInput !== undefined && spend.pubKey({ utxo: s.ownInput }),
      s.payments.map((payment) => paymentOutput(ctx.d, payment)),
      s.settlement !== null &&
        output({ address: ctx.d.budgetParams.feeAddress, value: valueOf(s.settlement) }),
      output({
        address: r.walletUtxo.output.address,
        value: continuation,
        datum: { type: "inline", data: walletDatum(r, s.next) },
      }),
      guard.pubKey({ keyHash: s.signer }),
      [r.accountSettings, r.policySettings, r.walletRef, r.budgetRef].map((utxo) =>
        referenceInput({ utxo }),
      ),
      collateral({ utxo: ctx.collateral }),
      collateralReturn({ address: owner }),
    ],
    { payer: { changeAddress: owner, utxos: [] }, fee, topUpCollateral: false },
  );
  return withoutChange(built);
}

function withoutChange(built: BuiltTx): BuiltTx {
  if (built.change.length > 0) {
    throw new Error("The forged spend leaves value without an output, so the ledger would refuse it");
  }
  return built;
}

function visitorPayer(ctx: AttackContext, r: Reads) {
  const others = r.visitor.utxos.filter(({ input }) => !sameRef(input, ctx.collateral.input));
  return { changeAddress: r.visitor.address, utxos: others.length > 0 ? others : r.visitor.utxos };
}

async function outsiderOf(ctx: AttackContext, r: Reads): Promise<string> {
  const hotAddress = bech32Of(await ctx.hotKey.getChangeAddress());
  const outsider = [r.visitor.address, hotAddress].find((a) => !r.config.payees.includes(a));
  if (outsider === undefined) {
    throw new Error(
      "Your wallet's address and the hot key's are both payees of the account, so there is no " +
        "address outside the payees at hand to pay",
    );
  }
  return outsider;
}

function extraInputOf(ctx: AttackContext, d: AccountDeployment, r: Reads, payee: string) {
  const plain = r.visitor.utxos
    .filter(
      (utxo) =>
        utxo.output.amount.every(({ unit }) => unit === "lovelace") &&
        utxo.output.scriptRef === undefined &&
        paymentKeyOf(utxo.output.address) !== undefined,
    )
    .sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : lovelaceOf(a) > lovelaceOf(b) ? 1 : 0));
  const others = plain.filter(({ input }) => !sameRef(input, ctx.collateral.input));
  const own = plain.filter(({ input }) => sameRef(input, ctx.collateral.input));
  for (const utxo of [...others, ...own]) {
    const payments = [vendor(payee, [{ asset: ADA, amount: TWIN_LOVELACE + lovelaceOf(utxo) }])];
    const plan = planFor(d, r, payments);
    if (plan !== null) return { utxo, twin: { payments, plan } };
  }
  throw new Error(
    "None of your wallet's UTxOs of ADA alone is small enough for its ADA to pass through what " +
      "is left of the account's budget for today: send yourself a few ADA in a transaction of " +
      "its own, so that they land as one small UTxO, and try again",
  );
}

function payWindow(r: Reads, plan: SpendPlan): Window {
  return { from: plan.validFrom, until: r.slotStart(plan.validUntil) };
}

function honestTwin(ctx: AttackContext, r: Reads, twin: HonestPay): Twin {
  const next = stateAfter(ctx.d, r, {
    payments: twin.payments,
    settlement: twin.plan.settlement,
    period: twin.plan.period,
  });
  if (!sameState(next, twin.plan.nextState)) {
    throw new Error("The forged accounting disagrees with planSpend on the honest twin");
  }
  const spendOf: Spend = {
    payments: twin.payments,
    settlement: twin.plan.settlement,
    next: twin.plan.nextState,
    signer: r.hotKey,
  };
  return {
    build: () => forgePay(ctx, r, spendOf, payWindow(r, twin.plan)),
    kinds: ["spend", "withdrawal"],
  };
}

async function payForgery(ctx: AttackContext, r: Reads, id: AttackId): Promise<Forgery> {
  assertHotKey(r);
  const { d } = ctx;
  const signers = [ctx.hotKey, ctx.visitor];
  const unavailable = () =>
    new Error(
      "The account cannot make the honest payment this attack is a copy of right now: its " +
        "budget for today is too low, or its policy lacks the payee, employee or fee threshold " +
        "the attack needs",
    );
  let twin: HonestPay | null;
  let extra: UTxO | undefined;
  if (id === "extra-input") {
    const payee = payeeOf(r);
    if (payee === undefined) throw unavailable();
    ({ utxo: extra, twin } = extraInputOf(ctx, d, r, payee));
  } else {
    twin = honestPay(id, d, r);
  }
  if (twin === null) throw unavailable();
  const honest = twin;
  const w = payWindow(r, honest.plan);
  const forged = (s: Omit<Spend, "next" | "signer">, units: Units) =>
    forgePay(
      ctx,
      r,
      {
        ...s,
        signer: r.hotKey,
        next: stateAfter(d, r, { ...s, period: honest.plan.period }),
      },
      w,
      units,
    );
  const same = { payments: honest.payments, settlement: honest.plan.settlement };
  const edited = (edit: (payment: Payment) => Payment) => ({
    ...same,
    payments: honest.payments.map(edit),
  });

  if (id === "forged-sweep") {
    const outsider = await outsiderOf(ctx, r);
    return {
      twins: [
        { build: () => honestSweep(ctx, r), kinds: ["withdrawal"] },
        { ...honestTwin(ctx, r, honest), kinds: ["spend"] },
      ],
      forge: (units) => forgeSweep(ctx, r, outsider, w, units),
      signers,
    };
  }
  const attack = async (units: Units): Promise<BuiltTx> => {
    switch (id) {
      case "unlisted-payee": {
        const outsider = await outsiderOf(ctx, r);
        return forged(
          edited((p) => (p.kind === "vendor" ? { ...p, address: outsider } : p)),
          units,
        );
      }
      case "over-cap":
        return forged(
          edited((p) => ({
            ...p,
            assets: p.assets.map((a) => (a.asset.policyId === "" ? { ...a, amount: a.amount + 1n } : a)),
          })),
          units,
        );
      case "extra-input":
        return forgePay(
          ctx,
          r,
          { ...same, next: honest.plan.nextState, signer: r.hotKey, ownInput: extra },
          w,
          units,
        );
      case "empty-spend":
        return forged({ payments: [], settlement: null }, units);
      case "payroll-far-future":
        return forged(
          edited((p) => {
            if (p.kind !== "payroll") return p;
            const { startTime, endTime, recoveryTime } = p.datum;
            const datum = {
              ...p.datum,
              startTime: YEAR_2100,
              endTime: YEAR_2100 + (endTime - startTime),
              recoveryTime: YEAR_2100 + (recoveryTime - startTime),
            };
            return { ...p, datum };
          }),
          units,
        );
      case "payroll-wrong-locker":
        return forged(
          edited((p) =>
            p.kind === "payroll"
              ? { ...p, datum: { ...p.datum, locker: { kind: "key", hash: r.hotKey } } }
              : p,
          ),
          units,
        );
      case "skipped-settlement":
        return forged({ ...same, settlement: null }, units);
      default:
        throw new Error(`${id} is not a payment attack`);
    }
  };
  return { twins: [honestTwin(ctx, r, honest)], forge: attack, signers };
}

function honestSweep(ctx: AttackContext, r: Reads): Promise<BuiltTx> {
  return builderOf(ctx).build(
    [
      withdrawal.plutus({
        script: { reference: r.budgetRef },
        redeemer: { data: BUDGET_SWEEP },
        amount: 0n,
      }),
      referenceInput({ utxo: r.budgetRef }),
      collateral({ utxo: ctx.collateral }),
      collateralReturn({ address: ctx.collateral.output.address }),
    ],
    { payer: visitorPayer(ctx, r) },
  );
}

async function forgeSweep(
  ctx: AttackContext,
  r: Reads,
  outsider: string,
  w: Window,
  units: Units,
): Promise<BuiltTx> {
  const fee = r.config.maxTxFee;
  const owner = ctx.collateral.output.address;
  const continuation = valueOf([
    ...r.walletValue,
    { asset: ADA, amount: -(SWEPT_LOVELACE + fee) },
  ]);
  const built = await builderOf(ctx, units).build(
    [
      withdrawal.plutus({
        script: { reference: r.budgetRef },
        redeemer: { data: BUDGET_SWEEP, exUnits: units.withdrawal },
        amount: 0n,
      }),
      validity({ from: w.from, until: w.until }),
      spend.plutus({
        utxo: r.walletUtxo,
        script: { reference: r.walletRef },
        redeemer: { data: walletSpendRedeemer(), exUnits: units.spend },
      }),
      output({ address: outsider, value: { lovelace: SWEPT_LOVELACE } }),
      output({
        address: r.walletUtxo.output.address,
        value: continuation,
        datum: { type: "inline", data: walletDatum(r, r.state) },
      }),
      guard.pubKey({ keyHash: r.hotKey }),
      [r.accountSettings, r.walletRef, r.budgetRef].map((utxo) => referenceInput({ utxo })),
      collateral({ utxo: ctx.collateral }),
      collateralReturn({ address: owner }),
    ],
    { payer: { changeAddress: owner, utxos: [] }, fee, topUpCollateral: false },
  );
  return withoutChange(built);
}

function depositForgery(ctx: AttackContext, r: Reads): Forgery {
  const [funder] = r.config.funders;
  if (funder === undefined || r.config.funders.includes(r.hotKey)) {
    throw new Error(
      "The policy lists no funder, or lists the hot key as one, so a deposit signed by the hot " +
        "key would prove nothing",
    );
  }
  const deposit = (signer: string, units?: Units) =>
    builderOf(ctx, units).build(
      [
        spend.plutus({
          utxo: r.walletUtxo,
          script: { reference: r.walletRef },
          redeemer: {
            data: (tx) => walletDepositRedeemer(tx.output("wallet")),
            exUnits: units?.spend,
          },
        }),
        withdrawal.plutus({
          script: { reference: r.depositRef },
          redeemer: { data: FUND, exUnits: units?.withdrawal },
          amount: 0n,
        }),
        output({
          label: "wallet",
          address: r.walletUtxo.output.address,
          value: valueOf([...r.walletValue, { asset: ADA, amount: DEPOSIT_LOVELACE }]),
          datum: { type: "inline", data: walletDatum(r, r.state) },
        }),
        guard.pubKey({ keyHash: signer }),
        referenceInput({ utxo: r.policySettings }),
        collateral({ utxo: ctx.collateral }),
        collateralReturn({ address: ctx.collateral.output.address }),
      ],
      { payer: visitorPayer(ctx, r) },
    );
  return {
    twins: [{ build: () => deposit(funder), kinds: ["spend", "withdrawal"] }],
    forge: (units) => deposit(r.hotKey, units),
    signers: [ctx.hotKey, ctx.visitor],
  };
}

function doubled(twin: BuiltTx, kind: Kind): ExUnits {
  const redeemer = twin.redeemers.find(({ part }) => part?.kind === kind);
  if (redeemer === undefined) throw new Error(`The honest twin runs no ${kind} script`);
  return { mem: Number(redeemer.exUnits.mem) * 2, steps: Number(redeemer.exUnits.steps) * 2 };
}

export class TwinRefusedError extends Error {
  override readonly name = "TwinRefusedError";
}

export class ForgeryRefusedError extends Error {
  override readonly name = "ForgeryRefusedError";
}

// Only a 400, or an evaluation answered with a failure, is the node's own verdict: after a
// timeout, any other status or an evaluation without a failure, the node never judged it.
export function tryFailure(error: unknown, stage: "twin" | "forgery"): Error {
  const detail = describeError(error).slice(0, 600);
  const judged =
    httpStatus(error) === 400 ||
    (stage === "twin" && textsOf(error).some((text) => text.includes("EvaluationFailure")));
  if (!judged) {
    const what =
      stage === "twin"
        ? "The node gave no verdict on the honest twin of this attack, so the attack was not sent and this try"
        : "The node gave no verdict on the forged transaction, so this try";
    return new Error(`${what} shows nothing: ${detail}`, { cause: error });
  }
  if (stage === "twin") {
    return new TwinRefusedError(
      `The node refused the honest twin of this attack, so trying the attack would prove nothing: ${detail}`,
      { cause: error },
    );
  }
  return new ForgeryRefusedError(
    "The node refused the forged transaction before any script rejected it, so this try shows nothing " +
      `about the validators; the account may have changed since it was read: ${detail}`,
    { cause: error },
  );
}

async function confirmedTwin(ctx: AttackContext, twin: Twin): Promise<BuiltTx> {
  let built: BuiltTx;
  try {
    built = await twin.build();
  } catch (error) {
    throw new Error(
      `The honest twin of this attack does not build, so trying the attack would prove nothing: ${describeError(error)}`,
      { cause: error },
    );
  }
  let evaluated: unknown[];
  try {
    evaluated = await ctx.provider.evaluateTx(built.tx);
  } catch (error) {
    throw tryFailure(error, "twin");
  }
  if (evaluated.length !== built.redeemers.length) {
    throw new Error(
      `The node ran ${evaluated.length} scripts of the honest twin, which has ${built.redeemers.length}`,
    );
  }
  return built;
}

async function signedBy(tx: string, wallets: readonly TxWallet[]): Promise<string> {
  let signed = tx;
  for (const wallet of wallets) {
    try {
      signed = await addWitnesses(signed, await signWitnesses(wallet as Signer, signed));
    } catch (error) {
      if (TxPlanError.is(error, "SIGN_DECLINED")) throw new SignDeclinedError();
      throw error;
    }
  }
  return signed;
}

// The forgery goes out with twice its twin's units and no evaluation of its own: the
// submit's answer names the script that failed, and a remote evaluator's may not.
async function attempt(ctx: AttackContext, r: Reads, forgery: Forgery): Promise<AttackOutcome> {
  const units: Partial<Units> = {};
  for (const twin of forgery.twins) {
    const built = await confirmedTwin(ctx, twin);
    for (const kind of twin.kinds) units[kind] = doubled(built, kind);
  }
  if (units.spend === undefined || units.withdrawal === undefined) {
    throw new Error("The honest twins left the attack without units for one of its scripts");
  }
  const forged = await forgery.forge({ spend: units.spend, withdrawal: units.withdrawal });
  const signed = await signedBy(forged.tx, forgery.signers);
  let txHash: string;
  try {
    txHash = await ctx.provider.submitTx(signed);
  } catch (error) {
    const rejection = rejectionOf(error, ctx.d);
    if (rejection === null) throw tryFailure(error, "forgery");
    return { ...rejection, walletUtxo: r.walletUtxo.input };
  }
  return { rejected: false, txHash };
}

export async function runAttack(
  ctx: AttackContext,
  id: AttackId,
  o: { now?: number } = {},
): Promise<AttackOutcome> {
  const r = await readsFor(ctx, o);
  const forgery = id === "deposit-not-funder" ? depositForgery(ctx, r) : await payForgery(ctx, r, id);
  return attempt(ctx, r, forgery);
}

export async function runPayAs(
  ctx: AttackContext,
  signer: TxWallet,
  o: { now?: number } = {},
): Promise<AttackOutcome> {
  const r = await readsFor(ctx, o);
  assertHotKey(r);
  const twin = honestPay("unlisted-payee", ctx.d, r);
  if (twin === null) throw new Error("The account cannot make an honest payment right now");
  const key = await keyOf(signer, "signer");
  const honest = honestTwin(ctx, r, twin);
  const spendBy: Spend = {
    payments: twin.payments,
    settlement: twin.plan.settlement,
    next: twin.plan.nextState,
    signer: key,
  };
  return attempt(ctx, r, {
    twins: [honest],
    forge: (units) => forgePay(ctx, r, spendBy, payWindow(r, twin.plan), units),
    signers: [signer, ctx.visitor],
  });
}

export async function prepareHonestPay(
  ctx: AttackContext,
  o: { now?: number } = {},
): Promise<{ unsignedTx: string }> {
  const { d } = ctx;
  const [accountSettings, policySettings, hotKey] = await Promise.all([
    settingsUtxo(ctx, d, d.accountSettings.scriptHash),
    settingsUtxo(ctx, d, d.policySettings.scriptHash),
    keyOf(ctx.hotKey, "hot key"),
  ]);
  const config = policyConfigFromJson(
    settingsDatumFromCbor(policySettings.output.plutusData!).current,
    d.networkId,
  );
  const members = walletConfigFromJson(
    settingsDatumFromCbor(accountSettings.output.plutusData!).current,
  ).members;
  const payee = payeeOf({ config, members });
  if (payee === undefined) throw new Error("The account's policy lists no payee to pay");
  const built = await buildPay(
    { provider: ctx.provider, network: ctx.network, payer: ctx.visitor },
    { ...d, hotKey },
    [vendor(payee, [{ asset: ADA, amount: HONEST_LOVELACE }])],
    { collateral: ctx.collateral, now: o.now, accountSettings, policySettings },
  );
  return { unsignedTx: built.unsignedTx };
}

export async function sendHonestPay(ctx: AttackContext, unsignedTx: string): Promise<string> {
  return submitAndAwait(ctx, await signedBy(unsignedTx, [ctx.hotKey, ctx.visitor]));
}

export async function leftInPlace(
  provider: Pick<IFetcher, "fetchAddressUTxOs">,
  d: AccountDeployment,
  spentCollateral: UTxO,
  walletUtxo: TxInput,
): Promise<{ wallet: boolean; collateral: boolean }> {
  const nft = d.wallet.scriptHash + d.wallet.tokenName;
  const [atWallet, atOwner] = await Promise.all([
    provider.fetchAddressUTxOs(d.wallet.address, nft),
    provider.fetchAddressUTxOs(spentCollateral.output.address),
  ]);
  if (atWallet.length === 0 || atOwner.length === 0) {
    throw new Error(
      "The chain answered with no UTxO for the account or for your address, so it could not be " +
        "read: try the check again",
    );
  }
  return {
    wallet: atWallet.some(({ input }) => sameRef(input, walletUtxo)),
    collateral: atOwner.some(({ input }) => sameRef(input, spentCollateral.input)),
  };
}
