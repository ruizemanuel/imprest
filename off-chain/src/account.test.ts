import {
  type Credential,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  settingsDatumToData,
  type VestingDatum,
  vestingDatumToData,
  vestingScript,
  vestingScriptAddress,
  type WalletConfig,
  walletConfigToData,
  walletDatumToData,
} from "@contracts-library/meshjs";
import {
  core,
  type Data,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeAddress,
  type IFetcher,
  MeshWallet,
  minCoin,
  output,
  type PlutusScript,
  resolveTxHash,
  serializeData,
  serializeRewardAddress,
  toMeshUtxo,
  TxBuilder,
  type TxInput,
  type TxWallet,
  type UTxO,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import {
  type AccountDeployment,
  accountScripts,
  assertPayrollPayable,
  buildCancel,
  buildClaim,
  buildDeposit,
  buildPay,
  buildSweep,
  configWarnings,
  createAccountTxs,
  type CreateAccountInput,
  MIN_PAY_WINDOW_MS,
  MIN_START_MARGIN_MS,
  PayWindowError,
  payrollPayment,
  type PayrollPayment,
  planAccount,
  PreregisteredError,
  RECOMMENDED_START_MARGIN_MS,
  type RefName,
  RewardsPendingError,
  submitAccountTx,
} from "./account.js";
import type { Payment } from "./accounting.js";
import { ConfigInvalidError, freezeConfig, FROZEN_KEY, isFrozen } from "./checks.js";
import { type Cip30Api, type PayOrder, preparePay } from "./cip30.js";
import {
  DEVNET_PROPOSE_TTL_MS,
  PROPOSE_TTL_MS,
  proposeTtlMs,
  type TxContext,
} from "./chain.js";
import {
  type AssetAmount,
  EMPTY_STATE,
  type PolicyConfig,
  policyConfigFromJson,
  policyConfigToData,
  policyStateFromJson,
  policyStateToData,
  settingsDatumFromCbor,
  walletConfigFromJson,
  walletDatumFromCbor,
} from "./data.js";
import { accountPolicies, ownSpend, txValidUntil } from "./describe.js";
import {
  applyAccountConfig,
  applyPolicy,
  buildClose,
  buildMigrate,
  buildSwapPolicy,
  type InstanceChanges,
  InstanceNotPublishedError,
  proposeAccountConfig,
  proposePolicy,
  publishInstanceTx,
} from "./governance.js";
import {
  type ConfigLimits,
  MAX_BUDGETS,
  MAX_EMPLOYEES,
  MAX_FUNDERS,
  MAX_PAYEES,
  MAX_PAYROLL_VESTINGS,
  MAX_SETTLE_THRESHOLDS,
  MAX_VENDOR_PAYMENTS,
  PayLimitError,
} from "./limits.js";
import type { ChainProvider } from "./node.js";
import { type ParamsField, ParamsInvalidError } from "./params.js";
import {
  allQuorumScript,
  type Quorum,
  quorumAddress,
  quorumCredential,
  quorumRewardAddress,
} from "./quorum.js";
import {
  budgetPolicyScript,
  fundedDepositScript,
  scriptHash,
  scriptRewardAddress,
  scriptStoreAddress,
} from "./scripts.js";
import { cip30Of } from "./testing/cip30.js";
import { DEVNET_PAY_BACKDATE_MS, devnetPayTime } from "./testing/devnet.js";
import {
  ADA,
  ADDRESSES,
  certificatesOf,
  fixtureConfig,
  fixtureParams,
  keyAddress,
  keyHash,
  USDM,
} from "./testing/fixture.js";
import {
  ACTIVE_CONFIG,
  governedAccount,
  OFFLINE_QUORUM,
  offlineAccount,
  offlineLedger,
} from "./testing/offline.js";
import { StaleAccountError } from "./txbuild.js";

const HOT_KEY = deserializeAddress(ADDRESSES.vendor).pubKeyHash;
const OTHER_KEY = "f0".repeat(28);
const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;

function withMargin(config: PolicyConfig, startMargin: number): PolicyConfig {
  return { ...config, payroll: { ...config.payroll, startMargin } };
}

it("configWarnings flags the hot key in payees, funders or employees, and the fee address in payees", () => {
  const config = fixtureConfig();
  expect(configWarnings(config, OTHER_KEY, ADDRESSES.fee)).toEqual([]);

  const [payee, funder, employee, feePayee] = [
    configWarnings(config, HOT_KEY),
    configWarnings({ ...config, funders: [OTHER_KEY] }, OTHER_KEY),
    configWarnings(
      { ...config, payroll: { ...config.payroll, employees: [{ kind: "key", hash: OTHER_KEY }] } },
      OTHER_KEY,
    ),
    configWarnings(config, OTHER_KEY, ADDRESSES.contractor),
  ];
  expect(payee).toEqual([expect.stringMatching(/hot key .* payees/)]);
  expect(funder).toEqual([expect.stringMatching(/hot key .* funders/)]);
  expect(employee).toEqual([expect.stringMatching(/hot key .* employees/)]);
  expect(feePayee).toEqual([expect.stringMatching(/fee address .* payees/)]);
});

it("warns when the payroll start margin is under five minutes", () => {
  const config = fixtureConfig();
  expect([MIN_START_MARGIN_MS, RECOMMENDED_START_MARGIN_MS]).toEqual([300_000, 600_000]);
  expect(configWarnings(withMargin(config, 299_999), OTHER_KEY)).toEqual([
    expect.stringMatching(/start margin of 299999 ms is under five minutes/),
  ]);
  expect(configWarnings(withMargin(config, 999), OTHER_KEY)).toEqual([
    expect.stringMatching(/start margin of 999 ms .* every payroll payment fails/),
  ]);
  expect(configWarnings(withMargin(config, 300_000), OTHER_KEY)).toEqual([]);
  expect(configWarnings(withMargin(config, RECOMMENDED_START_MARGIN_MS), OTHER_KEY)).toEqual([]);

  const noEmployees = { ...config, payroll: { ...config.payroll, employees: [], startMargin: 0 } };
  expect(configWarnings(noEmployees, OTHER_KEY)).toEqual([]);
});

it("says when a Pay's window has already ended, and names the causes a new block does not fix", () => {
  const open = new PayWindowError(59_000);
  expect(open.remainingMs).toBe(59_000);
  expect(open.message).toMatch(
    /^The Pay's validity window ends in 59 s, under the 60 s it needs to land\. /,
  );
  expect(new PayWindowError(400).message).toMatch(/window ends in under a second/);
  for (const remainingMs of [0, -1_000]) {
    expect(new PayWindowError(remainingMs).message).toMatch(
      /^The Pay's validity window has already ended\. /,
    );
  }
  for (const { message } of [open, new PayWindowError(-1_000)]) {
    expect(message).toMatch(/build it again after a new block/);
    expect(message).toMatch(/the current period ends in under 60 s/);
    expect(message).toMatch(/the policy's payroll startMargin is under 60 s/);
  }
});

const QUORUM: Quorum = OFFLINE_QUORUM;

function withdrawalsFrom(txHex: string, rewardAddress: string): bigint[] {
  const withdrawals = core.deserializeTx(txHex).body().withdrawals();
  return [...(withdrawals ?? new Map()).entries()]
    .filter(([account]) => String(account) === rewardAddress)
    .map(([, amount]) => BigInt(amount));
}

function paidTo(txHex: string, address: string) {
  return core
    .deserializeTx(txHex)
    .body()
    .outputs()
    .filter((o) => o.address().toBech32() === address)
    .map((o) => ({
      lovelace: o.amount().coin(),
      tokens: Object.fromEntries(o.amount().multiasset() ?? []),
      datum: o.datum()?.asInlineData()?.toCbor(),
    }));
}

const lovelaceTo = (lovelace: bigint) => ({ lovelace, tokens: {}, datum: undefined });

describe("account creation, built offline", () => {
  it("withdraws the quorum's rewards in the first quorum transaction only, and pays them to the quorum's address", async () => {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const quorumAccount = quorumRewardAddress(QUORUM, 0);
    ledger.registered.add(quorumAccount);
    ledger.registered.add(serializeRewardAddress(allQuorumScript(QUORUM).hash, true, 0));
    ledger.rewards.set(quorumAccount, 3n * ONE_ADA);

    const d = await planAccount(ctx, input);
    const txs = await createAccountTxs(ctx, d, input);
    const withdrawn = txs.map((tx) => withdrawalsFrom(tx, quorumAccount));
    expect(withdrawn.slice(0, -2).flat()).toEqual([]);
    expect(withdrawn.slice(-2)).toEqual([[3n * ONE_ADA], [0n]]);
    const toQuorum = txs.map((tx) => paidTo(tx, quorumAddress(QUORUM, 0)));
    expect(toQuorum.slice(0, -2).flat()).toEqual([]);
    expect(toQuorum.slice(-2)).toEqual([[lovelaceTo(3n * ONE_ADA)], []]);
  }, 120_000);

  it("publishes linear_vesting at script_store when no output there holds it", async () => {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    ledger.registered.add(quorumRewardAddress(QUORUM, 0));
    ledger.registered.add(serializeRewardAddress(allQuorumScript(QUORUM).hash, true, 0));
    ledger.utxos.push({
      input: { txHash: "7b".repeat(32), outputIndex: 1 },
      output: {
        address: scriptStoreAddress(0),
        amount: [{ unit: "lovelace", quantity: "9000000" }],
        scriptHash: "00".repeat(28),
      },
    });

    const d = await planAccount(ctx, input);
    const txs = await createAccountTxs(ctx, d, input);
    expect(txs).toHaveLength(5);
    const published = core.deserializeTx(txs[0]!).body().outputs();
    expect(published).toHaveLength(2);
    expect(published[0]!.address().toBech32()).toBe(scriptStoreAddress(0));
    expect(d.refs.vesting).toEqual({ txHash: resolveTxHash(txs[0]!), outputIndex: 0 });
  }, 120_000);

  it("reuses the linear_vesting reference script that script_store already holds", async () => {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    ledger.registered.add(quorumRewardAddress(QUORUM, 0));
    ledger.registered.add(serializeRewardAddress(allQuorumScript(QUORUM).hash, true, 0));
    ledger.utxos.push({
      input: { txHash: "7a".repeat(32), outputIndex: 3 },
      output: {
        address: scriptStoreAddress(0),
        amount: [{ unit: "lovelace", quantity: "9000000" }],
        scriptHash: scriptHash(vestingScript()),
      },
    });

    const d = await planAccount(ctx, input);
    const txs = await createAccountTxs(ctx, d, input);
    expect(txs).toHaveLength(4);
    expect(d.refs.vesting).toEqual({ txHash: "7a".repeat(32), outputIndex: 3 });
  }, 120_000);

  it("planAccount asks for a UTxO to pay with besides the three seeds", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 10_000n]);
    await expect(planAccount(ctx, input)).rejects.toThrow(
      /has 3 UTxOs and needs at least four: .* seed .* and one more to pay/,
    );
  });

  it("planAccount moves to the next three seeds while a credential of the plan is registered, and refuses when every choice is", async () => {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 8n, 10_000n]);
    const registerAll = (d: AccountDeployment) =>
      [budgetPolicyScript(d.budgetParams), fundedDepositScript(d.depositParams)].forEach((script) =>
        ledger.registered.add(scriptRewardAddress(script, 0)),
      );
    const seedsOf = (d: AccountDeployment) =>
      [d.wallet.seed, d.accountSettings.seed, d.policySettings.seed].map((s) => s.outputIndex);

    const first = await planAccount(ctx, input);
    expect(seedsOf(first)).toEqual([0, 1, 2]);
    ledger.registered.add(scriptRewardAddress(budgetPolicyScript(first.budgetParams), 0));
    const second = await planAccount(ctx, input);
    expect(seedsOf(second)).toEqual([1, 2, 3]);
    expect(scriptHash(budgetPolicyScript(second.budgetParams))).not.toBe(
      scriptHash(budgetPolicyScript(first.budgetParams)),
    );

    registerAll(second);
    const refused = await planAccount(ctx, input).catch((error) => error);
    expect(refused).toBeInstanceOf(PreregisteredError);
    expect(refused.message).toMatch(/for each of 2 choices of seeds tried/);
  }, 120_000);

  it("planAccount refuses parameters that budget_policy's params_valid rejects, naming the field", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const refused: [Partial<CreateAccountInput>, ParamsField][] = [
      [{ interval: 0 }, "interval"],
      [{ feeBps: 101 }, "feeBps"],
      [{ settleThresholds: [{ asset: USDM, amount: ONE_ADA }] }, "settleThresholds"],
      [{ settleMinLovelace: 3_000_001n }, "settleMinLovelace"],
      [{ feeAddress: vestingScriptAddress(0) }, "feeAddress"],
    ];
    for (const [changes, field] of refused) {
      const error = await planAccount(ctx, { ...input, ...changes }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ParamsInvalidError);
      expect((error as ParamsInvalidError).field).toBe(field);
    }
    await expect(planAccount(ctx, input)).resolves.toBeDefined();
  }, 120_000);

  it("leaves the deployment without refs when a later transaction cannot be built", async () => {
    const refusedByPolicySettings = { ...fixtureConfig(), maxTxFee: 0n };
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n], refusedByPolicySettings);
    const d = await planAccount(ctx, input);
    await expect(createAccountTxs(ctx, d, input)).rejects.toThrow(/Mint\[\d\] failed/);
    expect(d.refs).toEqual({});
  }, 120_000);
});

