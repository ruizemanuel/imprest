import {
  core,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeAddress,
  type IFetcher,
  MeshWallet,
  serializeRewardAddress,
  type UTxO,
  type YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import {
  buildPay,
  configWarnings,
  createAccountTxs,
  type CreateAccountInput,
  planAccount,
} from "./account.js";
import type { Payment } from "./accounting.js";
import type { TxContext } from "./chain.js";
import type { PolicyConfig } from "./data.js";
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
import { allQuorumScript, type Quorum, quorumRewardAddress } from "./quorum.js";
import { DEVNET_PAY_BACKDATE_MS, devnetPayTime } from "./testing/devnet.js";
import { ADA, ADDRESSES, fixtureConfig, keyAddress, keyHash } from "./testing/fixture.js";

const HOT_KEY = deserializeAddress(ADDRESSES.vendor).pubKeyHash;
const OTHER_KEY = "f0".repeat(28);
const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;

function withMargin(config: PolicyConfig, startMargin: number): PolicyConfig {
  return { ...config, payroll: { ...config.payroll, startMargin } };
}

it("configWarnings flags the hot key in payees, funders or employees, the fee address in payees, and a start margin under a minute", () => {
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

  expect(configWarnings(withMargin(config, 59_999), OTHER_KEY)).toEqual([
    expect.stringMatching(/start margin of 59999 ms/),
  ]);
  expect(configWarnings(withMargin(config, 999), OTHER_KEY)).toEqual([
    expect.stringMatching(/start margin of 999 ms .* every payroll payment fails/),
  ]);
  expect(configWarnings(withMargin(config, 60_000), OTHER_KEY)).toEqual([]);

  const noEmployees = { ...config, payroll: { ...config.payroll, employees: [], startMargin: 0 } };
  expect(configWarnings(noEmployees, OTHER_KEY)).toEqual([]);
});

const QUORUM: Quorum = { members: ["a1", "a2", "a3"].map((b) => b.repeat(28)), threshold: 2 };

function offlineLedger() {
  const utxos: UTxO[] = [];
  const rewards = new Map<string, bigint>();
  const registered = new Set<string>();
  const fetcher: Partial<IFetcher> = {
    fetchProtocolParameters: async () => ({ ...DEFAULT_PROTOCOL_PARAMETERS }),
    fetchCostModels: async () => [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ],
    fetchUTxOs: async (hash) => utxos.filter((u) => u.input.txHash === hash),
    fetchAddressUTxOs: async (address, asset) =>
      utxos.filter(
        (u) =>
          u.output.address === address &&
          (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
      ),
    fetchAccountInfo: async (address) => ({
      active: registered.has(address),
      balance: "0",
      rewards: String(rewards.get(address) ?? 0n),
      withdrawals: "0",
    }),
    get: async (url) => {
      const account = /^accounts\/(.+)$/.exec(url)?.[1];
      if (account === undefined) throw new Error(`unexpected GET ${url}`);
      if (!registered.has(account)) throw JSON.stringify({ status: 404 });
      return { active: true };
    },
  };
  return { provider: fetcher as unknown as ChainProvider, utxos, rewards, registered };
}

async function offlineAccount(payerAda: bigint[], config: PolicyConfig = fixtureConfig()) {
  const ledger = offlineLedger();
  const payer = new MeshWallet({
    networkId: 0,
    fetcher: ledger.provider,
    key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
  });
  await payer.init();
  const address = await payer.getChangeAddress();
  payerAda.forEach((ada, outputIndex) =>
    ledger.utxos.push({
      input: { txHash: "5e".repeat(32), outputIndex },
      output: { address, amount: [{ unit: "lovelace", quantity: String(ada * ONE_ADA) }] },
    }),
  );
  const ctx: TxContext = { provider: ledger.provider, network: "preprod", payer };
  const input: CreateAccountInput = {
    quorum: QUORUM,
    hotKey: OTHER_KEY,
    config,
    interval: DAY,
    feeBps: 20,
    feeAddress: ADDRESSES.fee,
    settleThresholds: [{ asset: ADA, amount: 100n * ONE_ADA }],
    settleMinLovelace: 1_500_000n,
    initialFunds: [{ asset: ADA, amount: 50n * ONE_ADA }],
  };
  return { ledger, ctx, input };
}

function withdrawalsFrom(txHex: string, rewardAddress: string): bigint[] {
  const withdrawals = core.deserializeTx(txHex).body().withdrawals();
  return [...(withdrawals ?? new Map()).entries()]
    .filter(([account]) => String(account) === rewardAddress)
    .map(([, amount]) => BigInt(amount));
}

describe("account creation, built offline", () => {
  it("withdraws the quorum's rewards in the first quorum transaction only", async () => {
    const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const quorumAccount = quorumRewardAddress(QUORUM, 0);
    ledger.registered.add(quorumAccount);
    ledger.registered.add(serializeRewardAddress(allQuorumScript(QUORUM).hash, true, 0));
    ledger.rewards.set(quorumAccount, 3n * ONE_ADA);

    const d = await planAccount(ctx, input);
    const txs = await createAccountTxs(ctx, d, input);
    expect(txs.map((tx) => withdrawalsFrom(tx, quorumAccount))).toEqual([
      [],
      [],
      [3n * ONE_ADA],
      [0n],
    ]);
  }, 120_000);

  it("planAccount asks for a UTxO to pay with besides the three seeds", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 10_000n]);
    await expect(planAccount(ctx, input)).rejects.toThrow(
      /has 3 UTxOs and needs at least four: .* seed .* and one more to pay/,
    );
  });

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
