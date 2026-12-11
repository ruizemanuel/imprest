import {
  addressToData,
  type Credential,
  credentialToData,
  type VestingDatum,
} from "@contracts-library/meshjs";
import { core, type Data, deserializeDatum, mConStr, mConStr0 } from "@meshsdk/core";

export type AssetClass = { policyId: string; assetName: string };
export type AssetAmount = { asset: AssetClass; amount: bigint };

export type PlutusJson =
  | { constructor: number | bigint; fields: PlutusJson[] }
  | { int: number | bigint }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

export type PayrollRules = {
  employees: Credential[];
  minDuration: number;
  maxDuration: number;
  startMargin: number;
  recoveryGrace: number;
};

export type PolicyConfig = {
  budgets: AssetAmount[];
  payees: string[];
  payroll: PayrollRules;
  maxTxFee: bigint;
  funders: string[];
};

export type PolicyState = {
  readonly period: number;
  readonly spent: readonly AssetAmount[];
  readonly owed: readonly AssetAmount[];
};

export type BudgetParams = {
  wallet: Credential;
  walletTokenName: string;
  accountSettingsPolicy: string;
  policySettingsPolicy: string;
  interval: number;
  vestingHash: string;
  quorum: Credential;
  feeBps: number;
  feeAddress: string;
  settleThresholds: AssetAmount[];
  settleMinLovelace: bigint;
};

export type DepositParams = {
  wallet: Credential;
  walletTokenName: string;
  policySettingsPolicy: string;
};

export const EMPTY_STATE: PolicyState = Object.freeze({
  period: 0,
  spent: Object.freeze([]),
  owed: Object.freeze([]),
});

const WHOLE_BYTES_HEX = /^(?:[0-9a-f]{2})*$/;
export const HASH_HEX = /^[0-9a-f]{56}$/;
const MAX_ASSET_NAME_BYTES = 32;

function hash(label: string, value: string): string {
  if (typeof value !== "string" || !HASH_HEX.test(value)) {
    throw new Error(`${label} must be 28 bytes of lowercase hex, got ${JSON.stringify(value)}`);
  }
  return value;
}

function assetName(label: string, value: string): string {
  if (
    typeof value !== "string" ||
    !WHOLE_BYTES_HEX.test(value) ||
    value.length > MAX_ASSET_NAME_BYTES * 2
  ) {
    throw new Error(
      `${label} must be lowercase hex of up to ${MAX_ASSET_NAME_BYTES} whole bytes, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function whole(label: string, value: number | bigint): number | bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a whole number, got ${value}`);
  }
  return value;
}

function assetClassOf(label: string, asset: AssetClass): AssetClass {
  const policyId = asset.policyId === "" ? "" : hash(`${label} policyId`, asset.policyId);
  const name = assetName(`${label} assetName`, asset.assetName);
  if (policyId === "" && name !== "") {
    throw new Error(`${label}: an asset with an empty policyId is ADA and has no name`);
  }
  return { policyId, assetName: name };
}

const assetKey = ({ policyId, assetName }: AssetClass) => `${policyId}/${assetName}`;

function compareAssets(left: AssetClass, right: AssetClass): number {
  if (left.policyId !== right.policyId) return left.policyId < right.policyId ? -1 : 1;
  if (left.assetName !== right.assetName) return left.assetName < right.assetName ? -1 : 1;
  return 0;
}

// Lowercase hex strings compare as the bytes they encode, a prefix first, which is the
// order of the validator's amount maps.
export function canonicalAmounts(xs: readonly AssetAmount[]): AssetAmount[] {
  const totals = new Map<string, AssetAmount>();
  for (const { asset, amount } of xs) {
    const checked = assetClassOf("amount", asset);
    const key = assetKey(checked);
    const total = (totals.get(key)?.amount ?? 0n) + amount;
    totals.set(key, { asset: checked, amount: total });
  }
  const result: AssetAmount[] = [];
  for (const entry of totals.values()) {
    if (entry.amount < 0n) {
      throw new Error(`Total of ${assetKey(entry.asset)} is negative (${entry.amount})`);
    }
    if (entry.amount > 0n) result.push(entry);
  }
  return result.sort((a, b) => compareAssets(a.asset, b.asset));
}