describe("the limits a Pay was measured with", () => {
  const collateral: UTxO = {
    input: { txHash: "c0".repeat(32), outputIndex: 0 },
    output: { address: ADDRESSES.vendor, amount: [{ unit: "lovelace", quantity: "10000000" }] },
  };
  const payment: Payment = {
    kind: "vendor",
    address: ADDRESSES.vendor,
    assets: [{ asset: ADA, amount: 2n * ONE_ADA }],
  };
  const payments = (count: number) => Array.from({ length: count }, () => payment);

  it("buildPay refuses more vendor payments than one transaction carries before it reads the chain", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);

    const refused = buildPay(ctx, d, payments(MAX_VENDOR_PAYMENTS + 1), { collateral });
    await expect(refused).rejects.toBeInstanceOf(PayLimitError);
    await expect(refused).rejects.toMatchObject({
      bound: "vendor payments",
      carries: { vendorPayments: MAX_VENDOR_PAYMENTS + 1, payrollVestings: 0 },
      fits: { vendorPayments: MAX_VENDOR_PAYMENTS, payrollVestings: MAX_PAYROLL_VESTINGS },
    });
    await expect(refused).rejects.toThrow(
      new RegExp(`${MAX_VENDOR_PAYMENTS + 1} vendor payments.*at most ${MAX_VENDOR_PAYMENTS}`),
    );
    await expect(buildPay(ctx, d, payments(MAX_VENDOR_PAYMENTS), { collateral })).rejects.toThrow(
      /holds the wallet NFT/,
    );
    await expect(
      buildPay(ctx, d, payments(MAX_VENDOR_PAYMENTS + 1), {
        collateral,
        limits: { vendorPayments: Infinity, payrollVestings: Infinity },
      }),
    ).rejects.toThrow(/holds the wallet NFT/);
  }, 120_000);

  it("planAccount refuses a policy or an instance with more entries than were measured", async () => {
    const config = fixtureConfig();
    const withPayees = (count: number): PolicyConfig => ({
      ...config,
      payees: Array.from({ length: count }, (_, k) => keyAddress(k)),
    });
    const withEmployees = (count: number): PolicyConfig => ({
      ...config,
      payroll: {
        ...config.payroll,
        employees: Array.from({ length: count }, (_, k) => ({
          kind: "key" as const,
          hash: keyHash("employee", k),
        })),
      },
    });
    const withFunders = (count: number): PolicyConfig => ({
      ...config,
      funders: Array.from({ length: count }, (_, k) => keyHash("funder", k)),
    });
    const withBudgets = (count: number): PolicyConfig => ({
      ...config,
      budgets: Array.from({ length: count }, (_, k) => ({
        asset: k === 0 ? ADA : { policyId: keyHash("funder", 0), assetName: `0${k}` },
        amount: 100n * ONE_ADA,
      })),
    });
    const plan = async (
      policy: PolicyConfig,
      limits?: Partial<ConfigLimits>,
      thresholds?: number,
    ) => {
      const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n], policy);
      const settleThresholds = Array.from({ length: thresholds ?? 1 }, (_, k) => ({
        asset: k === 0 ? ADA : { policyId: keyHash("funder", 0), assetName: `0${k}` },
        amount: 100n * ONE_ADA,
      }));
      return planAccount(ctx, { ...input, settleThresholds }, { limits });
    };
    const refusal = (count: number, name: string, max: number) =>
      new RegExp(`${count} ${name}.*at most ${max}`);

    const unlimited = { payees: Infinity, employees: Infinity };
    await expect(plan(withPayees(MAX_PAYEES + 1), unlimited)).resolves.toBeDefined();
    await expect(plan(withPayees(MAX_PAYEES))).resolves.toBeDefined();
    await expect(plan(withEmployees(MAX_EMPLOYEES))).resolves.toBeDefined();
    await expect(plan(withFunders(MAX_FUNDERS))).resolves.toBeDefined();
    await expect(plan(withBudgets(MAX_BUDGETS), undefined, MAX_SETTLE_THRESHOLDS)).resolves.toBeDefined();
    await expect(plan(withPayees(MAX_PAYEES + 1))).rejects.toThrow(
      refusal(MAX_PAYEES + 1, "payees", MAX_PAYEES),
    );
    await expect(plan(withEmployees(MAX_EMPLOYEES + 1))).rejects.toThrow(
      refusal(MAX_EMPLOYEES + 1, "employees", MAX_EMPLOYEES),
    );
    await expect(plan(withFunders(MAX_FUNDERS + 1))).rejects.toThrow(
      refusal(MAX_FUNDERS + 1, "funders", MAX_FUNDERS),
    );
    await expect(plan(withBudgets(MAX_BUDGETS + 1))).rejects.toThrow(
      refusal(MAX_BUDGETS + 1, "budgets", MAX_BUDGETS),
    );
    await expect(plan(config, undefined, MAX_SETTLE_THRESHOLDS + 1)).rejects.toThrow(
      refusal(MAX_SETTLE_THRESHOLDS + 1, "settle thresholds", MAX_SETTLE_THRESHOLDS),
    );
  }, 120_000);
});

