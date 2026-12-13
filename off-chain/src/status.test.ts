import {
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  type WalletConfig,
  walletConfigToData,
  walletDatumToData,
} from "@contracts-library/meshjs";
import { core, type Data, serializeData, type UTxO } from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import type { AccountDeployment } from "./account.js";
import { periodEnd } from "./accounting.js";
import type { TxContext } from "./chain.js";
import {
  type AssetAmount,
  EMPTY_STATE,
  type PolicyConfig,
  policyConfigToData,
  type PolicyState,
  policyStateToData,
} from "./data.js";
import { freezeConfig, FROZEN_KEY } from "./governance.js";
import type { ChainProvider } from "./node.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash } from "./scripts.js";
import { formatStatus, readAccount } from "./status.js";
import {
  ADA,
  ADDRESSES,
  fixtureConfig,
  fixtureDepositParams,
  fixtureParams,
  USDM,
  WALLET_TOKEN_NAME,
} from "./testing/fixture.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const PERIOD_END = periodEnd(NOW, DAY);
const HOT_KEY = "f1".repeat(28);
const NEW_KEY = "f2".repeat(28);
const WALLET_HASH = "a2".repeat(28);
const WALLET_NFT = WALLET_HASH + WALLET_TOKEN_NAME;

const d: AccountDeployment = {
  networkId: 0,
  quorum: { members: ["a1", "a2", "a3"].map((byte) => byte.repeat(28)), threshold: 2 },
  hotKey: HOT_KEY,
  wallet: {
    seed: { txHash: "11".repeat(32), outputIndex: 0 },
    tokenName: WALLET_TOKEN_NAME,
    scriptHash: WALLET_HASH,
    address: ADDRESSES.scriptWithStake,
  },
  accountSettings: {
    seed: { txHash: "12".repeat(32), outputIndex: 0 },
    scriptHash: "a5".repeat(28),
  },
  policySettings: {
    seed: { txHash: "13".repeat(32), outputIndex: 0 },
    scriptHash: "a6".repeat(28),
  },
  budgetParams: fixtureParams(),
  depositParams: fixtureDepositParams(),
  refAddress: ADDRESSES.script,
  refs: {},
  retiredRefs: [],
};

const ada = (lovelace: bigint): AssetAmount => ({ asset: ADA, amount: lovelace });
const usdm = (amount: bigint): AssetAmount => ({ asset: USDM, amount });

type Proposal<T> = { value: T; applyAfter: number } | null;

type Chain = {
  state?: PolicyState;
  config?: PolicyConfig;
  walletConfig?: WalletConfig;
  pendingAccountConfig?: Proposal<WalletConfig>;
  pendingPolicy?: Proposal<PolicyConfig>;
  held?: AssetAmount[];
};

const unitOf = ({ asset }: AssetAmount) =>
  asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName;

const settingsAddress = (policyId: string) => core.scriptHashToBech32(policyId, undefined, 0);

function settingsUtxo<T>(
  policyId: string,
  at: number,
  current: T,
  pending: Proposal<T> | undefined,
  toData: (value: T) => Data,
  datum: { next?: Data | null; nextApply?: number | null } = {},
): UTxO {
  const next = datum.next === undefined ? (pending ? toData(pending.value) : null) : datum.next;
  const nextApply =
    datum.nextApply === undefined ? (pending ? pending.applyAfter : null) : datum.nextApply;
  return {
    input: { txHash: String(at).repeat(32), outputIndex: 0 },
    output: {
      address: settingsAddress(policyId),
      amount: [
        { unit: "lovelace", quantity: "3000000" },
        { unit: policyId + SETTINGS_TOKEN_NAME, quantity: "1" },
      ],
      plutusData: serializeData(settingsDatumToData({ current: toData(current), next, nextApply })),
    },
  };
}