function amountMapToData(label: string, amounts: readonly AssetAmount[]): Data {
  const seen = new Set<string>();
  const entries = amounts.map(({ asset, amount }): [Data, Data] => {
    const checked = assetClassOf(label, asset);
    const key = assetKey(checked);
    if (seen.has(key)) throw new Error(`${label} lists the asset ${key} twice`);
    seen.add(key);
    return [mConStr0([checked.policyId, checked.assetName]), whole(`${label} amount`, amount)];
  });
  return new Map(entries);
}

// The library encodes a pointer stake part as no stake part, and a reward address as a
// key address, so both would pay somewhere other than the address given.
function addressOf(label: string, bech32: string): Data {
  const address = core.Address.fromBech32(bech32);
  if (address.getProps().pointer !== undefined) {
    throw new Error(`${label} ${bech32} has a pointer stake part, which is not supported`);
  }
  const type = address.getType();
  const isBaseOrEnterprise =
    type === core.AddressType.EnterpriseKey ||
    type === core.AddressType.EnterpriseScript ||
    (type >= core.AddressType.BasePaymentKeyStakeKey &&
      type <= core.AddressType.BasePaymentScriptStakeScript);
  if (!isBaseOrEnterprise) {
    throw new Error(`${label} ${bech32} must be a base or enterprise address`);
  }
  return addressToData(bech32);
}

function credentialOf(label: string, credential: Credential): Data {
  hash(`${label} hash`, credential.hash);
  return credentialToData(credential);
}

export function policyConfigToData(c: PolicyConfig): Data {
  return mConStr0([
    amountMapToData("budgets", c.budgets),
    c.payees.map((payee) => addressOf("payee", payee)),
    mConStr0([
      c.payroll.employees.map((employee) => credentialOf("employee", employee)),
      whole("minDuration", c.payroll.minDuration),
      whole("maxDuration", c.payroll.maxDuration),
      whole("startMargin", c.payroll.startMargin),
      whole("recoveryGrace", c.payroll.recoveryGrace),
    ]),
    whole("maxTxFee", c.maxTxFee),
    c.funders.map((funder) => hash("funder", funder)),
  ]);
}

export function policyStateToData(s: PolicyState): Data {
  return mConStr0([
    whole("period", s.period),
    amountMapToData("spent", s.spent),
    amountMapToData("owed", s.owed),
  ]);
}

export function budgetParamsToData(p: BudgetParams): Data {
  return mConStr0([
    credentialOf("wallet", p.wallet),
    assetName("walletTokenName", p.walletTokenName),
    hash("accountSettingsPolicy", p.accountSettingsPolicy),
    hash("policySettingsPolicy", p.policySettingsPolicy),
    whole("interval", p.interval),
    hash("vestingHash", p.vestingHash),
    credentialOf("quorum", p.quorum),
    whole("feeBps", p.feeBps),
    addressOf("feeAddress", p.feeAddress),
    amountMapToData("settleThresholds", p.settleThresholds),
    whole("settleMinLovelace", p.settleMinLovelace),
  ]);
}

export function depositParamsToData(p: DepositParams): Data {
  return mConStr0([
    credentialOf("wallet", p.wallet),
    assetName("walletTokenName", p.walletTokenName),
    hash("policySettingsPolicy", p.policySettingsPolicy),
  ]);
}

export function dataFromJson(j: PlutusJson): Data {
  if ("fields" in j) return mConStr(Number(j.constructor), j.fields.map(dataFromJson));
  if ("int" in j) return BigInt(j.int);
  if ("bytes" in j) return j.bytes;
  if ("list" in j) return j.list.map(dataFromJson);
  return new Map(j.map.map(({ k, v }): [Data, Data] => [dataFromJson(k), dataFromJson(v)]));
}

function describeJson(j: PlutusJson): string {
  if ("fields" in j) return `constructor ${j.constructor} with ${j.fields.length} fields`;
  return Object.keys(j).join("/");
}