it("devnetPayTime waits instead of starting a payment in the previous period", async () => {
  vi.useFakeTimers();
  try {
    const periodStart = 1_800_000_000_000 - (1_800_000_000_000 % DAY);
    const tips = [periodStart + 100_000, periodStart + DEVNET_PAY_BACKDATE_MS];
    const provider = { get: async () => ({ time: tips.shift()! / 1000 }) };
    const now = devnetPayTime(provider as unknown as YaciProvider, DAY);
    await vi.runAllTimersAsync();
    expect(await now).toBe(periodStart);
    expect(tips).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

const ada = (lovelace: bigint): AssetAmount[] => [{ asset: ADA, amount: lovelace }];
const START = 1_800_000_000_000;

describe("payrollPayment", () => {
  const deployment = { budgetParams: fixtureParams() };
  const employee: Credential = { kind: "key", hash: "d1".repeat(28) };
  const make = (
    assets: AssetAmount[],
    durationMs = DAY,
    recoveryGraceMs = 60_000,
    start = START,
  ) => payrollPayment(deployment, employee, assets, start, durationMs, recoveryGraceMs);

  it("locks a sorted bundle to the quorum and recovers after the end", () => {
    const payment = make([
      { asset: USDM, amount: 500n },
      { asset: ADA, amount: 3n * ONE_ADA },
    ]);
    expect(payment).toEqual({
      kind: "payroll",
      assets: [
        { asset: ADA, amount: 3n * ONE_ADA },
        { asset: USDM, amount: 500n },
      ],
      datum: {
        beneficiary: employee,
        locker: fixtureParams().quorum,
        vesting: [
          { policyId: "", assetName: "", total: 3n * ONE_ADA },
          { ...USDM, total: 500n },
        ],
        startTime: START,
        endTime: START + DAY,
        recoveryTime: START + DAY + 60_000,
      },
    });
  });

  it("refuses a bundle without ADA, a non-positive duration or grace, or a malformed bundle", () => {
    const token = { asset: USDM, amount: 500n };
    expect(() => make([])).toThrow(/ADA/);
    expect(() => make([token])).toThrow(/ADA/);
    expect(() => make([{ asset: ADA, amount: 0n }, token])).toThrow(/ADA/);
    expect(() => make(ada(ONE_ADA), 0)).toThrow(/duration/);
    expect(() => make(ada(ONE_ADA), -1)).toThrow(/duration/);
    expect(() => make(ada(ONE_ADA), DAY, 0)).toThrow(/grace/);
    expect(() => make(ada(ONE_ADA), DAY + 0.5)).toThrow(/whole/);
    expect(() => make(ada(ONE_ADA), DAY, 60_000, START + 0.5)).toThrow(/whole/);
    expect(() => make([...ada(ONE_ADA), { asset: USDM, amount: 0n }])).toThrow(/positive/);
    expect(() => make([...ada(ONE_ADA), { asset: USDM, amount: -1n }])).toThrow(/positive/);
    expect(() => make([...ada(ONE_ADA), ...ada(ONE_ADA)])).toThrow(/no duplicates/);
  });
});

describe("a payroll payment the validator would refuse", () => {
  const rules = fixtureConfig().payroll;
  const { quorum } = fixtureParams();
  const employee = rules.employees[0]!;
  const from = START;
  const until = from + 600_000;
  const firstStart = from;
  const lastStart = until + rules.startMargin;

  function payment(change: Partial<VestingDatum> = {}): PayrollPayment {
    const startTime = change.startTime ?? from + 60_000;
    const endTime = change.endTime ?? startTime + rules.minDuration;
    const datum: VestingDatum = {
      beneficiary: employee,
      locker: quorum,
      vesting: [{ policyId: "", assetName: "", total: 5n * ONE_ADA }],
      startTime,
      endTime,
      recoveryTime: endTime + 60_000,
      ...change,
    };
    return { kind: "payroll", datum, assets: ada(5n * ONE_ADA) };
  }

  const check = (
    candidate: PayrollPayment,
    at: { rules?: typeof rules; members?: string[] } = {},
  ) =>
    assertPayrollPayable(candidate, 3, {
      rules: at.rules ?? rules,
      members: at.members ?? [HOT_KEY],
      quorum,
      from,
      until,
    });

  it("lists a beneficiary that is not an employee of the policy", () => {
    expect(() => check(payment())).not.toThrow();
    const stranger = { kind: "key" as const, hash: OTHER_KEY };
    expect(() => check(payment({ beneficiary: stranger }))).toThrow(
      /Payment 3 .* not one of the policy's payroll employees/,
    );
    const scripted = { kind: "script" as const, hash: employee.hash };
    expect(() => check(payment({ beneficiary: scripted }))).toThrow(/payroll employees/);
  });

  it("pays a beneficiary whose key is a member of the WalletConfig", () => {
    const hired = { ...rules, employees: [employee, { kind: "key" as const, hash: HOT_KEY }] };
    const member = payment({ beneficiary: { kind: "key", hash: HOT_KEY } });
    expect(() => check(member, { rules: hired, members: [OTHER_KEY] })).not.toThrow();
    expect(() => check(member, { rules: hired })).toThrow(/whose key signs for the account/);
  });

  it("locks the vesting to a locker other than the quorum", () => {
    const foreign = { kind: "script" as const, hash: OTHER_KEY };
    expect(() => check(payment({ locker: foreign }))).toThrow(/locker .* not the quorum/);
    const keyed = { kind: "key" as const, hash: quorum.hash };
    expect(() => check(payment({ locker: keyed }))).toThrow(/locker .* not the quorum/);
  });

  it("starts before the range or after its upper bound plus the margin", () => {
    expect(() => check(payment({ startTime: firstStart }))).not.toThrow();
    expect(() => check(payment({ startTime: lastStart }))).not.toThrow();
    expect(() => check(payment({ startTime: firstStart - 1 }))).toThrow(/starts at/);
    expect(() => check(payment({ startTime: lastStart + 1 }))).toThrow(/starts at/);
  });

  it("lasts less than the minimum duration or more than the maximum", () => {
    const startTime = from + 60_000;
    const lasting = (ms: number) => payment({ startTime, endTime: startTime + ms });
    expect(() => check(lasting(rules.minDuration))).not.toThrow();
    expect(() => check(lasting(rules.maxDuration))).not.toThrow();
    expect(() => check(lasting(rules.minDuration - 1))).toThrow(/lasts/);
    expect(() => check(lasting(rules.maxDuration + 1))).toThrow(/lasts/);
  });

  it("recovers at the end or after the grace", () => {
    const base = payment();
    const { endTime } = base.datum;
    const recovering = (recoveryTime: number) => payment({ endTime, recoveryTime });
    expect(() => check(recovering(endTime + 1))).not.toThrow();
    expect(() => check(recovering(endTime + rules.recoveryGrace))).not.toThrow();
    expect(() => check(recovering(endTime))).toThrow(/recovers at/);
    expect(() => check(recovering(endTime + rules.recoveryGrace + 1))).toThrow(/recovers at/);
  });

  it("lists its assets out of order or twice", () => {
    const token = { ...USDM, total: 5n };
    const listed = (...vesting: VestingDatum["vesting"]) => payment({ vesting });
    const lovelace = { policyId: "", assetName: "", total: 5n * ONE_ADA };
    expect(() => check(listed(lovelace, token))).not.toThrow();
    expect(() => check(listed(token, lovelace))).toThrow(/strictly ascending/);
    expect(() => check(listed(lovelace, lovelace))).toThrow(/strictly ascending/);
  });
});

describe("a claim or a cancel refused before it is built", () => {
  const lovelace = { policyId: "", assetName: "", total: 5n * ONE_ADA };
  const schedule = { startTime: START, endTime: START + DAY, recoveryTime: START + 2 * DAY };
  const beneficiary: Credential = { kind: "key", hash: "d1".repeat(28) };

  function locked(datum: VestingDatum, address = vestingScriptAddress(0)): UTxO {
    return {
      input: { txHash: "ab".repeat(32), outputIndex: 0 },
      output: {
        address,
        amount: [{ unit: "lovelace", quantity: String(lovelace.total) }],
        plutusData: serializeData(vestingDatumToData(datum)),
      },
    };
  }

  async function claiming(datum: Partial<VestingDatum>, now: number) {
    const { ctx } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const locker = quorumCredential(QUORUM);
    const vesting = { beneficiary, locker, vesting: [lovelace], ...schedule, ...datum };
    return buildClaim(ctx, locked(vesting), ctx.payer, now);
  }

  it("buildClaim refuses a vesting where nothing has vested yet", async () => {
    await expect(claiming({}, START)).rejects.toThrow(/Nothing has vested/);
    await expect(claiming({}, START + 999)).rejects.toThrow(/Nothing has vested/);
    await expect(claiming({}, START - DAY)).rejects.toThrow(/Nothing has vested/);
  }, 120_000);

  it("buildClaim names the reference script missing from script_store", async () => {
    await expect(claiming({}, START + DAY / 2)).rejects.toThrow(
      /linear_vesting reference script .* script_store/,
    );
  }, 120_000);

  it("buildClaim refuses a vesting whose beneficiary is a script", async () => {
    await expect(
      claiming({ beneficiary: { kind: "script", hash: "d1".repeat(28) } }, START + DAY / 2),
    ).rejects.toThrow(/beneficiary .* key/);
  }, 120_000);

  async function cancelling(datum: Partial<VestingDatum>, now: number) {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    const locker = d.budgetParams.quorum;
    const vesting = { beneficiary, locker, vesting: [lovelace], ...schedule, ...datum };
    return buildCancel(ctx, d, locked(vesting), now);
  }

  it("buildCancel waits for a lower bound strictly after recovery_time", async () => {
    const { recoveryTime } = schedule;
    await expect(cancelling({}, recoveryTime - DAY)).rejects.toThrow(/after recovery_time/);
    await expect(cancelling({}, recoveryTime)).rejects.toThrow(/after recovery_time/);
    await expect(cancelling({}, recoveryTime + 999)).rejects.toThrow(/after recovery_time/);
    await expect(cancelling({}, recoveryTime + 1_000)).rejects.toThrow(
      /no vesting reference script/,
    );
  }, 120_000);

  it("buildClaim and buildCancel refuse a UTxO that is not at the linear_vesting address", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    const locker = d.budgetParams.quorum;
    const datum = { beneficiary, locker, vesting: [lovelace], ...schedule };
    const elsewhere = locked(datum, ADDRESSES.script);
    await expect(buildClaim(ctx, elsewhere, ctx.payer, START + DAY / 2)).rejects.toThrow(
      /is not the linear_vesting address/,
    );
    await expect(buildCancel(ctx, d, elsewhere, schedule.recoveryTime + DAY)).rejects.toThrow(
      /is not the linear_vesting address/,
    );
  }, 120_000);

  it("buildCancel refuses a vesting that the account's quorum does not lock", async () => {
    await expect(
      cancelling(
        { locker: { kind: "script", hash: "ee".repeat(28) } },
        schedule.recoveryTime + DAY,
      ),
    ).rejects.toThrow(/locker .* not the quorum/);
  }, 120_000);
});

describe("a cancel built offline", () => {
  const BUNDLE_ADA = 5n * ONE_ADA;
  const BUNDLE_USDM = 700n;
  const QUORUM_REWARDS = 2n * ONE_ADA;
  const usdm = USDM.policyId + USDM.assetName;

  it("buildCancel returns the recovered bundle and the quorum's withdrawn rewards to the quorum's address in one output, and the payer pays only the fee", async () => {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    const vesting = vestingScript();
    d.refs.vesting = { txHash: "e9".repeat(32), outputIndex: 0 };
    ledger.utxos.push(
      toMeshUtxo({
        ...d.refs.vesting,
        address: scriptStoreAddress(0),
        value: { lovelace: 30n * ONE_ADA },
        script: { type: "plutus", version: "V3", code: vesting.code, hash: scriptHash(vesting) },
      }),
    );
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: "d1".repeat(28) },
      locker: d.budgetParams.quorum,
      vesting: [
        { policyId: "", assetName: "", total: BUNDLE_ADA },
        { ...USDM, total: BUNDLE_USDM },
      ],
      startTime: START,
      endTime: START + DAY,
      recoveryTime: START + 2 * DAY,
    };
    const locked: UTxO = {
      input: { txHash: "ab".repeat(32), outputIndex: 0 },
      output: {
        address: vestingScriptAddress(0),
        amount: [
          { unit: "lovelace", quantity: String(BUNDLE_ADA) },
          { unit: usdm, quantity: String(BUNDLE_USDM) },
        ],
        plutusData: serializeData(vestingDatumToData(datum)),
      },
    };
    ledger.utxos.push(locked);
    const home = quorumAddress(QUORUM, 0);
    const quorumAccount = quorumRewardAddress(QUORUM, 0);
    const recovered = (lovelace: bigint) => [
      { lovelace, tokens: { [usdm]: BUNDLE_USDM }, datum: undefined },
    ];

    const bare = await buildCancel(ctx, d, locked, datum.recoveryTime + DAY);
    expect(withdrawalsFrom(bare, quorumAccount)).toEqual([0n]);
    expect(paidTo(bare, home)).toEqual(recovered(BUNDLE_ADA));

    ledger.rewards.set(quorumAccount, QUORUM_REWARDS);
    const tx = await buildCancel(ctx, d, locked, datum.recoveryTime + DAY);
    expect(withdrawalsFrom(tx, quorumAccount)).toEqual([QUORUM_REWARDS]);
    expect(paidTo(tx, home)).toEqual(recovered(BUNDLE_ADA + QUORUM_REWARDS));

    const payerAddress = await ctx.payer.getChangeAddress();
    const body = core.deserializeTx(tx).body();
    const fromPayer = body
      .inputs()
      .values()
      .map((i) =>
        ledger.utxos.find(
          (u) => u.input.txHash === i.transactionId() && u.input.outputIndex === Number(i.index()),
        ),
      )
      .filter((u) => u?.output.address === payerAddress)
      .reduce((sum, u) => sum + BigInt(u!.output.amount[0]!.quantity), 0n);
    const toPayer = paidTo(tx, payerAddress);
    expect(toPayer.map(({ tokens }) => tokens)).toEqual(toPayer.map(() => ({})));
    const change = toPayer.reduce((sum, { lovelace }) => sum + lovelace, 0n);
    expect(fromPayer - change).toBe(BigInt(body.fee()));
  }, 120_000);
});

