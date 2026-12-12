import type { Credential } from "@contracts-library/meshjs";
import type { TxInput } from "@meshsdk/core";

import type { AccountDeployment, RefName } from "./account.js";
import type { AssetAmount, AssetClass, BudgetParams, DepositParams } from "./data.js";
import {
  addressOf,
  bigintOf,
  field,
  hashOf,
  integerOf,
  item,
  listOf,
  nameOf,
  parsedJson,
  show,
  strictJson,
} from "./json.js";

export const ACCOUNT_FILE_VERSION = 1;

const REF_NAMES: Record<RefName, true> = {
  wallet: true,
  budgetPolicy: true,
  fundedDeposit: true,
  policySettings: true,
  accountSettings: true,
  vesting: true,
};

const { objectOf, fieldsOf, txInputOf, credentialOf, quorumOf } = strictJson(
  "an account",
  "The account",
);

function settingsOf(path: string, value: unknown): { seed: TxInput; scriptHash: string } {
  const fields = fieldsOf(path, value, ["seed", "scriptHash"]);
  return {
    seed: txInputOf(field(path, "seed"), fields.seed),
    scriptHash: hashOf(field(path, "scriptHash"), fields.scriptHash),
  };
}

function assetClassOf(path: string, value: unknown): AssetClass {
  const fields = fieldsOf(path, value, ["policyId", "assetName"]);
  const policyPath = field(path, "policyId");
  const policyId = fields.policyId === "" ? "" : hashOf(policyPath, fields.policyId);
  const assetName = nameOf(field(path, "assetName"), fields.assetName);
  if (policyId === "" && assetName !== "") {
    throw new Error(`${path} has an empty policyId, so it is ADA and has no assetName`);
  }
  return { policyId, assetName };
}

function amountsOf(path: string, value: unknown): AssetAmount[] {
  return listOf(path, value).map((entry, k) => {
    const entryPath = item(path, k);
    const fields = fieldsOf(entryPath, entry, ["asset", "amount"]);
    return {
      asset: assetClassOf(field(entryPath, "asset"), fields.asset),
      amount: bigintOf(field(entryPath, "amount"), fields.amount),
    };
  });
}

function budgetParamsOf(path: string, value: unknown, networkId: 0 | 1): BudgetParams {
  const fields = fieldsOf(path, value, [
    "wallet",
    "walletTokenName",
    "accountSettingsPolicy",
    "policySettingsPolicy",
    "interval",
    "vestingHash",
    "quorum",
    "feeBps",
    "feeAddress",
    "settleThresholds",
    "settleMinLovelace",
  ]);
  return {
    wallet: credentialOf(field(path, "wallet"), fields.wallet),
    walletTokenName: nameOf(field(path, "walletTokenName"), fields.walletTokenName),
    accountSettingsPolicy: hashOf(
      field(path, "accountSettingsPolicy"),
      fields.accountSettingsPolicy,
    ),
    policySettingsPolicy: hashOf(field(path, "policySettingsPolicy"), fields.policySettingsPolicy),
    interval: integerOf(field(path, "interval"), fields.interval, 1),
    vestingHash: hashOf(field(path, "vestingHash"), fields.vestingHash),
    quorum: credentialOf(field(path, "quorum"), fields.quorum),
    feeBps: integerOf(field(path, "feeBps"), fields.feeBps, 0),
    feeAddress: addressOf(field(path, "feeAddress"), fields.feeAddress, networkId),
    settleThresholds: amountsOf(field(path, "settleThresholds"), fields.settleThresholds),
    settleMinLovelace: bigintOf(field(path, "settleMinLovelace"), fields.settleMinLovelace),
  };
}

function depositParamsOf(path: string, value: unknown): DepositParams {
  const fields = fieldsOf(path, value, ["wallet", "walletTokenName", "policySettingsPolicy"]);
  return {
    wallet: credentialOf(field(path, "wallet"), fields.wallet),
    walletTokenName: nameOf(field(path, "walletTokenName"), fields.walletTokenName),
    policySettingsPolicy: hashOf(field(path, "policySettingsPolicy"), fields.policySettingsPolicy),
  };
}

function refsOf(path: string, value: unknown): Partial<Record<RefName, TxInput>> {
  const refs: Partial<Record<RefName, TxInput>> = {};
  for (const [name, ref] of Object.entries(objectOf(path, value))) {
    if (!Object.hasOwn(REF_NAMES, name)) {
      throw new Error(
        `${field(path, name)} is not a reference script of an account (one of ` +
          `${Object.keys(REF_NAMES).join(", ")})`,
      );
    }
    refs[name as RefName] = txInputOf(field(path, name), ref);
  }
  return refs;
}