function isConstr(
  j: PlutusJson,
  index: number,
  arity: number,
): j is { constructor: number | bigint; fields: PlutusJson[] } {
  return "fields" in j && Number(j.constructor) === index && j.fields.length === arity;
}

function constrOf(what: string, j: PlutusJson, index: number, arity: number): PlutusJson[] {
  if (!isConstr(j, index, arity)) {
    throw new Error(
      `Not a ${what}: expected constructor ${index} with ${arity} fields, got ${describeJson(j)}`,
    );
  }
  return j.fields;
}

function bytesOf(what: string, j: PlutusJson): string {
  if (!("bytes" in j)) throw new Error(`${what} must be bytes, got ${describeJson(j)}`);
  return j.bytes;
}

function intOf(what: string, j: PlutusJson): bigint {
  if (!("int" in j)) throw new Error(`${what} must be an integer, got ${describeJson(j)}`);
  return BigInt(j.int);
}

function numberOf(what: string, j: PlutusJson): number {
  const value = intOf(what, j);
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error(`${what} is too large for a number: ${value}`);
  }
  return Number(value);
}

function listOf(what: string, j: PlutusJson): PlutusJson[] {
  if (!("list" in j)) throw new Error(`${what} must be a list, got ${describeJson(j)}`);
  return j.list;
}

function mapOf(what: string, j: PlutusJson): { k: PlutusJson; v: PlutusJson }[] {
  if (!("map" in j)) throw new Error(`${what} must be a map, got ${describeJson(j)}`);
  return j.map;
}

function assetClassFromJson(j: PlutusJson): AssetClass {
  const [policy, name] = constrOf("AssetClass", j, 0, 2) as [PlutusJson, PlutusJson];
  return { policyId: bytesOf("policy", policy), assetName: bytesOf("asset name", name) };
}

function amountsFromJson(what: string, j: PlutusJson): AssetAmount[] {
  return mapOf(what, j).map(({ k, v }) => ({
    asset: assetClassFromJson(k),
    amount: intOf(`${what} amount`, v),
  }));
}

function credentialFromJson(j: PlutusJson): Credential {
  const kind = isConstr(j, 0, 1) ? "key" : isConstr(j, 1, 1) ? "script" : null;
  if (kind === null || !("fields" in j)) throw new Error(`Not a Credential: got ${describeJson(j)}`);
  return { kind, hash: bytesOf("credential hash", j.fields[0]!) };
}

function addressFromJson(j: PlutusJson, networkId: 0 | 1): string {
  const [paymentJson, stakeJson] = constrOf("Address", j, 0, 2) as [PlutusJson, PlutusJson];
  const payment = credentialFromJson(paymentJson);
  const inline = optionOf("stake credential", stakeJson);
  if (inline !== null && isConstr(inline, 1, 3)) {
    throw new Error("A pointer stake part is not supported");
  }
  const stake =
    inline === null ? null : credentialFromJson(constrOf("inline stake credential", inline, 0, 1)[0]!);
  const hashOf = (c: Credential) => core.Hash28ByteBase16(c.hash);
  const typeOf = (c: Credential) =>
    c.kind === "key" ? core.CredentialType.KeyHash : core.CredentialType.ScriptHash;
  const address =
    stake === null
      ? core.buildEnterpriseAddress(networkId, hashOf(payment), typeOf(payment))
      : core.buildBaseAddress(networkId, hashOf(payment), hashOf(stake), typeOf(payment), typeOf(stake));
  return address.toAddress().toBech32().toString();
}