describe("the linear_vesting reference found from a hint", () => {
  const vesting = vestingScript();
  const HINT = { txHash: "e9".repeat(32), outputIndex: 0 };
  const ELSEWHERE = { txHash: "e8".repeat(32), outputIndex: 2 };
  const notVesting = new RegExp(
    `${ELSEWHERE.txHash}#2 does not hold the linear_vesting reference script`,
  );

  async function hinted() {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    ledger.registered.add(quorumRewardAddress(QUORUM, 0));
    ledger.registered.add(serializeRewardAddress(allQuorumScript(QUORUM).hash, true, 0));
    ledger.utxos.push(
      toMeshUtxo({
        ...HINT,
        address: scriptStoreAddress(0),
        value: { lovelace: 30n * ONE_ADA },
        script: { type: "plutus", version: "V3", code: vesting.code, hash: scriptHash(vesting) },
      }),
      {
        input: ELSEWHERE,
        output: {
          address: scriptStoreAddress(0),
          amount: [{ unit: "lovelace", quantity: "9000000" }],
          scriptHash: "00".repeat(28),
        },
      },
    );
    const listing = ledger.provider.fetchAddressUTxOs.bind(ledger.provider);
    Object.assign(ledger.provider, {
      fetchAddressUTxOs: async (address: string, asset?: string) => {
        if (address === scriptStoreAddress(0)) throw new Error("script_store was listed");
        return listing(address, asset);
      },
    });
    const d = await planAccount(ctx, input);
    const payerKey = deserializeAddress(await ctx.payer.getChangeAddress()).pubKeyHash;
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: payerKey },
      locker: d.budgetParams.quorum,
      vesting: [{ policyId: "", assetName: "", total: 5n * ONE_ADA }],
      startTime: START,
      endTime: START + DAY,
      recoveryTime: START + 2 * DAY,
    };
    const locked: UTxO = {
      input: { txHash: "ab".repeat(32), outputIndex: 0 },
      output: {
        address: vestingScriptAddress(0),
        amount: [{ unit: "lovelace", quantity: String(5n * ONE_ADA) }],
        plutusData: serializeData(vestingDatumToData(datum)),
      },
    };
    ledger.utxos.push(locked);
    return { ctx, input, d, datum, locked };
  }

  const referenced = (txHex: string) =>
    (core.deserializeTx(txHex).body().referenceInputs()?.values() ?? []).map(
      (i) => `${i.transactionId()}#${Number(i.index())}`,
    );

  it("finds the vesting reference from its hint without listing script_store", async () => {
    const { ctx, input, d, locked } = await hinted();
    const txs = await createAccountTxs(ctx, d, input, { vestingRef: HINT });
    expect(txs).toHaveLength(4);
    expect(d.refs.vesting).toEqual(HINT);

    const claim = await buildClaim(ctx, locked, ctx.payer, START + DAY / 2, { vestingRef: HINT });
    expect(referenced(claim.tx)).toEqual([`${HINT.txHash}#0`]);
    await expect(buildClaim(ctx, locked, ctx.payer, START + DAY / 2)).rejects.toThrow(
      /script_store was listed/,
    );
  }, 120_000);

  it("refuses a vesting hint that points at an output without linear_vesting, or at none, as Blockfrost answers 404 for one", async () => {
    const { ctx, input, d, locked } = await hinted();
    await expect(createAccountTxs(ctx, d, input, { vestingRef: ELSEWHERE })).rejects.toThrow(
      notVesting,
    );
    expect(d.refs).toEqual({});
    const at = START + DAY / 2;
    await expect(
      buildClaim(ctx, locked, ctx.payer, at, { vestingRef: ELSEWHERE }),
    ).rejects.toThrow(notVesting);
    const missing = { txHash: "e7".repeat(32), outputIndex: 0 };
    const notFound = `Reference script UTxO ${missing.txHash}#0 not found on chain`;
    await expect(buildClaim(ctx, locked, ctx.payer, at, { vestingRef: missing })).rejects.toThrow(notFound);
    const fetchUTxOs = ctx.provider.fetchUTxOs.bind(ctx.provider);
    Object.assign(ctx.provider, {
      fetchUTxOs: async (hash: string, index?: number) =>
        hash === missing.txHash
          ? Promise.reject(JSON.stringify({ data: { status_code: 404 }, headers: {}, status: 404 }))
          : fetchUTxOs(hash, index),
    });
    await expect(buildClaim(ctx, locked, ctx.payer, at, { vestingRef: missing })).rejects.toThrow(notFound);
  }, 120_000);

  it("buildCancel refuses an account whose vesting reference does not hold linear_vesting", async () => {
    const { ctx, d, datum, locked } = await hinted();
    d.refs.vesting = ELSEWHERE;
    await expect(buildCancel(ctx, d, locked, datum.recoveryTime + DAY)).rejects.toThrow(
      notVesting,
    );
    d.refs.vesting = HINT;
    await expect(buildCancel(ctx, d, locked, datum.recoveryTime + DAY)).resolves.toBeTypeOf(
      "string",
    );
  }, 120_000);
});

describe("a deposit built offline", () => {
  const funderKey = keyHash("funder", 0);
  const funderAddress = core
    .buildBaseAddress(0, funderKey as never, keyHash("stake", 0) as never)
    .toAddress()
    .toBech32();
  const funder = { getChangeAddress: async () => funderAddress };
  const WALLET_VALUE = 50n * ONE_ADA;
  const FUNDER_VALUE = 100n * ONE_ADA;
  const GIFT = 5n * ONE_ADA;

  async function depositing(rewards: bigint, signer: TxWallet = funder, validUntil?: number) {
    const config = { ...fixtureConfig(), funders: [funderKey] };
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n], config);
    const d = await planAccount(ctx, input);
    const scripts = accountScripts(d);
    const hashes = {
      budget: scriptHash(scripts.budgetPolicy),
      deposit: scriptHash(scripts.fundedDeposit),
    };

    const published = (name: "wallet" | "fundedDeposit", txHash: string) => {
      d.refs[name] = { txHash, outputIndex: 0 };
      ledger.utxos.push(
        toMeshUtxo({
          txHash,
          outputIndex: 0,
          address: d.refAddress,
          value: { lovelace: 30n * ONE_ADA },
          script: {
            type: "plutus",
            version: "V3",
            code: scripts[name].code,
            hash: scriptHash(scripts[name]),
          },
        }),
      );
    };
    published("wallet", "a1".repeat(32));
    published("fundedDeposit", "a2".repeat(32));

    const settingsNft = d.policySettings.scriptHash + SETTINGS_TOKEN_NAME;
    ledger.utxos.push({
      input: { txHash: "a3".repeat(32), outputIndex: 0 },
      output: {
        address: core.scriptHashToBech32(d.policySettings.scriptHash, undefined, 0),
        amount: [
          { unit: "lovelace", quantity: String(3n * ONE_ADA) },
          { unit: settingsNft, quantity: "1" },
        ],
        plutusData: serializeData(
          settingsDatumToData({
            current: policyConfigToData(config),
            next: null,
            nextApply: null,
          }),
        ),
      },
    });
    ledger.utxos.push({
      input: { txHash: "a4".repeat(32), outputIndex: 0 },
      output: {
        address: d.wallet.address,
        amount: [
          { unit: "lovelace", quantity: String(WALLET_VALUE) },
          { unit: d.wallet.scriptHash + d.wallet.tokenName, quantity: "1" },
        ],
        plutusData: serializeData(
          walletDatumToData({
            spenders: [{ scriptHash: hashes.budget, data: policyStateToData(EMPTY_STATE) }],
            depositors: [{ scriptHash: hashes.deposit, data: 0 }],
          }),
        ),
      },
    });
    ledger.utxos.push({
      input: { txHash: "f1".repeat(32), outputIndex: 0 },
      output: {
        address: funderAddress,
        amount: [{ unit: "lovelace", quantity: String(FUNDER_VALUE) }],
      },
    });
    const rewardAddress = scriptRewardAddress(scripts.fundedDeposit, 0);
    ledger.rewards.set(rewardAddress, rewards);

    const built = await buildDeposit(ctx, d, signer, [{ asset: ADA, amount: GIFT }], {
      validUntil,
    });
    return { built, d, rewardAddress };
  }

  it("has no window unless one is asked for, and then ends at the start of the slot it falls in", async () => {
    const open = (await depositing(0n)).built.tx;
    expect(txValidUntil(open)).toBeUndefined();
    const until = Date.UTC(2026, 11, 13, 12, 0, 30, 500);
    const timed = core.deserializeTx((await depositing(0n, funder, until)).built.tx);
    expect(txValidUntil(timed.toCbor())).toBe(until - 500);
    expect(timed.body().validityStartInterval()).toBeUndefined();
    expect(timed.body().totalCollateral()).toBeGreaterThan(0n);
  }, 120_000);

  it("runs both scripts from references and signs for the funder", async () => {
    const { built } = await depositing(0n);
    const tx = core.deserializeTx(built.tx);
    expect(tx.witnessSet().plutusV3Scripts()?.values().length ?? 0).toBe(0);
    expect(tx.body().referenceInputs()?.values().length).toBe(3);
    expect(tx.body().requiredSigners()?.toCore()).toEqual([funderKey]);
  }, 120_000);

  it("pays the stray rewards of funded_deposit into the funder's change", async () => {
    const stray = 3n * ONE_ADA;
    const { built, rewardAddress } = await depositing(stray);
    expect(withdrawalsFrom(built.tx, rewardAddress)).toEqual([stray]);

    const toFunder = core
      .deserializeTx(built.tx)
      .body()
      .outputs()
      .filter((out) => out.address().toBech32() === funderAddress)
      .reduce((sum, out) => sum + out.amount().coin(), 0n);
    expect(toFunder).toBe(FUNDER_VALUE + stray - GIFT - built.fee);
  }, 120_000);

  it("refuses a funder whose change address holds no payment key", async () => {
    await expect(
      depositing(0n, { getChangeAddress: async () => ADDRESSES.script }),
    ).rejects.toThrow(/no payment key/);
  }, 120_000);
});

