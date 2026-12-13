import type { Credential } from "@contracts-library/meshjs";

import type { CreateAccountInput } from "./account.js";
import type { AssetAmount, PayrollRules, PolicyConfig } from "./data.js";
import type { InstanceChanges } from "./governance.js";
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

const POLICY_HEX = 56;

type Decoders = ReturnType<typeof strictJson>;

const CREATE_INPUT = strictJson("a create input", "The create input");
const POLICY = strictJson("a policy", "The policy");

function unitOf(path: string, value: unknown) {
  if (value === "lovelace") return { policyId: "", assetName: "" };
  if (typeof value !== "string" || value.length < POLICY_HEX) {
    throw new Error(
      `${path} must be "lovelace" or a token's policy id and asset name in hex, got ${show(value)}`,
    );
  }
  return {
    policyId: hashOf(`${path} policy id`, value.slice(0, POLICY_HEX)),
    assetName: nameOf(`${path} asset name`, value.slice(POLICY_HEX)),
  };
}

function amountsOf(json: Decoders, path: string, value: unknown): AssetAmount[] {
  return listOf(path, value).map((entry, k) => {
    const entryPath = item(path, k);
    const fields = json.fieldsOf(entryPath, entry, ["unit", "amount"]);
    return {
      asset: unitOf(field(entryPath, "unit"), fields.unit),
      amount: bigintOf(field(entryPath, "amount"), fields.amount),
    };
  });
}

function payrollOf(json: Decoders, path: string, value: unknown): PayrollRules {
  const fields = json.fieldsOf(path, value, [
    "employees",
    "minDuration",
    "maxDuration",
    "startMargin",
    "recoveryGrace",
  ]);
  const employeesPath = field(path, "employees");
  return {
    employees: listOf(employeesPath, fields.employees).map((employee, k) =>
      json.credentialOf(item(employeesPath, k), employee),
    ),
    minDuration: integerOf(field(path, "minDuration"), fields.minDuration, 0),
    maxDuration: integerOf(field(path, "maxDuration"), fields.maxDuration, 0),
    startMargin: integerOf(field(path, "startMargin"), fields.startMargin, 0),
    recoveryGrace: integerOf(field(path, "recoveryGrace"), fields.recoveryGrace, 0),
  };
}

function policyOf(json: Decoders, path: string, value: unknown, networkId: 0 | 1): PolicyConfig {
  const fields = json.fieldsOf(path, value, [
    "budgets",
    "payees",
    "payroll",
    "maxTxFee",
    "funders",
  ]);
  const payeesPath = field(path, "payees");
  const fundersPath = field(path, "funders");
  return {
    budgets: amountsOf(json, field(path, "budgets"), fields.budgets),
    payees: listOf(payeesPath, fields.payees).map((payee, k) =>
      addressOf(item(payeesPath, k), payee, networkId),
    ),
    payroll: payrollOf(json, field(path, "payroll"), fields.payroll),
    maxTxFee: bigintOf(field(path, "maxTxFee"), fields.maxTxFee),
    funders: listOf(fundersPath, fields.funders).map((funder, k) =>
      hashOf(item(fundersPath, k), funder),
    ),
  };
}

export function createInputFromJson(text: string, networkId: 0 | 1): CreateAccountInput {
  const json = CREATE_INPUT;
  const fields = json.fieldsOf("", parsedJson(text, "The create input"), [
    "quorum",
    "hotKey",
    "config",
    "interval",
    "feeBps",
    "feeAddress",
    "settleThresholds",
    "settleMinLovelace",
    "initialFunds",
  ]);
  return {
    quorum: json.quorumOf("quorum", fields.quorum),
    hotKey: hashOf("hotKey", fields.hotKey),
    config: policyOf(json, "config", fields.config, networkId),
    interval: integerOf("interval", fields.interval, 1),
    feeBps: integerOf("feeBps", fields.feeBps, 0),
    feeAddress: addressOf("feeAddress", fields.feeAddress, networkId),
    settleThresholds: amountsOf(json, "settleThresholds", fields.settleThresholds),
    settleMinLovelace: bigintOf("settleMinLovelace", fields.settleMinLovelace),
    initialFunds: amountsOf(json, "initialFunds", fields.initialFunds),
  };
}

export function policyConfigFromText(text: string, networkId: 0 | 1): PolicyConfig {
  return policyOf(POLICY, "", parsedJson(text, "The policy"), networkId);
}

const amountsToJson = (amounts: readonly AssetAmount[]) =>
  amounts.map(({ asset, amount }) => ({
    unit: asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName,
    amount: amount.toString(),
  }));

const credentialToJson = ({ kind, hash }: Credential) => ({ kind, hash });

function policyToJson(c: PolicyConfig) {
  const { employees, minDuration, maxDuration, startMargin, recoveryGrace } = c.payroll;
  return {
    budgets: amountsToJson(c.budgets),
    payees: [...c.payees],
    payroll: {
      employees: employees.map(credentialToJson),
      minDuration,
      maxDuration,
      startMargin,
      recoveryGrace,
    },
    maxTxFee: c.maxTxFee.toString(),
    funders: [...c.funders],
  };
}

export function createInputToJson(i: CreateAccountInput): string {
  return JSON.stringify(
    {
      quorum: { members: [...i.quorum.members], threshold: i.quorum.threshold },
      hotKey: i.hotKey,
      config: policyToJson(i.config),
      interval: i.interval,
      feeBps: i.feeBps,
      feeAddress: i.feeAddress,
      settleThresholds: amountsToJson(i.settleThresholds),
      settleMinLovelace: i.settleMinLovelace.toString(),
      initialFunds: amountsToJson(i.initialFunds),
    },
    null,
    2,
  );
}

export function policyConfigToText(c: PolicyConfig): string {
  return JSON.stringify(policyToJson(c), null, 2);
}

const CHANGES = strictJson("an instance change", "The instance change");
const CHANGE_FIELDS = [
  "interval",
  "feeBps",
  "feeAddress",
  "settleThresholds",
  "settleMinLovelace",
] as const;

export function instanceChangesFromText(text: string, networkId: 0 | 1): InstanceChanges {
  const json = CHANGES;
  const value = parsedJson(text, "The instance change");
  const given = Object.keys(json.objectOf("", value));
  for (const name of given) {
    if (!(CHANGE_FIELDS as readonly string[]).includes(name)) {
      throw new Error(`${name} is not a field of an instance change: give ${CHANGE_FIELDS.join(", ")}`);
    }
  }
  if (given.length === 0) {
    throw new Error(`The instance change names no field: give any of ${CHANGE_FIELDS.join(", ")}`);
  }
  const fields = json.fieldsOf("", value, given);
  const changes: InstanceChanges = {};
  if ("interval" in fields) changes.interval = integerOf("interval", fields.interval, 1);
  if ("feeBps" in fields) changes.feeBps = integerOf("feeBps", fields.feeBps, 0);
  if ("feeAddress" in fields) {
    changes.feeAddress = addressOf("feeAddress", fields.feeAddress, networkId);
  }
  if ("settleThresholds" in fields) {
    changes.settleThresholds = amountsOf(json, "settleThresholds", fields.settleThresholds);
  }
  if ("settleMinLovelace" in fields) {
    changes.settleMinLovelace = bigintOf("settleMinLovelace", fields.settleMinLovelace);
  }
  return changes;
}
