import type { Credential } from "@contracts-library/meshjs";
import { core, type TxInput } from "@meshsdk/core";

import { checkedAssetName, checkedHash } from "./data.js";
import type { Quorum } from "./quorum.js";

export type Fields = Record<string, unknown>;

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const TX_HASH = /^[0-9a-f]{64}$/;

export const show = (value: unknown): string => JSON.stringify(value) ?? String(value);

export const field = (path: string, name: string): string =>
  path === "" ? name : `${path}.${name}`;
export const item = (path: string, index: number): string => `${path}[${index}]`;

export const hashOf = (path: string, value: unknown): string =>
  checkedHash(path, value as string);
export const nameOf = (path: string, value: unknown): string =>
  checkedAssetName(path, value as string);

export function parsedJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message quotes the text, which may be a seed phrase given by mistake.
    throw new Error(`${what} is not valid JSON`);
  }
}

export function listOf(path: string, value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} must be a list, got ${show(value)}`);
  return value;
}

export function integerOf(path: string, value: unknown, min: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${path} must be a whole number of at least ${min}, got ${show(value)}`);
  }
  return value;
}

export function bigintOf(path: string, value: unknown): bigint {
  if (typeof value !== "string" || !DECIMAL.test(value)) {
    throw new Error(`${path} must be a decimal string, got ${show(value)}`);
  }
  return BigInt(value);
}

export function addressOf(path: string, value: unknown, networkId: 0 | 1): string {
  let found: number;
  try {
    found = core.Address.fromBech32(value as string).getNetworkId();
  } catch {
    throw new Error(`${path} must be a bech32 address, got ${show(value)}`);
  }
  if (found !== networkId) {
    throw new Error(`${path} is on network ${found}, but the account is on network ${networkId}`);
  }
  return value as string;
}

export function strictJson(kind: string, theKind: string) {
  function objectOf(path: string, value: unknown): Fields {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      const what = path === "" ? theKind : path;
      throw new Error(`${what} must be a JSON object, got ${show(value)}`);
    }
    return value as Fields;
  }

  function fieldsOf(path: string, value: unknown, names: readonly string[]): Fields {
    const fields = objectOf(path, value);
    for (const name of names) {
      if (!Object.hasOwn(fields, name)) throw new Error(`${field(path, name)} is missing`);
    }
    for (const name of Object.keys(fields)) {
      if (!names.includes(name)) throw new Error(`${field(path, name)} is not a field of ${kind}`);
    }
    return fields;
  }

  function txInputOf(path: string, value: unknown): TxInput {
    const fields = fieldsOf(path, value, ["txHash", "outputIndex"]);
    const { txHash } = fields;
    if (typeof txHash !== "string" || !TX_HASH.test(txHash)) {
      throw new Error(
        `${field(path, "txHash")} must be 32 bytes of lowercase hex, got ${show(txHash)}`,
      );
    }
    return { txHash, outputIndex: integerOf(field(path, "outputIndex"), fields.outputIndex, 0) };
  }

  function credentialOf(path: string, value: unknown): Credential {
    const fields = fieldsOf(path, value, ["kind", "hash"]);
    const { kind } = fields;
    if (kind !== "key" && kind !== "script") {
      throw new Error(`${field(path, "kind")} must be "key" or "script", got ${show(kind)}`);
    }
    return { kind, hash: hashOf(field(path, "hash"), fields.hash) };
  }

  function quorumOf(path: string, value: unknown): Quorum {
    const fields = fieldsOf(path, value, ["members", "threshold"]);
    const membersPath = field(path, "members");
    const members = listOf(membersPath, fields.members).map((member, k) =>
      hashOf(item(membersPath, k), member),
    );
    if (members.length === 0) throw new Error(`${membersPath} must not be empty`);
    if (new Set(members).size !== members.length) {
      throw new Error(`${membersPath} must not repeat a key`);
    }
    const threshold = integerOf(field(path, "threshold"), fields.threshold, 1);
    if (threshold > members.length) {
      throw new Error(
        `${field(path, "threshold")} must be at most the ${members.length} members, got ${threshold}`,
      );
    }
    return { members, threshold };
  }

  return { objectOf, fieldsOf, txInputOf, credentialOf, quorumOf };
}