describe("Settings changes built offline", () => {
  type SettingsName = "accountSettings" | "policySettings";
  type Pending = { name: SettingsName; next: Data; nextApply: number };
  const ACTIVE: WalletConfig = ACTIVE_CONFIG;

  const governed = (o: { pending?: Pending } = {}) => governedAccount(o);

  function settingsOutput(txHex: string, address: string) {
    const out = core
      .deserializeTx(txHex)
      .body()
      .outputs()
      .find((o) => o.address().toBech32() === address)!;
    return {
      lovelace: out.amount().coin(),
      tokens: Object.fromEntries(out.amount().multiasset() ?? []),
      datum: settingsDatumFromCbor(out.datum()!.asInlineData()!.toCbor()),
    };
  }

  function validity(txHex: string): [number, number] {
    const body = core.deserializeTx(txHex).body();
    const builder = new TxBuilder({ network: "preprod", provider: offlineLedger().provider });
    return [
      builder.timeAt(Number(body.validityStartInterval())),
      builder.timeAt(Number(body.ttl())),
    ];
  }

  const largerThan = (config: PolicyConfig): PolicyConfig => ({
    ...config,
    funders: [...config.funders, keyHash("funder", 1), keyHash("funder", 2)],
  });

  it("adds the ADA a larger policy needs, keeps the value of a smaller one, and runs policy_settings by reference", async () => {
    const { ctx, d, config, policy } = await governed();
    const larger = largerThan(config);
    const grown = await proposePolicy(ctx, d, larger, START);
    const out = settingsOutput(grown.unsignedTx, policy.address);
    const nft = d.policySettings.scriptHash + SETTINGS_TOKEN_NAME;
    const proposed = settingsDatumToData({
      current: policyConfigToData(config),
      next: policyConfigToData(larger),
      nextApply: grown.applyAfter,
    });
    const least = minCoin(
      output({
        address: policy.address,
        value: { [nft]: 1n },
        datum: { type: "inline", data: proposed },
      }),
      DEFAULT_PROTOCOL_PARAMETERS,
    );
    expect(least).toBeGreaterThan(policy.lovelace);
    expect([out.lovelace, out.tokens]).toEqual([least, { [nft]: 1n }]);
    expect(grown.applyAfter).toBe(START + PROPOSE_TTL_MS);
    expect(out.datum.nextApply).toBe(grown.applyAfter);
    expect(policyConfigFromJson(out.datum.current, 0)).toEqual(config);
    expect(policyConfigFromJson(out.datum.next!, 0)).toEqual(larger);
    const tx = core.deserializeTx(grown.unsignedTx);
    expect(tx.witnessSet().plutusV3Scripts()?.values().length ?? 0).toBe(0);
    expect(tx.body().referenceInputs()?.values().length).toBe(1);

    const shrunk = settingsOutput(
      (await proposePolicy(ctx, d, { ...config, funders: [] }, START)).unsignedTx,
      policy.address,
    );
    expect([shrunk.lovelace, shrunk.tokens]).toEqual([policy.lovelace, { [nft]: 1n }]);
  }, 120_000);

  it("gives the quorum ten minutes to sign a Propose, counted from when it is built, or the window it is given", async () => {
    const { ledger, ctx, d, config } = await governed();
    const larger = largerThan(config);
    const given = await proposePolicy(ctx, d, larger, START, 60_000);
    expect(given.applyAfter).toBe(START + 60_000);
    expect(validity(given.unsignedTx)).toEqual([START, START + 60_000]);

    const partial = await proposePolicy(ctx, d, larger, START, 60_500);
    expect(partial.applyAfter).toBe(START + 61_000);
    expect(validity(partial.unsignedTx)).toEqual([START, START + 61_000]);

    ledger.chain.tip = START;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(START + 12_345);
      const lagging = await proposePolicy(ctx, d, larger);
      expect(lagging.applyAfter).toBe(START + 13_000 + PROPOSE_TTL_MS);
      expect(validity(lagging.unsignedTx)).toEqual([START, START + 13_000 + PROPOSE_TTL_MS]);

      const oneSlot = await proposePolicy(ctx, d, larger, undefined, 1_000);
      expect(oneSlot.applyAfter).toBe(START + 14_000);
      expect(validity(oneSlot.unsignedTx)).toEqual([START, START + 14_000]);

      vi.setSystemTime(START - 5_000);
      const behind = await proposeAccountConfig(ctx, d, freezeConfig());
      expect(behind.applyAfter).toBe(START + PROPOSE_TTL_MS);
    } finally {
      vi.useRealTimers();
    }

    for (const ttlMs of [0, -1, 999, 1.5, Number.NaN]) {
      const refused = new RegExp(`ttlMs must be a positive whole number .*, got ${ttlMs}`);
      await expect(proposePolicy(ctx, d, larger, START, ttlMs)).rejects.toThrow(refused);
      await expect(proposeAccountConfig(ctx, d, freezeConfig(), START, ttlMs)).rejects.toThrow(
        refused,
      );
    }
  }, 120_000);

  it("refuses a proposal equal to the current value of either Settings", async () => {
    const { ctx, d, config } = await governed();
    await expect(proposeAccountConfig(ctx, d, ACTIVE, START)).rejects.toThrow(
      /already holds this value .* changes nothing/,
    );
    await expect(proposePolicy(ctx, d, config, START)).rejects.toThrow(
      /already holds this value .* changes nothing/,
    );
  }, 120_000);

  it("proposePolicy refuses a policy over the measured bounds before it reads the chain", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    const payees = Array.from({ length: MAX_PAYEES + 1 }, (_, k) => keyAddress(k));
    await expect(proposePolicy(ctx, d, { ...fixtureConfig(), payees }, START)).rejects.toThrow(
      new RegExp(`${MAX_PAYEES + 1} payees.*at most ${MAX_PAYEES}`),
    );
  }, 120_000);

  it("proposePolicy names what config_valid would refuse before it reads the chain", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    const config = fixtureConfig();
    const refused = await proposePolicy(
      ctx,
      d,
      { ...config, payees: [config.payees[0]!, config.payees[0]!] },
      START,
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ConfigInvalidError);
    expect((refused as ConfigInvalidError).problems).toEqual([
      `The payees list ${config.payees[0]} more than once.`,
    ]);
  }, 120_000);

  it("freezes with a key no one holds, and refuses a WalletConfig whose threshold its members cannot meet", async () => {
    expect(FROZEN_KEY).toBe("00".repeat(28));
    expect(freezeConfig()).toEqual({ members: [FROZEN_KEY], threshold: 1 });
    expect(isFrozen(freezeConfig())).toBe(true);
    for (const config of [
      { members: [FROZEN_KEY, HOT_KEY], threshold: 1 },
      { members: [FROZEN_KEY], threshold: 2 },
      { members: [HOT_KEY], threshold: 1 },
      { members: [], threshold: 1 },
    ]) {
      expect(isFrozen(config)).toBe(false);
    }
    const { ctx, d, account } = await governed();
    const frozen = await proposeAccountConfig(ctx, d, freezeConfig(), START);
    const { datum } = settingsOutput(frozen.unsignedTx, account.address);
    expect(walletConfigFromJson(datum.next!)).toEqual(freezeConfig());

    const threshold = (members: number, got: number) =>
      new RegExp(`threshold .* from 1 to ${members}, the number of distinct members, got ${got}`);
    const refused: [WalletConfig, RegExp][] = [
      [{ members: [], threshold: 1 }, threshold(0, 1)],
      [{ members: [HOT_KEY], threshold: 0 }, threshold(1, 0)],
      [{ members: [HOT_KEY, HOT_KEY], threshold: 2 }, threshold(1, 2)],
      [{ members: [HOT_KEY], threshold: 1.5 }, threshold(1, 1.5)],
      [{ members: [HOT_KEY.toUpperCase()], threshold: 1 }, /not a payment key hash/],
    ];
    for (const [config, reason] of refused) {
      await expect(proposeAccountConfig(ctx, d, config, START)).rejects.toThrow(reason);
    }
  }, 120_000);

  it("applies only a pending proposal, from next_apply on, as the new current value", async () => {
    const idle = await governed();
    await expect(applyPolicy(idle.ctx, idle.d, START)).rejects.toThrow(/no proposal to apply/);

    const rotation: WalletConfig = { members: [HOT_KEY], threshold: 1 };
    const nextApply = START + PROPOSE_TTL_MS;
    const { ctx, d, account } = await governed({
      pending: { name: "accountSettings", next: walletConfigToData(rotation), nextApply },
    });
    await expect(applyAccountConfig(ctx, d, nextApply - 1_000)).rejects.toThrow(/before next_apply/);
    const applied = settingsOutput(await applyAccountConfig(ctx, d, nextApply), account.address);
    expect(applied.lovelace).toBe(account.lovelace);
    expect(walletConfigFromJson(applied.datum.current)).toEqual(rotation);
    expect([applied.datum.next, applied.datum.nextApply]).toEqual([null, null]);
  }, 120_000);

  it("pays the quorum's withdrawn rewards from a Propose or an Apply to the quorum's address, raised to its min-UTxO, and adds no output when there are none", async () => {
    const nextApply = START + PROPOSE_TTL_MS;
    const pending = {
      name: "policySettings" as const,
      next: policyConfigToData(largerThan(fixtureConfig())),
      nextApply,
    };
    const { ledger, ctx, d } = await governed({ pending });
    const home = quorumAddress(QUORUM, 0);
    const quorumAccount = quorumRewardAddress(QUORUM, 0);
    const rewards = 2n * ONE_ADA;
    ledger.rewards.set(quorumAccount, rewards);
    const proposal = await proposeAccountConfig(ctx, d, freezeConfig(), START);
    const applying = await applyPolicy(ctx, d, nextApply);
    for (const tx of [proposal.unsignedTx, applying]) {
      expect(withdrawalsFrom(tx, quorumAccount)).toEqual([rewards]);
      expect(paidTo(tx, home)).toEqual([lovelaceTo(rewards)]);
    }

    const dust = 100_000n;
    const least = minCoin(output({ address: home, value: {} }), DEFAULT_PROTOCOL_PARAMETERS);
    expect(least).toBeGreaterThan(dust);
    ledger.rewards.set(quorumAccount, dust);
    const raised = await applyPolicy(ctx, d, nextApply);
    expect(withdrawalsFrom(raised, quorumAccount)).toEqual([dust]);
    expect(paidTo(raised, home)).toEqual([lovelaceTo(least)]);

    ledger.rewards.delete(quorumAccount);
    const none = await proposeAccountConfig(ctx, d, freezeConfig(), START);
    expect(withdrawalsFrom(none.unsignedTx, quorumAccount)).toEqual([0n]);
    expect(paidTo(none.unsignedTx, home)).toEqual([]);
  }, 120_000);

  it("takes 15 seconds to propose on the devnet, ten minutes elsewhere, or the window it is given", () => {
    const yaci = { provider: new YaciProvider("http://localhost:8080/api/v1") };
    const other = { provider: offlineLedger().provider };
    expect([PROPOSE_TTL_MS, DEVNET_PROPOSE_TTL_MS]).toEqual([600_000, 15_000]);
    expect(proposeTtlMs(yaci)).toBe(DEVNET_PROPOSE_TTL_MS);
    expect(proposeTtlMs(other)).toBe(PROPOSE_TTL_MS);
    expect([proposeTtlMs(yaci, 120_000), proposeTtlMs(other, 1_000)]).toEqual([120_000, 1_000]);
    for (const ttlMs of [0, -1, 999, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => proposeTtlMs(other, ttlMs)).toThrow(/ttlMs must be a positive whole number/);
    }
  });
});