export function policyConfigFromJson(j: PlutusJson, networkId: 0 | 1): PolicyConfig {
  const [budgets, payees, payroll, maxTxFee, funders] = constrOf("PolicyConfig", j, 0, 5) as [
    PlutusJson,
    PlutusJson,
    PlutusJson,
    PlutusJson,
    PlutusJson,
  ];
  const [employees, minDuration, maxDuration, startMargin, recoveryGrace] = constrOf(
    "PayrollRules",
    payroll,
    0,
    5,
  ) as [PlutusJson, PlutusJson, PlutusJson, PlutusJson, PlutusJson];
  return {
    budgets: amountsFromJson("budgets", budgets),
    payees: listOf("payees", payees).map((payee) => addressFromJson(payee, networkId)),
    payroll: {
      employees: listOf("employees", employees).map(credentialFromJson),
      minDuration: numberOf("minDuration", minDuration),
      maxDuration: numberOf("maxDuration", maxDuration),
      startMargin: numberOf("startMargin", startMargin),
      recoveryGrace: numberOf("recoveryGrace", recoveryGrace),
    },
    maxTxFee: intOf("maxTxFee", maxTxFee),
    funders: listOf("funders", funders).map((funder) => bytesOf("funder", funder)),
  };
}

export function walletConfigFromJson(j: PlutusJson): { members: string[]; threshold: number } {
  const [members, threshold] = constrOf("WalletConfig", j, 0, 2) as [PlutusJson, PlutusJson];
  return {
    members: listOf("members", members).map((member) => bytesOf("member", member)),
    threshold: numberOf("threshold", threshold),
  };
}

export function policyStateFromJson(j: PlutusJson): PolicyState {
  const [period, spent, owed] = constrOf("PolicyState", j, 0, 3) as [
    PlutusJson,
    PlutusJson,
    PlutusJson,
  ];
  return {
    period: numberOf("period", period),
    spent: amountsFromJson("spent", spent),
    owed: amountsFromJson("owed", owed),
  };
}

type DelegatedScript = { scriptHash: string; data: PlutusJson };

function delegatedScripts(what: string, j: PlutusJson): DelegatedScript[] {
  return mapOf(what, j).map(({ k, v }) => ({ scriptHash: bytesOf(`${what} key`, k), data: v }));
}

export function walletDatumFromCbor(cbor: string): {
  spenders: DelegatedScript[];
  depositors: DelegatedScript[];
} {
  const [spenders, depositors] = constrOf(
    "wallet datum",
    deserializeDatum<PlutusJson>(cbor),
    0,
    2,
  ) as [PlutusJson, PlutusJson];
  return {
    spenders: delegatedScripts("spenders", spenders),
    depositors: delegatedScripts("depositors", depositors),
  };
}

function optionOf(what: string, j: PlutusJson): PlutusJson | null {
  if (isConstr(j, 1, 0)) return null;
  return constrOf(`${what} option`, j, 0, 1)[0]!;
}

export function settingsDatumFromCbor(cbor: string): {
  current: PlutusJson;
  next: PlutusJson | null;
  nextApply: number | null;
} {
  const [current, next, nextApply] = constrOf(
    "settings datum",
    deserializeDatum<PlutusJson>(cbor),
    0,
    3,
  ) as [PlutusJson, PlutusJson, PlutusJson];
  const apply = optionOf("settings datum next_apply", nextApply);
  return {
    current,
    next: optionOf("settings datum next", next),
    nextApply: apply === null ? null : numberOf("next_apply", apply),
  };
}

export function vestingDatumFromCbor(cbor: string): VestingDatum {
  const [beneficiary, locker, vesting, startTime, endTime, recoveryTime] = constrOf(
    "vesting datum",
    deserializeDatum<PlutusJson>(cbor),
    0,
    6,
  ) as [PlutusJson, PlutusJson, PlutusJson, PlutusJson, PlutusJson, PlutusJson];
  return {
    beneficiary: credentialFromJson(beneficiary),
    locker: credentialFromJson(locker),
    vesting: listOf("vesting", vesting).map((entry) => {
      const [policyId, name, total] = constrOf("vested asset", entry, 0, 3) as [
        PlutusJson,
        PlutusJson,
        PlutusJson,
      ];
      return {
        policyId: bytesOf("policy id", policyId),
        assetName: bytesOf("asset name", name),
        total: intOf("vested total", total),
      };
    }),
    startTime: numberOf("start_time", startTime),
    endTime: numberOf("end_time", endTime),
    recoveryTime: numberOf("recovery_time", recoveryTime),
  };
}

export { assetName as checkedAssetName, hash as checkedHash };