function chainOf(c: Chain = {}, settings: Partial<Record<"account" | "policy", UTxO>> = {}) {
  const hashes = {
    budget: scriptHash(budgetPolicyScript(d.budgetParams)),
    deposit: scriptHash(fundedDepositScript(d.depositParams)),
  };
  const held = c.held ?? [ada(120_000_000n), usdm(30_000_000n)];
  const walletUtxo: UTxO = {
    input: { txHash: "d5".repeat(32), outputIndex: 0 },
    output: {
      address: d.wallet.address,
      amount: [
        ...held.map((entry) => ({ unit: unitOf(entry), quantity: String(entry.amount) })),
        { unit: WALLET_NFT, quantity: "1" },
      ],
      plutusData: serializeData(
        walletDatumToData({
          spenders: [
            { scriptHash: hashes.budget, data: policyStateToData(c.state ?? EMPTY_STATE) },
          ],
          depositors: [{ scriptHash: hashes.deposit, data: 0 }],
        }),
      ),
    },
  };
  const walletConfig = c.walletConfig ?? { members: [HOT_KEY], threshold: 1 };
  const utxos = [
    walletUtxo,
    settings.account ??
      settingsUtxo(
        d.accountSettings.scriptHash,
        14,
        walletConfig,
        c.pendingAccountConfig,
        walletConfigToData,
      ),
    settings.policy ??
      settingsUtxo(
        d.policySettings.scriptHash,
        15,
        c.config ?? fixtureConfig(),
        c.pendingPolicy,
        policyConfigToData,
      ),
  ];
  const provider = {
    fetchAddressUTxOs: async (address: string, asset?: string) =>
      utxos.filter(
        (u) =>
          u.output.address === address &&
          (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
      ),
  };
  const ctx: Pick<TxContext, "provider" | "network"> = {
    provider: provider as unknown as ChainProvider,
    network: "preprod",
  };
  return { ctx, walletUtxo };
}

const busy: PolicyState = {
  period: PERIOD_END,
  spent: [ada(5_000_000n), usdm(20_000_000n)],
  owed: [ada(10_000_000n), usdm(40_000_000n)],
};

describe("readAccount", () => {
  it("reads the balance, the period budget left, the fee owed and the signers", async () => {
    const { ctx, walletUtxo } = chainOf({ state: busy });
    const status = await readAccount(ctx, d, NOW);
    expect(status.walletUtxo).toEqual(walletUtxo);
    expect(status.balance).toEqual([
      ada(120_000_000n),
      usdm(30_000_000n),
      { asset: { policyId: WALLET_HASH, assetName: WALLET_TOKEN_NAME }, amount: 1n },
    ]);
    expect(status.state).toEqual(busy);
    expect(status.config).toEqual(fixtureConfig());
    expect(status.walletConfig).toEqual({ members: [HOT_KEY], threshold: 1 });
    expect(status.frozen).toBe(false);
    expect(status.remaining).toEqual([ada(95_000_000n), usdm(480_000_000n)]);
    expect(status.owedWhole).toEqual([ada(1_000n), usdm(4_000n)]);
    expect(status.pendingAccountConfig).toBeNull();
    expect(status.pendingPolicy).toBeNull();
  });

  it("gives back the whole caps once the period has changed", async () => {
    const { ctx } = chainOf({ state: busy });
    const whole = [ada(100_000_000n), usdm(500_000_000n)];
    expect((await readAccount(ctx, d, PERIOD_END)).remaining).toEqual(whole);
    expect((await readAccount(ctx, d, PERIOD_END + 5 * DAY)).remaining).toEqual(whole);
    expect((await readAccount(ctx, d, PERIOD_END - 1)).remaining).toEqual([
      ada(95_000_000n),
      usdm(480_000_000n),
    ]);
    const fresh = chainOf();
    expect((await readAccount(fresh.ctx, d, NOW)).remaining).toEqual(whole);
  });

  it("keeps an asset that has not been spent at its whole cap", async () => {
    const { ctx } = chainOf({ state: { ...busy, spent: [ada(1_000_000n)], owed: [] } });
    const status = await readAccount(ctx, d, NOW);
    expect(status.remaining).toEqual([ada(99_000_000n), usdm(500_000_000n)]);
    expect(status.owedWhole).toEqual([]);
  });

  it("reports no budget left rather than a negative one after a cap was lowered", async () => {
    const lowered = { ...fixtureConfig(), budgets: [ada(3_000_000n), usdm(500_000_000n)] };
    const { ctx } = chainOf({ state: busy, config: lowered });
    expect((await readAccount(ctx, d, NOW)).remaining).toEqual([ada(0n), usdm(480_000_000n)]);
  });

  it("lists no remaining budget for an asset with no cap and truncates the fee owed", async () => {
    const adaOnly = { ...fixtureConfig(), budgets: [ada(100_000_000n)] };
    const owed = [ada(123_456n), usdm(9_999n)];
    const { ctx } = chainOf({ state: { ...busy, owed }, config: adaOnly });
    const status = await readAccount(ctx, d, NOW);
    expect(status.remaining).toEqual([ada(95_000_000n)]);
    expect(status.owedWhole).toEqual([ada(12n)]);
  });

  it("recognises a frozen account and both pending proposals", async () => {
    const changed = { ...fixtureConfig(), budgets: [ada(900_000_000n), usdm(500_000_000n)] };
    const { ctx } = chainOf({
      walletConfig: freezeConfig(),
      pendingAccountConfig: {
        value: { members: [NEW_KEY], threshold: 1 },
        applyAfter: NOW + 1_000,
      },
      pendingPolicy: { value: changed, applyAfter: NOW + 2_000 },
    });
    const status = await readAccount(ctx, d, NOW);
    expect(status.frozen).toBe(true);
    expect(status.walletConfig).toEqual({ members: [FROZEN_KEY], threshold: 1 });
    expect(status.pendingAccountConfig).toEqual({
      value: { members: [NEW_KEY], threshold: 1 },
      applyAfter: NOW + 1_000,
    });
    expect(status.pendingPolicy).toEqual({ value: changed, applyAfter: NOW + 2_000 });
    expect(status.config).toEqual(fixtureConfig());
  });

  it("is not frozen when the key list or the threshold differ from the freeze", async () => {
    for (const walletConfig of [
      { members: [FROZEN_KEY, HOT_KEY], threshold: 1 },
      { members: [FROZEN_KEY, HOT_KEY], threshold: 2 },
      { members: [HOT_KEY], threshold: 1 },
    ]) {
      const { ctx } = chainOf({ walletConfig });
      expect((await readAccount(ctx, d, NOW)).frozen).toBe(false);
    }
  });

  it("defaults the time to the clock", async () => {
    const { ctx } = chainOf({ state: busy });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      expect((await readAccount(ctx, d)).remaining[0]).toEqual(ada(95_000_000n));
      vi.setSystemTime(PERIOD_END + 1);
      expect((await readAccount(ctx, d)).remaining[0]).toEqual(ada(100_000_000n));
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a Settings datum with a proposal and no apply time, or the reverse", async () => {
    const policyId = d.policySettings.scriptHash;
    const config = fixtureConfig();
    const half = (datum: { next?: Data | null; nextApply?: number | null }) =>
      chainOf({}, { policy: settingsUtxo(policyId, 15, config, null, policyConfigToData, datum) });
    await expect(
      readAccount(half({ next: policyConfigToData(config), nextApply: null }).ctx, d, NOW),
    ).rejects.toThrow(/policy Settings datum holds a proposal without its apply time/);
    await expect(readAccount(half({ next: null, nextApply: NOW }).ctx, d, NOW)).rejects.toThrow(
      /policy Settings datum holds a proposal without its apply time/,
    );
  });

  it("names the account when its wallet is not at the address", async () => {
    const { ctx } = chainOf();
    const elsewhere = { ...d, wallet: { ...d.wallet, address: ADDRESSES.script } };
    await expect(readAccount(ctx, elsewhere, NOW)).rejects.toThrow(/holds the wallet NFT/);
  });
});

describe("formatStatus", () => {
  const apply = Date.UTC(2026, 11, 11, 12, 30, 0);
  const wallet = `Wallet: ${ADDRESSES.scriptWithStake}`;
  const utxo = `Wallet UTxO: ${"d5".repeat(32)}#0`;

  it("writes the balance, the period budget, the fee owed and no pending change", async () => {
    const { ctx } = chainOf({ state: busy });
    const text = formatStatus(await readAccount(ctx, d, NOW), d, NOW);
    expect(text).toBe(
      [
        wallet,
        utxo,
        `Signers: ${HOT_KEY} (1 of 1 must sign)`,
        "Balance: 120 ADA, 30000000 USDM (c0c0c0c0...)",
        "Budget for the current period, which ends 2026-12-12T00:00:00.000Z:",
        "  ADA: cap 100, spent 5, remaining 95",
        "  USDM (c0c0c0c0...): cap 500000000, spent 20000000, remaining 480000000",
        "Fee owed: 0.001 ADA, 4000 USDM (c0c0c0c0...)",
        "Pending changes:",
        "  none",
      ].join("\n"),
    );
  });

  it("shows nothing spent in a new period, and a frozen account with its changes", async () => {
    const changed = { ...fixtureConfig(), budgets: [ada(900_000_000n), usdm(500_000_000n)] };
    const { ctx } = chainOf({
      state: busy,
      walletConfig: freezeConfig(),
      pendingAccountConfig: { value: { members: [NEW_KEY], threshold: 1 }, applyAfter: apply },
      pendingPolicy: { value: changed, applyAfter: apply + 60_000 },
    });
    const later = PERIOD_END + 3_600_000;
    const text = formatStatus(await readAccount(ctx, d, later), d, later);
    expect(text).toBe(
      [
        wallet,
        utxo,
        "Signers: frozen, no key can sign for the account",
        "Balance: 120 ADA, 30000000 USDM (c0c0c0c0...)",
        "Budget for the current period, which ends 2026-12-13T00:00:00.000Z:",
        "  ADA: cap 100, spent 0, remaining 100",
        "  USDM (c0c0c0c0...): cap 500000000, spent 0, remaining 500000000",
        "Fee owed: 0.001 ADA, 4000 USDM (c0c0c0c0...)",
        "Pending changes:",
        `  account config, applies after 2026-12-11T12:30:00.000Z: ${NEW_KEY} (1 of 1 must sign)`,
        "  policy, applies after 2026-12-11T12:31:00.000Z: budgets 900 ADA, 500000000 USDM " +
          "(c0c0c0c0...); payees 2; payroll employees 1; funders 1; max network fee 1 ADA",
      ].join("\n"),
    );
  });

  it("writes an empty wallet, a pending freeze and an account with no budgets", async () => {
    const { ctx } = chainOf({
      held: [],
      config: { ...fixtureConfig(), budgets: [] },
      pendingAccountConfig: { value: freezeConfig(), applyAfter: apply },
    });
    const text = formatStatus(await readAccount(ctx, d, NOW), d, NOW);
    expect(text.split("\n").slice(3)).toEqual([
      "Balance: empty",
      "Budget for the current period, which ends 2026-12-12T00:00:00.000Z:",
      "  no budgets",
      "Fee owed: none",
      "Pending changes:",
      "  account config, applies after 2026-12-11T12:30:00.000Z: " +
        "frozen, no key can sign for the account",
    ]);
  });
});