describe("instance changes and sweeps built offline", () => {
  const WEEK = 7 * DAY;
  const STRAY = 3n * ONE_ADA;
  const WALLET_VALUE = 50n * ONE_ADA;
  const outRef = (byte: string) => ({ txHash: byte.repeat(32), outputIndex: 0 });
  const PUBLISHED = outRef("d3");
  const collateral: UTxO = {
    input: { txHash: "c0".repeat(32), outputIndex: 0 },
    output: { address: ADDRESSES.vendor, amount: [{ unit: "lovelace", quantity: "10000000" }] },
  };

  async function liveAccount(o: { published?: { interval: number }; members?: string[] } = {}) {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    const scripts = accountScripts(d);
    const oldHash = scriptHash(scripts.budgetPolicy);
    const publish = (script: PlutusScript, at: typeof PUBLISHED) => {
      ledger.utxos.push(
        toMeshUtxo({
          ...at,
          address: d.refAddress,
          value: { lovelace: 30n * ONE_ADA },
          script: { type: "plutus", version: "V3", code: script.code, hash: scriptHash(script) },
        }),
      );
      return at;
    };
    d.refs.wallet = publish(scripts.wallet, outRef("d1"));
    d.refs.budgetPolicy = publish(scripts.budgetPolicy, outRef("d2"));
    if (o.published !== undefined) {
      publish(budgetPolicyScript({ ...d.budgetParams, ...o.published }), PUBLISHED);
    }

    const launch = (name: "accountSettings" | "policySettings", current: Data, byte: string) => {
      const policyId = d[name].scriptHash;
      ledger.utxos.push({
        input: { txHash: byte.repeat(32), outputIndex: 0 },
        output: {
          address: core.scriptHashToBech32(policyId, undefined, 0),
          amount: [
            { unit: "lovelace", quantity: String(3n * ONE_ADA) },
            { unit: policyId + SETTINGS_TOKEN_NAME, quantity: "1" },
          ],
          plutusData: serializeData(settingsDatumToData({ current, next: null, nextApply: null })),
        },
      });
    };
    const walletConfig =
      o.members === undefined ? freezeConfig() : { members: o.members, threshold: 1 };
    launch("accountSettings", walletConfigToData(walletConfig), "d4");
    launch("policySettings", policyConfigToData(input.config), "d6");
    ledger.utxos.push({
      input: { txHash: "d5".repeat(32), outputIndex: 0 },
      output: {
        address: d.wallet.address,
        amount: [
          { unit: "lovelace", quantity: String(WALLET_VALUE) },
          { unit: d.wallet.scriptHash + d.wallet.tokenName, quantity: "1" },
        ],
        plutusData: serializeData(
          walletDatumToData({
            spenders: [{ scriptHash: oldHash, data: policyStateToData(EMPTY_STATE) }],
            depositors: [{ scriptHash: scriptHash(scripts.fundedDeposit), data: 0 }],
          }),
        ),
      },
    });
    return { ledger, ctx, d, scripts, oldHash };
  }

  function continuationOf(txHex: string, address: string) {
    const out = core
      .deserializeTx(txHex)
      .body()
      .outputs()
      .find((o) => o.address().toBech32() === address)!;
    const datum = walletDatumFromCbor(out.datum()!.asInlineData()!.toCbor());
    return {
      lovelace: out.amount().coin(),
      tokens: Object.fromEntries(out.amount().multiasset() ?? []),
      spenders: datum.spenders.map((s) => [s.scriptHash, policyStateFromJson(s.data)]),
      depositors: datum.depositors,
    };
  }

  it("buildPay refuses while rewards are pending and buildSweep clears them", async () => {
    const { ledger, ctx, d, scripts } = await liveAccount();
    const rewardAddress = scriptRewardAddress(scripts.budgetPolicy, 0);
    await expect(buildSweep(ctx, d, ADDRESSES.vendor)).rejects.toThrow(/no rewards to sweep/);
    ledger.rewards.set(rewardAddress, STRAY);
    const payment: Payment = {
      kind: "vendor",
      address: ADDRESSES.vendor,
      assets: ada(2n * ONE_ADA),
    };
    await expect(buildPay(ctx, d, [payment], { collateral })).rejects.toBeInstanceOf(
      RewardsPendingError,
    );

    // A withdrawal has to take its reward account's whole balance, which leaves the
    // account empty, so a transaction that withdraws all of it clears the rewards.
    const swept = await buildSweep(ctx, d, ADDRESSES.contractor);
    expect(withdrawalsFrom(swept.tx, rewardAddress)).toEqual([STRAY]);
    const tx = core.deserializeTx(swept.tx);
    const toSweeper = tx
      .body()
      .outputs()
      .filter((out) => out.address().toBech32() === ADDRESSES.contractor)
      .map((out) => out.amount().coin());
    expect(toSweeper).toEqual([STRAY]);
    const redeemers = tx.witnessSet().redeemers()?.values() ?? [];
    expect(redeemers.map((r) => [r.tag(), r.data().toCbor()])).toEqual([[3, "d87a80"]]);
    expect(tx.witnessSet().plutusV3Scripts()?.values().length ?? 0).toBe(0);
    expect(tx.body().referenceInputs()?.values().length).toBe(1);
    const spentFrom = swept.inputs.map((input) => input.address);
    expect(spentFrom).not.toContain(d.wallet.address);
    expect(spentFrom.length).toBeGreaterThan(0);
  }, 120_000);

  it("buildPay refuses a payment to a vendor whose key is a member of the WalletConfig", async () => {
    const payment: Payment = {
      kind: "vendor",
      address: ADDRESSES.vendor,
      assets: ada(2n * ONE_ADA),
    };
    const member = await liveAccount({ members: [OTHER_KEY, HOT_KEY] });
    await expect(buildPay(member.ctx, member.d, [payment], { collateral })).rejects.toThrow(
      /whose key signs for the account, and the validator never pays a member of its WalletConfig/,
    );

    const alone = await liveAccount({ members: [OTHER_KEY] });
    const paid = await buildPay(alone.ctx, alone.d, [payment], { collateral, now: START });
    expect(paid.plan).toBeDefined();
  }, 120_000);

  it("preparePay reads the account Settings once per payment, checks a wallet on chain once per connection, and names the account output it spends", async () => {
    const { ledger, ctx, d } = await liveAccount({ members: [OTHER_KEY] });
    const payer = ctx.payer as MeshWallet;
    const payerKey = deserializeAddress(await payer.getChangeAddress()).pubKeyHash;
    const settingsAddress = core.scriptHashToBech32(d.accountSettings.scriptHash, undefined, 0);
    const settings = ledger.utxos.find((u) => u.output.address === settingsAddress)!;
    settings.output.plutusData = serializeData(
      settingsDatumToData({
        current: walletConfigToData({ members: [payerKey], threshold: 1 }),
        next: null,
        nextApply: null,
      }),
    );
    const reads = { settings: 0, funding: 0 };
    const fetchAddressUTxOs = ledger.provider.fetchAddressUTxOs.bind(ledger.provider);
    const fetchUTxOs = ledger.provider.fetchUTxOs.bind(ledger.provider);
    ledger.provider.fetchAddressUTxOs = async (address: string, asset?: string) => {
      if (address === settingsAddress) reads.settings++;
      return fetchAddressUTxOs(address, asset);
    };
    ledger.provider.fetchUTxOs = async (hash: string, index?: number) => {
      if (hash === "5e".repeat(32)) reads.funding++;
      return fetchUTxOs(hash, index);
    };
    const orders: PayOrder[] = [{ kind: "vendor", address: ADDRESSES.vendor, assets: ada(2n * ONE_ADA) }];
    const counted = async (api: Cip30Api) => {
      const before = { ...reads };
      await preparePay(ctx, d, api, orders, { now: START });
      return { settings: reads.settings - before.settings, funding: reads.funding - before.funding };
    };

    const connected = cip30Of(payer);
    const first = await counted(connected);
    expect(first.settings).toBe(1);
    expect(await counted(connected)).toEqual({ settings: 1, funding: first.funding - 1 });
    expect(await counted(cip30Of(payer))).toEqual(first);

    const prepared = await preparePay(ctx, d, connected, orders, { now: START });
    const inputs = core
      .deserializeTx(prepared.unsignedTx)
      .body()
      .inputs()
      .values()
      .map((input) => ({ txHash: String(input.transactionId()), outputIndex: Number(input.index()) }));
    expect(inputs).toEqual([prepared.walletUtxo.input]);
    expect(prepared.walletUtxo.output.address).toBe(d.wallet.address);
  }, 120_000);

  it("refuses a Pay with less than a minute left to land", async () => {
    const payment: Payment = {
      kind: "vendor",
      address: ADDRESSES.vendor,
      assets: ada(2n * ONE_ADA),
    };
    expect(MIN_PAY_WINDOW_MS).toBe(60_000);
    const { ledger, ctx, d } = await liveAccount({ members: [OTHER_KEY] });
    ledger.chain.tip = START;
    const windowEnd = START + 600_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(windowEnd - MIN_PAY_WINDOW_MS);
      await expect(buildPay(ctx, d, [payment], { collateral })).resolves.toBeDefined();

      vi.setSystemTime(windowEnd - 59_000);
      const refused = await buildPay(ctx, d, [payment], { collateral }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(PayWindowError);
      expect((refused as PayWindowError).remainingMs).toBe(59_000);
      expect((refused as PayWindowError).message).toMatch(/ends in 59 s, under the 60 s/);

      vi.setSystemTime(windowEnd + 1_000);
      await expect(buildPay(ctx, d, [payment], { collateral })).rejects.toMatchObject({
        remainingMs: -1_000,
      });

      const given = await buildPay(ctx, d, [payment], { collateral, now: START });
      expect(given.plan.validUntil).toBe(windowEnd);
    } finally {
      vi.useRealTimers();
    }
  }, 120_000);

  it("buildSweep raises a balance below the min-UTxO to it, and the payer supplies the difference", async () => {
    const { ledger, ctx, d, scripts } = await liveAccount();
    const dust = 100_000n;
    ledger.rewards.set(scriptRewardAddress(scripts.budgetPolicy, 0), dust);
    const least = minCoin(
      output({ address: ADDRESSES.contractor, value: {} }),
      DEFAULT_PROTOCOL_PARAMETERS,
    );
    expect(least).toBeGreaterThan(dust);

    const swept = await buildSweep(ctx, d, ADDRESSES.contractor);
    const toSweeper = core
      .deserializeTx(swept.tx)
      .body()
      .outputs()
      .filter((out) => out.address().toBech32() === ADDRESSES.contractor)
      .map((out) => out.amount().coin());
    expect(toSweeper).toEqual([least]);
    expect(withdrawalsFrom(swept.tx, scriptRewardAddress(scripts.budgetPolicy, 0))).toEqual([dust]);
    const lovelace = (utxos: readonly { value: { lovelace: bigint } }[]) =>
      utxos.reduce((sum, utxo) => sum + utxo.value.lovelace, 0n);
    expect(lovelace(swept.inputs) - lovelace(swept.change)).toBe(least - dust + swept.fee);
  }, 120_000);

  it("buildSwapPolicy returning to a retired instance reuses its reference and retires only the one it leaves", async () => {
    const { ctx, d } = await liveAccount({ published: { interval: WEEK } });
    const unrelated = outRef("d9");
    d.retiredRefs = [unrelated, PUBLISHED];
    const { next } = await buildSwapPolicy(ctx, d, { interval: WEEK });
    expect(next.refs.budgetPolicy).toEqual(PUBLISHED);
    expect(next.retiredRefs).toEqual([unrelated, outRef("d2")]);
    expect(next.retiredRefs).not.toContainEqual(next.refs.budgetPolicy);
  }, 120_000);

  it("buildSwapPolicy prefers the retired reference of an instance to another output at the reference address that holds the same script", async () => {
    const { ledger, ctx, d } = await liveAccount({ published: { interval: WEEK } });
    const published = ledger.utxos.find(({ input }) => input.txHash === PUBLISHED.txHash)!;
    const orphan = outRef("d8");
    ledger.utxos.unshift({ ...published, input: orphan });
    d.retiredRefs = [PUBLISHED];
    const { next } = await buildSwapPolicy(ctx, d, { interval: WEEK });
    expect(next.refs.budgetPolicy).toEqual(PUBLISHED);
    expect(next.retiredRefs).toEqual([outRef("d2")]);
    d.retiredRefs = [];
    expect((await buildSwapPolicy(ctx, d, { interval: WEEK })).next.refs.budgetPolicy).toEqual(orphan);
  }, 120_000);

  it("buildSwapPolicy pays the quorum's withdrawn rewards to the quorum's address and keeps the wallet's value", async () => {
    const { ledger, ctx, d } = await liveAccount({ published: { interval: WEEK } });
    const quorumAccount = quorumRewardAddress(QUORUM, 0);
    ledger.rewards.set(quorumAccount, STRAY);
    const { unsignedTx } = await buildSwapPolicy(ctx, d, { interval: WEEK });
    expect(withdrawalsFrom(unsignedTx, quorumAccount)).toEqual([STRAY]);
    expect(paidTo(unsignedTx, quorumAddress(QUORUM, 0))).toEqual([lovelaceTo(STRAY)]);
    expect(continuationOf(unsignedTx, d.wallet.address).lovelace).toBe(WALLET_VALUE);
  }, 120_000);

  it("buildSwapPolicy refuses a swap that changes nothing, fee terms that cannot settle, or one while the old instance holds rewards", async () => {
    const { ledger, ctx, d, scripts } = await liveAccount({ published: { interval: WEEK } });
    await expect(buildSwapPolicy(ctx, d, { interval: DAY })).rejects.toThrow(/nothing to swap/);
    await expect(buildSwapPolicy(ctx, d, { settleMinLovelace: 1n })).rejects.toThrow(
      /settleMinLovelace \(1\) is below/,
    );
    await expect(buildSwapPolicy(ctx, d, { interval: WEEK })).resolves.toBeDefined();
    ledger.rewards.set(scriptRewardAddress(scripts.budgetPolicy, 0), STRAY);
    await expect(buildSwapPolicy(ctx, d, { interval: WEEK })).rejects.toBeInstanceOf(
      RewardsPendingError,
    );
  }, 120_000);

  it("publishInstanceTx and buildSwapPolicy refuse parameters that params_valid rejects", async () => {
    const { ledger, ctx, d } = await liveAccount();
    const refused: [InstanceChanges, ParamsField][] = [
      [{ interval: 0 }, "interval"],
      [{ feeBps: 150 }, "feeBps"],
      [{ settleThresholds: [{ asset: USDM, amount: ONE_ADA }] }, "settleThresholds"],
      [{ settleMinLovelace: 4_000_000n }, "settleMinLovelace"],
      [{ feeAddress: vestingScriptAddress(0) }, "feeAddress"],
    ];
    for (const [changes, field] of refused) {
      for (const build of [publishInstanceTx, buildSwapPolicy]) {
        const error = await build(ctx, d, changes).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ParamsInvalidError);
        expect((error as ParamsInvalidError).field).toBe(field);
      }
    }
    expect(ledger.submitted).toEqual([]);
  }, 120_000);

  it("buildSwapPolicy publishes nothing, and names publishInstanceTx until the new instance is at the reference address", async () => {
    const { ledger, ctx, d } = await liveAccount();
    const replacement = budgetPolicyScript({ ...d.budgetParams, interval: WEEK });
    const unpublished = await buildSwapPolicy(ctx, d, { interval: WEEK }).catch((e: unknown) => e);
    expect(unpublished).toBeInstanceOf(InstanceNotPublishedError);
    expect((unpublished as Error).message).toContain(scriptHash(replacement));
    expect((unpublished as Error).message).toContain("publishInstanceTx");

    const publication = await publishInstanceTx(ctx, d, { interval: WEEK });
    const held = core
      .deserializeTx(publication!.tx)
      .body()
      .outputs()
      .filter((o) => o.address().toBech32() === d.refAddress);
    expect(held.map((o) => o.scriptRef()?.hash())).toEqual([scriptHash(replacement)]);
    expect(ledger.submitted).toEqual([]);

    ledger.utxos.push(
      toMeshUtxo({
        ...PUBLISHED,
        address: d.refAddress,
        value: { lovelace: 30n * ONE_ADA },
        script: {
          type: "plutus",
          version: "V3",
          code: replacement.code,
          hash: scriptHash(replacement),
        },
      }),
    );
    expect(await publishInstanceTx(ctx, d, { interval: WEEK })).toBeNull();
    const { next } = await buildSwapPolicy(ctx, d, { interval: WEEK });
    expect(next.refs.budgetPolicy).toEqual(PUBLISHED);
    expect(ledger.submitted).toEqual([]);
  }, 120_000);

  it("buildSwapPolicy refuses a pre-registered new credential with rewards, even before the new instance is published", async () => {
    const { ledger, ctx, d } = await liveAccount();
    const replacement = budgetPolicyScript({ ...d.budgetParams, interval: WEEK });
    const rewardAddress = scriptRewardAddress(replacement, 0);
    ledger.registered.add(rewardAddress);
    ledger.rewards.set(rewardAddress, STRAY);
    const refused = await buildSwapPolicy(ctx, d, { interval: WEEK }).catch((error) => error);
    expect(refused).toBeInstanceOf(RewardsPendingError);
    expect(refused.message).toContain(scriptHash(replacement));
    expect(refused.message).toContain(`${STRAY} lovelace`);
    expect(ledger.submitted).toEqual([]);
  }, 120_000);

  it("buildSwapPolicy proceeds once a sweep through the published new instance empties its pre-registered credential", async () => {
    const { ledger, ctx, d, oldHash } = await liveAccount({ published: { interval: WEEK } });
    const budgetParams = { ...d.budgetParams, interval: WEEK };
    const replacement = budgetPolicyScript(budgetParams);
    const newHash = scriptHash(replacement);
    const rewardAddress = scriptRewardAddress(replacement, 0);
    ledger.registered.add(rewardAddress);
    ledger.rewards.set(rewardAddress, STRAY);
    await expect(buildSwapPolicy(ctx, d, { interval: WEEK })).rejects.toBeInstanceOf(
      RewardsPendingError,
    );

    const throughNew = { ...d, budgetParams, refs: { ...d.refs, budgetPolicy: PUBLISHED } };
    const swept = await buildSweep(ctx, throughNew, ADDRESSES.contractor);
    expect(withdrawalsFrom(swept.tx, rewardAddress)).toEqual([STRAY]);
    const references = core.deserializeTx(swept.tx).body().referenceInputs()?.values() ?? [];
    expect(references.map((input) => input.transactionId())).toEqual([PUBLISHED.txHash]);

    ledger.rewards.delete(rewardAddress);
    const swap = await buildSwapPolicy(ctx, d, { interval: WEEK });
    expect(certificatesOf(swap.unsignedTx)).toEqual([
      ["UnRegistrationCertificate", oldHash],
      ["UnRegistrationCertificate", newHash],
      ["RegistrationCertificate", newHash],
    ]);
  }, 120_000);

  it("buildSwapPolicy reuses a published instance, runs every script by reference, and unregisters a pre-registered credential before it registers it", async () => {
    const live = await liveAccount({ published: { interval: WEEK } });
    const { ledger, ctx, d, scripts, oldHash } = live;
    const original = structuredClone(d);
    const replacement = budgetPolicyScript({ ...d.budgetParams, interval: WEEK });
    const newHash = scriptHash(replacement);

    const plain = await buildSwapPolicy(ctx, d, { interval: WEEK });
    ledger.registered.add(scriptRewardAddress(replacement, 0));
    const squatted = await buildSwapPolicy(ctx, d, { interval: WEEK });
    expect(certificatesOf(plain.unsignedTx)).toEqual([
      ["UnRegistrationCertificate", oldHash],
      ["RegistrationCertificate", newHash],
    ]);
    expect(certificatesOf(squatted.unsignedTx)).toEqual([
      ["UnRegistrationCertificate", oldHash],
      ["UnRegistrationCertificate", newHash],
      ["RegistrationCertificate", newHash],
    ]);

    for (const { unsignedTx, next } of [plain, squatted]) {
      const tx = core.deserializeTx(unsignedTx);
      expect(tx.witnessSet().plutusV3Scripts()?.values().length ?? 0).toBe(0);
      expect(tx.body().referenceInputs()?.values().length).toBe(3);
      expect(continuationOf(unsignedTx, d.wallet.address)).toEqual({
        lovelace: WALLET_VALUE,
        tokens: { [d.wallet.scriptHash + d.wallet.tokenName]: 1n },
        spenders: [[newHash, EMPTY_STATE]],
        depositors: [{ scriptHash: scriptHash(scripts.fundedDeposit), data: { int: 0n } }],
      });
      expect(next).toEqual({
        ...original,
        budgetParams: { ...original.budgetParams, interval: WEEK },
        refs: { ...original.refs, budgetPolicy: PUBLISHED },
        retiredRefs: [outRef("d2")],
      });
    }
    expect(d).toEqual(original);
  }, 120_000);
});