function assertAgreeing(d: AccountDeployment): void {
  const { wallet, accountSettings, policySettings, budgetParams: b, depositParams: p } = d;
  for (const [path, credential] of [
    ["budgetParams.wallet", b.wallet],
    ["depositParams.wallet", p.wallet],
  ] as const) {
    if (credential.kind !== "script") {
      throw new Error(
        `${path}.kind must be "script", the kind of the wallet, got ${show(credential.kind)}`,
      );
    }
  }
  const pairs: [string, string, string, string][] = [
    ["budgetParams.wallet.hash", b.wallet.hash, "wallet.scriptHash", wallet.scriptHash],
    ["depositParams.wallet.hash", p.wallet.hash, "wallet.scriptHash", wallet.scriptHash],
    ["budgetParams.walletTokenName", b.walletTokenName, "wallet.tokenName", wallet.tokenName],
    ["depositParams.walletTokenName", p.walletTokenName, "wallet.tokenName", wallet.tokenName],
    [
      "budgetParams.accountSettingsPolicy",
      b.accountSettingsPolicy,
      "accountSettings.scriptHash",
      accountSettings.scriptHash,
    ],
    [
      "budgetParams.policySettingsPolicy",
      b.policySettingsPolicy,
      "policySettings.scriptHash",
      policySettings.scriptHash,
    ],
    [
      "depositParams.policySettingsPolicy",
      p.policySettingsPolicy,
      "policySettings.scriptHash",
      policySettings.scriptHash,
    ],
  ];
  for (const [path, found, otherPath, expected] of pairs) {
    if (found !== expected) throw new Error(`${path} (${found}) is not ${otherPath} (${expected})`);
  }
}

function assertVersion(version: unknown): void {
  if (version === ACCOUNT_FILE_VERSION) return;
  const found = version === undefined ? "has no version" : `is version ${show(version)}`;
  throw new Error(`The account file ${found}; this build reads version ${ACCOUNT_FILE_VERSION}`);
}

function accountOf(value: unknown): AccountDeployment {
  assertVersion(objectOf("", value).version);
  const fields = fieldsOf("", value, [
    "version",
    "networkId",
    "quorum",
    "hotKey",
    "wallet",
    "accountSettings",
    "policySettings",
    "budgetParams",
    "depositParams",
    "refAddress",
    "refs",
    "retiredRefs",
  ]);
  const { networkId } = fields;
  if (networkId !== 0 && networkId !== 1) {
    throw new Error(`networkId must be 0 (testnet) or 1 (mainnet), got ${show(networkId)}`);
  }
  const wallet = fieldsOf("wallet", fields.wallet, ["seed", "tokenName", "scriptHash", "address"]);
  const account: AccountDeployment = {
    networkId,
    quorum: quorumOf("quorum", fields.quorum),
    hotKey: hashOf("hotKey", fields.hotKey),
    wallet: {
      seed: txInputOf("wallet.seed", wallet.seed),
      tokenName: nameOf("wallet.tokenName", wallet.tokenName),
      scriptHash: hashOf("wallet.scriptHash", wallet.scriptHash),
      address: addressOf("wallet.address", wallet.address, networkId),
    },
    accountSettings: settingsOf("accountSettings", fields.accountSettings),
    policySettings: settingsOf("policySettings", fields.policySettings),
    budgetParams: budgetParamsOf("budgetParams", fields.budgetParams, networkId),
    depositParams: depositParamsOf("depositParams", fields.depositParams),
    refAddress: addressOf("refAddress", fields.refAddress, networkId),
    refs: refsOf("refs", fields.refs),
    retiredRefs: listOf("retiredRefs", fields.retiredRefs).map((ref, k) =>
      txInputOf(item("retiredRefs", k), ref),
    ),
  };
  assertAgreeing(account);
  return account;
}

export function accountFromJson(json: string): AccountDeployment {
  return accountOf(parsedJson(json, "The account"));
}

const txInputToJson = ({ txHash, outputIndex }: TxInput) => ({ txHash, outputIndex });

const credentialToJson = ({ kind, hash }: Credential) => ({ kind, hash });

const amountsToJson = (amounts: readonly AssetAmount[]) =>
  amounts.map(({ asset, amount }) => ({
    asset: { policyId: asset.policyId, assetName: asset.assetName },
    amount: amount.toString(),
  }));

export function accountToJson(d: AccountDeployment): string {
  const { wallet, budgetParams: b, depositParams: p } = d;
  const refs = Object.keys(REF_NAMES).flatMap((name) => {
    const ref = d.refs[name as RefName];
    return ref === undefined ? [] : [[name, txInputToJson(ref)] as const];
  });
  return JSON.stringify(
    {
      version: ACCOUNT_FILE_VERSION,
      networkId: d.networkId,
      quorum: { members: d.quorum.members, threshold: d.quorum.threshold },
      hotKey: d.hotKey,
      wallet: {
        seed: txInputToJson(wallet.seed),
        tokenName: wallet.tokenName,
        scriptHash: wallet.scriptHash,
        address: wallet.address,
      },
      accountSettings: {
        seed: txInputToJson(d.accountSettings.seed),
        scriptHash: d.accountSettings.scriptHash,
      },
      policySettings: {
        seed: txInputToJson(d.policySettings.seed),
        scriptHash: d.policySettings.scriptHash,
      },
      budgetParams: {
        wallet: credentialToJson(b.wallet),
        walletTokenName: b.walletTokenName,
        accountSettingsPolicy: b.accountSettingsPolicy,
        policySettingsPolicy: b.policySettingsPolicy,
        interval: b.interval,
        vestingHash: b.vestingHash,
        quorum: credentialToJson(b.quorum),
        feeBps: b.feeBps,
        feeAddress: b.feeAddress,
        settleThresholds: amountsToJson(b.settleThresholds),
        settleMinLovelace: b.settleMinLovelace.toString(),
      },
      depositParams: {
        wallet: credentialToJson(p.wallet),
        walletTokenName: p.walletTokenName,
        policySettingsPolicy: p.policySettingsPolicy,
      },
      refAddress: d.refAddress,
      refs: Object.fromEntries(refs),
      retiredRefs: d.retiredRefs.map(txInputToJson),
    },
    null,
    2,
  );
}
