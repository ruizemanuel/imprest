import {
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  settingsDatumToData,
  type WalletConfig,
  walletConfigToData,
} from "@contracts-library/meshjs";
import {
  core,
  type Data,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  type IFetcher,
  MeshWallet,
  minCoin,
  output,
  resolveTxHash,
  serializeData,
  toMeshUtxo,
  type UTxO,
} from "@meshsdk/core";

import { accountScripts, type CreateAccountInput, planAccount } from "../account.js";
import type { TxContext } from "../chain.js";
import { type PolicyConfig, policyConfigToData } from "../data.js";
import type { ChainProvider } from "../node.js";
import type { Quorum } from "../quorum.js";
import { scriptHash } from "../scripts.js";
import { ADA, ADDRESSES, fixtureConfig } from "./fixture.js";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;

export const OFFLINE_QUORUM: Quorum = {
  members: ["a1", "a2", "a3"].map((b) => b.repeat(28)),
  threshold: 2,
};
export const OFFLINE_HOT_KEY = "f0".repeat(28);
export const ACTIVE_CONFIG: WalletConfig = { members: [OFFLINE_HOT_KEY], threshold: 1 };

export function offlineLedger() {
  const utxos: UTxO[] = [];
  const spent = new Set<string>();
  const submitted: string[] = [];
  const rewards = new Map<string, bigint>();
  const registered = new Set<string>();
  const chain = { tip: 0 };
  const unspent = (u: UTxO) => !spent.has(`${u.input.txHash}#${u.input.outputIndex}`);
  const fetcher: Partial<IFetcher> & Pick<ChainProvider, "submitTx"> = {
    fetchProtocolParameters: async () => ({ ...DEFAULT_PROTOCOL_PARAMETERS }),
    fetchCostModels: async () => [
      DEFAULT_V1_COST_MODEL_LIST,
      DEFAULT_V2_COST_MODEL_LIST,
      DEFAULT_V3_COST_MODEL_LIST,
    ],
    fetchUTxOs: async (hash, index) =>
      utxos.filter(
        (u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index),
      ),
    fetchAddressUTxOs: async (address, asset) =>
      utxos.filter(
        (u) =>
          u.output.address === address &&
          unspent(u) &&
          (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
      ),
    submitTx: async (tx) => {
      submitted.push(tx);
      return resolveTxHash(tx);
    },
    fetchAccountInfo: async (address) => ({
      active: registered.has(address),
      balance: "0",
      rewards: String(rewards.get(address) ?? 0n),
      withdrawals: "0",
    }),
    get: async (url) => {
      if (url === "blocks/latest") return { time: chain.tip / 1000 };
      const account = /^accounts\/(.+)$/.exec(url)?.[1];
      if (account === undefined) throw new Error(`unexpected GET ${url}`);
      if (!registered.has(account)) throw JSON.stringify({ status: 404 });
      return { stake_address: account, active: false, registered: true, active_epoch: 0, pool_id: null };
    },
  };
  return {
    provider: fetcher as unknown as ChainProvider,
    utxos,
    spent,
    submitted,
    rewards,
    registered,
    chain,
  };
}

export type Ledger = ReturnType<typeof offlineLedger>;

export async function offlineAccount(
  payerAda: bigint[],
  config: PolicyConfig = fixtureConfig(),
  o: { quorum?: Quorum; payer?: MeshWallet } = {},
) {
  const ledger = offlineLedger();
  let payer = o.payer;
  if (payer === undefined) {
    payer = new MeshWallet({
      networkId: 0,
      fetcher: ledger.provider,
      key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
    });
    await payer.init();
  }
  const address = await payer.getChangeAddress();
  payerAda.forEach((ada, outputIndex) =>
    ledger.utxos.push({
      input: { txHash: "5e".repeat(32), outputIndex },
      output: { address, amount: [{ unit: "lovelace", quantity: String(ada * ONE_ADA) }] },
    }),
  );
  const ctx: TxContext = { provider: ledger.provider, network: "preprod", payer };
  const input: CreateAccountInput = {
    quorum: o.quorum ?? OFFLINE_QUORUM,
    hotKey: OFFLINE_HOT_KEY,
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

type SettingsName = "accountSettings" | "policySettings";
export type PendingSettings = { name: SettingsName; next: Data; nextApply: number };

// An account whose Settings and their reference scripts are on the offline ledger, as
// createAccountTxs leaves them.
export async function governedAccount(
  o: { pending?: PendingSettings; quorum?: Quorum; payer?: MeshWallet } = {},
) {
  const config = fixtureConfig();
  const { ledger, ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n], config, o);
  const d = await planAccount(ctx, input);
  const scripts = accountScripts(d);
  const launched = (name: SettingsName, current: Data, k: number) => {
    const refHash = `b${k}`.repeat(32);
    d.refs[name] = { txHash: refHash, outputIndex: 0 };
    ledger.utxos.push(
      toMeshUtxo({
        txHash: refHash,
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
    const policyId = d[name].scriptHash;
    const address = core.scriptHashToBech32(policyId, undefined, 0);
    const nft = policyId + SETTINGS_TOKEN_NAME;
    const launch = { current, next: current, nextApply: Number.MAX_SAFE_INTEGER };
    const lovelace = minCoin(
      output({
        address,
        value: { [nft]: 1n },
        datum: { type: "inline", data: settingsDatumToData(launch) },
      }),
      DEFAULT_PROTOCOL_PARAMETERS,
    );
    const pending = o.pending?.name === name ? o.pending : undefined;
    const datum: SettingsDatum = {
      current,
      next: pending?.next ?? null,
      nextApply: pending?.nextApply ?? null,
    };
    ledger.utxos.push({
      input: { txHash: `c${k}`.repeat(32), outputIndex: 0 },
      output: {
        address,
        amount: [
          { unit: "lovelace", quantity: String(lovelace) },
          { unit: nft, quantity: "1" },
        ],
        plutusData: serializeData(settingsDatumToData(datum)),
      },
    });
    return { address, lovelace };
  };
  return {
    ledger,
    ctx,
    d,
    config,
    account: launched("accountSettings", walletConfigToData(ACTIVE_CONFIG), 1),
    policy: launched("policySettings", policyConfigToData(config), 2),
  };
}