describe("closing and migrating built offline", () => {
  const WALLET_ADA = 50n * ONE_ADA;
  const HELD_USDM = 7_000n;
  const REF_ADA = 30n * ONE_ADA;
  const SETTINGS_ADA = 3n * ONE_ADA;
  const QUORUM_REWARDS = 4n * ONE_ADA;
  const NEXT_QUORUM_REWARDS = ONE_ADA;
  const KEY_DEPOSIT = BigInt(DEFAULT_PROTOCOL_PARAMETERS.keyDeposit);
  const NEXT_QUORUM: Quorum = {
    members: ["a2", "a3", "a4"].map((b) => b.repeat(28)),
    threshold: 2,
  };
  type OwnRefName = Exclude<RefName, "vesting">;
  const OWN_REFS: OwnRefName[] = [
    "wallet",
    "budgetPolicy",
    "fundedDeposit",
    "accountSettings",
    "policySettings",
  ];
  const usdm = USDM.policyId + USDM.assetName;
  const home = quorumAddress(QUORUM, 0);
  const outRef = (byte: string) => ({ txHash: byte.repeat(32), outputIndex: 0 });
  const key = ({ txHash, outputIndex }: TxInput) => `${txHash}#${outputIndex}`;

  type Ledger = ReturnType<typeof offlineLedger>;

  function publish(ledger: Ledger, address: string, script: PlutusScript, at: TxInput) {
    ledger.utxos.push(
      toMeshUtxo({
        ...at,
        address,
        value: { lovelace: REF_ADA },
        script: { type: "plutus", version: "V3", code: script.code, hash: scriptHash(script) },
      }),
    );
    return at;
  }

  function publishOwn(ledger: Ledger, d: AccountDeployment, names: OwnRefName[], prefix: string) {
    const scripts = accountScripts(d);
    names.forEach((name, k) => {
      d.refs[name] = publish(ledger, d.refAddress, scripts[name], outRef(`${prefix}${k}`));
    });
  }

  const delegatedOf = (d: AccountDeployment) => ({
    budget: scriptHash(budgetPolicyScript(d.budgetParams)),
    deposit: scriptHash(fundedDepositScript(d.depositParams)),
  });

  const rewardAccountsOf = (d: AccountDeployment) => ({
    budget: scriptRewardAddress(budgetPolicyScript(d.budgetParams), 0),
    deposit: scriptRewardAddress(fundedDepositScript(d.depositParams), 0),
  });

  function launchSettings(ledger: Ledger, d: AccountDeployment, config: PolicyConfig, at: string) {
    return (["accountSettings", "policySettings"] as const).map((name, k) => {
      const policyId = d[name].scriptHash;
      const current =
        name === "accountSettings"
          ? walletConfigToData({ members: [OTHER_KEY], threshold: 1 })
          : policyConfigToData(config);
      const utxo: UTxO = {
        input: outRef(`${at}${k + 2}`),
        output: {
          address: core.scriptHashToBech32(policyId, undefined, 0),
          amount: [
            { unit: "lovelace", quantity: String(SETTINGS_ADA) },
            { unit: policyId + SETTINGS_TOKEN_NAME, quantity: "1" },
          ],
          plutusData: serializeData(settingsDatumToData({ current, next: null, nextApply: null })),
        },
      };
      ledger.utxos.push(utxo);
      return utxo;
    });
  }

  async function openAccount() {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const d = await planAccount(ctx, input);
    publishOwn(ledger, d, OWN_REFS, "e");
    const retired = budgetPolicyScript({ ...d.budgetParams, interval: 7 * DAY });
    d.retiredRefs = [publish(ledger, d.refAddress, retired, outRef("e7"))];
    const otherAccount = budgetPolicyScript({ ...d.budgetParams, feeBps: 30 });
    const foreign = publish(ledger, d.refAddress, otherAccount, outRef("e8"));
    d.refs.vesting = publish(ledger, scriptStoreAddress(0), vestingScript(), outRef("e9"));

    const settings = launchSettings(ledger, d, input.config, "f");
    const hashes = delegatedOf(d);
    const wallet: UTxO = {
      input: outRef("f4"),
      output: {
        address: d.wallet.address,
        amount: [
          { unit: "lovelace", quantity: String(WALLET_ADA) },
          { unit: usdm, quantity: String(HELD_USDM) },
          { unit: d.wallet.scriptHash + d.wallet.tokenName, quantity: "1" },
        ],
        plutusData: serializeData(
          walletDatumToData({
            spenders: [{ scriptHash: hashes.budget, data: policyStateToData(EMPTY_STATE) }],
            depositors: [{ scriptHash: hashes.deposit, data: 0 }],
          }),
        ),
      },
    };
    ledger.utxos.push(wallet);
    return { ledger, ctx, input, d, foreign, settings, wallet, hashes };
  }

  const inputsOf = (txHex: string): TxInput[] =>
    core
      .deserializeTx(txHex)
      .body()
      .inputs()
      .values()
      .map((i) => ({ txHash: i.transactionId(), outputIndex: Number(i.index()) }));

  const attached = (txHex: string) =>
    core.deserializeTx(txHex).witnessSet().plutusV3Scripts()?.values().length ?? 0;

  const referenced = (txHex: string) =>
    core.deserializeTx(txHex).body().referenceInputs()?.values().length ?? 0;

  const minted = (txHex: string): Record<string, bigint> =>
    Object.fromEntries(core.deserializeTx(txHex).body().mint() ?? []);

  async function refusal(building: Promise<unknown>): Promise<Error> {
    const error = await building.then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!(error instanceof Error)) throw new Error("expected the builder to refuse");
    return error;
  }

  it("buildClose returns every asset to the quorum in one transaction run by reference, then reclaims only this account's reference scripts", async () => {
    const { ledger, ctx, d, foreign, settings, wallet, hashes } = await openAccount();
    ledger.rewards.set(quorumRewardAddress(QUORUM, 0), QUORUM_REWARDS);
    const txs = await buildClose(ctx, d);
    expect(txs).toHaveLength(2);
    const [close, reclaim] = txs as [string, string];

    expect([attached(close), referenced(close)]).toEqual([0, 5]);
    expect(inputsOf(close)).toEqual(
      expect.arrayContaining([wallet.input, ...settings.map((u) => u.input)]),
    );
    expect(certificatesOf(close)).toEqual([
      ["UnRegistrationCertificate", hashes.budget],
      ["UnRegistrationCertificate", hashes.deposit],
    ]);
    expect(minted(close)).toEqual({
      [d.wallet.scriptHash + d.wallet.tokenName]: -1n,
      [d.accountSettings.scriptHash + SETTINGS_TOKEN_NAME]: -1n,
      [d.policySettings.scriptHash + SETTINGS_TOKEN_NAME]: -1n,
    });
    const member = QUORUM.members[0]!;
    expect(ownSpend(close, member, { read: [], policies: accountPolicies(d) }).minted).toEqual([]);
    expect(ownSpend(close, member, { read: [] }).minted).toHaveLength(3);
    expect(withdrawalsFrom(close, quorumRewardAddress(QUORUM, 0))).toEqual([QUORUM_REWARDS]);
    expect(paidTo(close, home)).toEqual([
      {
        lovelace: WALLET_ADA + 2n * SETTINGS_ADA + 2n * KEY_DEPOSIT + QUORUM_REWARDS,
        tokens: { [usdm]: HELD_USDM },
        datum: undefined,
      },
    ]);

    const reclaimed = [...OWN_REFS.map((name) => d.refs[name]!), ...d.retiredRefs];
    const spent = inputsOf(reclaim);
    expect(spent).toEqual(expect.arrayContaining(reclaimed));
    expect(spent).not.toContainEqual(foreign);
    expect(spent).not.toContainEqual(d.refs.vesting);
    expect(spent.filter((i) => i.txHash === resolveTxHash(close))).toHaveLength(1);
    expect(spent).toHaveLength(reclaimed.length + 1);
    expect([attached(reclaim), referenced(reclaim)]).toEqual([0, 0]);
    expect(paidTo(reclaim, home)).toEqual([
      { lovelace: 6n * REF_ADA, tokens: {}, datum: undefined },
    ]);

    ledger.spent.add(key(wallet.input));
    const stale = await refusal(submitAccountTx(ctx, close));
    expect(stale).toBeInstanceOf(StaleAccountError);
    expect((stale as StaleAccountError).spent).toEqual([wallet.input]);
    expect(stale.message).toMatch(/Spent or not yet visible on chain: .*wait for the indexer/);
    expect(stale.message).toMatch(/otherwise rebuild it against the current UTxO/);
    expect(ledger.submitted).toEqual([]);
    ledger.spent.clear();
    await expect(submitAccountTx(ctx, close)).resolves.toBe(resolveTxHash(close));
    expect(ledger.submitted).toEqual([close]);

    const unresolved = await refusal(submitAccountTx(ctx, reclaim));
    expect(unresolved).toBeInstanceOf(StaleAccountError);
    expect((unresolved as StaleAccountError).spent).toEqual(
      spent.filter((i) => i.txHash === resolveTxHash(close)),
    );
    expect(ledger.submitted).toEqual([close]);
  }, 120_000);

  it("buildClose refuses while budget_policy or funded_deposit holds rewards", async () => {
    const { ledger, ctx, d } = await openAccount();
    const accounts = rewardAccountsOf(d);
    ledger.rewards.set(accounts.budget, 3n * ONE_ADA);
    const budget = await refusal(buildClose(ctx, d));
    expect(budget).toBeInstanceOf(RewardsPendingError);
    expect(budget.message).toMatch(/budget_policy .* 3000000 lovelace.*sweep/);

    ledger.rewards.delete(accounts.budget);
    ledger.rewards.set(accounts.deposit, 2n * ONE_ADA);
    const deposit = await refusal(buildClose(ctx, d));
    expect(deposit).toBeInstanceOf(RewardsPendingError);
    expect(deposit.message).toMatch(/funded_deposit .* 2000000 lovelace.*Deposit/);
  }, 120_000);

  it("buildClose closes what a migration leaves behind only on the caller's word that the wallet is gone, whatever the registration of funded_deposit", async () => {
    const { ledger, ctx, d, settings, wallet } = await openAccount();
    const gone = { walletGone: true };
    await expect(buildClose(ctx, d, gone)).rejects.toThrow(/still holds the wallet NFT/);
    ledger.spent.add(key(wallet.input));
    await expect(buildClose(ctx, d)).rejects.toThrow(/\{ walletGone: true \}/);

    ledger.registered.add(rewardAccountsOf(d).deposit);
    ledger.rewards.set(quorumRewardAddress(QUORUM, 0), QUORUM_REWARDS);
    const [close, reclaim, ...rest] = await buildClose(ctx, d, gone);
    expect(rest).toEqual([]);
    expect([attached(close!), referenced(close!), certificatesOf(close!)]).toEqual([0, 2, []]);
    expect(inputsOf(close!)).toEqual(expect.arrayContaining(settings.map((u) => u.input)));
    expect(inputsOf(close!)).not.toContainEqual(wallet.input);
    expect(minted(close!)).toEqual({
      [d.accountSettings.scriptHash + SETTINGS_TOKEN_NAME]: -1n,
      [d.policySettings.scriptHash + SETTINGS_TOKEN_NAME]: -1n,
    });
    expect(withdrawalsFrom(close!, quorumRewardAddress(QUORUM, 0))).toEqual([QUORUM_REWARDS]);
    expect(paidTo(close!, home)).toEqual([
      { lovelace: 2n * SETTINGS_ADA + QUORUM_REWARDS, tokens: {}, datum: undefined },
    ]);
    expect(inputsOf(reclaim!).filter((i) => i.txHash === resolveTxHash(close!))).toHaveLength(1);

    settings.forEach((u) => ledger.spent.add(key(u.input)));
    const [alone, ...none] = await buildClose(ctx, d, gone);
    expect(none).toEqual([]);
    expect(paidTo(alone!, home)).toEqual([
      { lovelace: 6n * REF_ADA, tokens: {}, datum: undefined },
    ]);

    [...OWN_REFS.map((name) => d.refs[name]!), ...d.retiredRefs].forEach((ref) =>
      ledger.spent.add(key(ref)),
    );
    await expect(buildClose(ctx, d, gone)).rejects.toThrow(/Nothing of the account is left/);
  }, 120_000);

  async function migrating() {
    const open = await openAccount();
    const next = await planAccount(open.ctx, {
      ...open.input,
      quorum: NEXT_QUORUM,
      initialFunds: [],
    });
    publishOwn(open.ledger, next, ["wallet", "budgetPolicy", "fundedDeposit"], "d");
    const nextSettings = launchSettings(open.ledger, next, open.input.config, "c");
    return { ...open, next, nextSettings };
  }

  it("buildMigrate moves the whole value to the new wallet in one transaction both quorums authorize, every script by reference", async () => {
    const { ledger, ctx, d, next, wallet, hashes } = await migrating();
    ledger.rewards.set(quorumRewardAddress(QUORUM, 0), QUORUM_REWARDS);
    ledger.rewards.set(quorumRewardAddress(NEXT_QUORUM, 0), NEXT_QUORUM_REWARDS);
    const original = structuredClone(d);
    const tx = await buildMigrate(ctx, d, next);

    expect([attached(tx), referenced(tx)]).toEqual([0, 6]);
    expect(inputsOf(tx)).toEqual(expect.arrayContaining([wallet.input, next.wallet.seed]));
    const fresh = delegatedOf(next);
    expect(certificatesOf(tx)).toEqual([
      ["UnRegistrationCertificate", hashes.budget],
      ["UnRegistrationCertificate", hashes.deposit],
      ["RegistrationCertificate", fresh.budget],
      ["RegistrationCertificate", fresh.deposit],
    ]);
    const newNft = next.wallet.scriptHash + next.wallet.tokenName;
    expect(minted(tx)).toEqual({ [d.wallet.scriptHash + d.wallet.tokenName]: -1n, [newNft]: 1n });
    expect(withdrawalsFrom(tx, quorumRewardAddress(QUORUM, 0))).toEqual([QUORUM_REWARDS]);
    expect(withdrawalsFrom(tx, quorumRewardAddress(NEXT_QUORUM, 0))).toEqual([
      NEXT_QUORUM_REWARDS,
    ]);
    const initial = walletDatumToData({
      spenders: [{ scriptHash: fresh.budget, data: policyStateToData(EMPTY_STATE) }],
      depositors: [{ scriptHash: fresh.deposit, data: 0 }],
    });
    expect(paidTo(tx, next.wallet.address)).toEqual([
      {
        lovelace: WALLET_ADA + QUORUM_REWARDS + NEXT_QUORUM_REWARDS,
        tokens: { [usdm]: HELD_USDM, [newNft]: 1n },
        datum: serializeData(initial),
      },
    ]);
    expect(paidTo(tx, home)).toEqual([]);
    expect(d).toEqual(original);
  }, 120_000);

  it("buildMigrate refuses while rewards are pending, when a new credential is already registered, before the new Settings are launched, or to the same quorum", async () => {
    const { ledger, ctx, d, next, nextSettings } = await migrating();
    const old = rewardAccountsOf(d);
    for (const account of [old.budget, old.deposit]) {
      ledger.rewards.set(account, ONE_ADA);
      expect(await refusal(buildMigrate(ctx, d, next))).toBeInstanceOf(RewardsPendingError);
      ledger.rewards.delete(account);
    }
    ledger.registered.add(rewardAccountsOf(next).budget);
    expect(await refusal(buildMigrate(ctx, d, next))).toBeInstanceOf(PreregisteredError);
    ledger.registered.clear();
    ledger.spent.add(key(nextSettings[1]!.input));
    await expect(buildMigrate(ctx, d, next)).rejects.toThrow(/no policySettings UTxO/);
    ledger.spent.add(key(nextSettings[0]!.input));
    await expect(buildMigrate(ctx, d, next)).rejects.toThrow(
      /no accountSettings or policySettings UTxO/,
    );
    await expect(buildMigrate(ctx, d, { ...next, quorum: QUORUM })).rejects.toThrow(
      /same quorum/,
    );
  }, 120_000);
});
