import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { AccountDeployment } from "./account.js";
import { ACCOUNT_FILE_VERSION, accountFromJson, accountToJson } from "./deployment.js";
import { loadDeployment, saveDeployment } from "./node.js";
import {
  ADDRESSES,
  fixtureDepositParams,
  fixtureParams,
  MAINNET_ADDRESSES,
  USDM,
} from "./testing/fixture.js";

const outRef = (byte: string, outputIndex = 0) => ({ txHash: byte.repeat(32), outputIndex });

const STRANGER = "b1".repeat(28);
const PHRASE = "abandon ability able about above absent absorb abstract absurd abuse access";

function deployment(): AccountDeployment {
  return {
    networkId: 0,
    quorum: { members: ["a1", "a2", "a3"].map((byte) => byte.repeat(28)), threshold: 2 },
    hotKey: "f1".repeat(28),
    wallet: {
      seed: outRef("11", 2),
      tokenName: "77616c6c6574",
      scriptHash: "a2".repeat(28),
      address: ADDRESSES.scriptWithStake,
    },
    accountSettings: { seed: outRef("12"), scriptHash: "a5".repeat(28) },
    policySettings: { seed: outRef("13", 7), scriptHash: "a6".repeat(28) },
    budgetParams: {
      ...fixtureParams(),
      settleThresholds: [
        ...fixtureParams().settleThresholds,
        { asset: USDM, amount: 2n ** 64n - 1n },
      ],
    },
    depositParams: fixtureDepositParams(),
    refAddress: ADDRESSES.script,
    refs: {
      wallet: outRef("21"),
      budgetPolicy: outRef("22", 1),
      fundedDeposit: outRef("23"),
      policySettings: outRef("24"),
      accountSettings: outRef("25"),
      vesting: outRef("26", 3),
    },
    retiredRefs: [outRef("31"), outRef("32", 4)],
  };
}

type Json = Record<string, any>;

const edited = (change: (json: Json) => void): string => {
  const json = JSON.parse(accountToJson(deployment())) as Json;
  change(json);
  return JSON.stringify(json);
};

describe("the account file codec", () => {
  it("round-trips a deployment with bigints, references and retired references", () => {
    const d = deployment();
    const decoded = accountFromJson(accountToJson(d));
    expect(decoded).toEqual(d);
    expect(decoded.budgetParams.settleThresholds[2]!.amount).toBe(2n ** 64n - 1n);
    expect(decoded.retiredRefs).toEqual([outRef("31"), outRef("32", 4)]);
  });

  it("writes every bigint as a decimal string and nothing else as one", () => {
    const json = JSON.parse(accountToJson(deployment())) as Json;
    expect(json.budgetParams.settleMinLovelace).toBe("1500000");
    expect(json.budgetParams.settleThresholds).toEqual([
      { asset: { policyId: "", assetName: "" }, amount: "1000000" },
      { asset: { policyId: USDM.policyId, assetName: USDM.assetName }, amount: "1000000" },
      {
        asset: { policyId: USDM.policyId, assetName: USDM.assetName },
        amount: "18446744073709551615",
      },
    ]);
    expect(json.budgetParams.interval).toBe(86_400_000);
    expect(json.networkId).toBe(0);
    expect(json.wallet.seed).toEqual({ txHash: "11".repeat(32), outputIndex: 2 });
    expect(Object.keys(json)).toEqual([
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
  });

  it("writes version 1 first and refuses a file without it or with another", () => {
    expect(ACCOUNT_FILE_VERSION).toBe(1);
    expect(accountToJson(deployment()).startsWith('{\n  "version": 1,\n')).toBe(true);
    expect(() => accountFromJson(edited((j) => delete j.version))).toThrow(
      /has no version.*reads version 1/,
    );
    for (const version of [0, 2, "1", null]) {
      expect(() => accountFromJson(edited((j) => (j.version = version)))).toThrow(
        new RegExp(`is version ${JSON.stringify(version)}.*reads version 1`),
      );
    }
  });

  it("keeps an account that has published nothing yet", () => {
    const d = { ...deployment(), refs: {}, retiredRefs: [] };
    expect(accountFromJson(accountToJson(d))).toEqual(d);
  });

  const malformed: [string, (json: Json) => unknown, RegExp][] = [
    ["a missing field", (j) => delete j.retiredRefs, /retiredRefs is missing/],
    ["an unknown field", (j) => (j.note = "x"), /note is not a field of an account/],
    ["a network that is neither 0 nor 1", (j) => (j.networkId = 2), /networkId must be 0/],
    ["a short hot key", (j) => (j.hotKey = "f1".repeat(27)), /hotKey must be 28 bytes/],
    ["an uppercase hash", (j) => (j.hotKey = "F1".repeat(28)), /hotKey must be 28 bytes/],
    [
      "a repeated quorum key",
      (j) => (j.quorum.members[1] = j.quorum.members[0]),
      /quorum\.members must not repeat/,
    ],
    ["a quorum threshold above its members", (j) => (j.quorum.threshold = 4), /quorum\.threshold/],
    ["a quorum threshold of zero", (j) => (j.quorum.threshold = 0), /quorum\.threshold/],
    ["a short wallet script hash", (j) => (j.wallet.scriptHash = "ab"), /wallet\.scriptHash/],
    ["an odd-length token name", (j) => (j.wallet.tokenName = "777"), /wallet\.tokenName/],
    [
      "a short seed transaction hash",
      (j) => (j.wallet.seed.txHash = "11".repeat(31)),
      /wallet\.seed\.txHash must be 32 bytes/,
    ],
    [
      "a negative seed output index",
      (j) => (j.accountSettings.seed.outputIndex = -1),
      /accountSettings\.seed\.outputIndex/,
    ],
    [
      "a fractional output index",
      (j) => (j.policySettings.seed.outputIndex = 1.5),
      /policySettings\.seed\.outputIndex/,
    ],
    [
      "a bigint written as a number",
      (j) => (j.budgetParams.settleMinLovelace = 1_500_000),
      /budgetParams\.settleMinLovelace must be a decimal string/,
    ],
    [
      "a negative bigint",
      (j) => (j.budgetParams.settleThresholds[0].amount = "-1"),
      /settleThresholds\[0\]\.amount must be a decimal string/,
    ],
    [
      "a bigint with a fraction",
      (j) => (j.budgetParams.settleThresholds[1].amount = "1.5"),
      /settleThresholds\[1\]\.amount/,
    ],
    [
      "a bigint with a leading zero",
      (j) => (j.budgetParams.settleMinLovelace = "01"),
      /settleMinLovelace/,
    ],
    [
      "a named ADA",
      (j) => (j.budgetParams.settleThresholds[0].asset.assetName = "aa"),
      /settleThresholds\[0\]\.asset has an empty policyId/,
    ],
    [
      "a token policy that is not a hash",
      (j) => (j.budgetParams.settleThresholds[1].asset.policyId = "c0"),
      /settleThresholds\[1\]\.asset\.policyId must be 28 bytes/,
    ],
    ["a zero interval", (j) => (j.budgetParams.interval = 0), /budgetParams\.interval/],
    ["a negative fee", (j) => (j.budgetParams.feeBps = -1), /budgetParams\.feeBps/],
    [
      "a credential of another kind",
      (j) => (j.budgetParams.quorum.kind = "native"),
      /budgetParams\.quorum\.kind must be "key" or "script"/,
    ],
    [
      "a credential hash that is not a hash",
      (j) => (j.depositParams.wallet.hash = "zz"),
      /depositParams\.wallet\.hash/,
    ],
    [
      "a fee address that is not bech32",
      (j) => (j.budgetParams.feeAddress = "not-an-address"),
      /budgetParams\.feeAddress must be a bech32 address/,
    ],
    [
      "a mainnet address in a testnet account",
      (j) => (j.refAddress = MAINNET_ADDRESSES.script),
      /refAddress is on network 1, but the account is on network 0/,
    ],
    [
      "a reference with an unknown name",
      (j) => (j.refs.registry = outRef("41")),
      /refs\.registry is not a reference script/,
    ],
    [
      "a reference without its index",
      (j) => delete j.refs.wallet.outputIndex,
      /refs\.wallet\.outputIndex is missing/,
    ],
    [
      "a retired reference that is not a reference",
      (j) => (j.retiredRefs[1] = "abc"),
      /retiredRefs\[1\] must be a JSON object/,
    ],
    [
      "retired references that are not a list",
      (j) => (j.retiredRefs = {}),
      /retiredRefs must be a list/,
    ],
    [
      "a budget_policy wallet that is a key",
      (j) => (j.budgetParams.wallet.kind = "key"),
      /budgetParams\.wallet\.kind must be "script", the kind of the wallet, got "key"/,
    ],
    [
      "a funded_deposit wallet that is a key",
      (j) => (j.depositParams.wallet.kind = "key"),
      /depositParams\.wallet\.kind must be "script", the kind of the wallet, got "key"/,
    ],
    [
      "a budget_policy wallet that is not the wallet",
      (j) => (j.budgetParams.wallet.hash = STRANGER),
      new RegExp(`budgetParams\\.wallet\\.hash \\(${STRANGER}\\) is not wallet\\.scriptHash`),
    ],
    [
      "a funded_deposit wallet that is not the wallet",
      (j) => (j.depositParams.wallet.hash = STRANGER),
      new RegExp(`depositParams\\.wallet\\.hash \\(${STRANGER}\\) is not wallet\\.scriptHash`),
    ],
    [
      "a budget_policy wallet token name that is not the wallet's",
      (j) => (j.budgetParams.walletTokenName = "aa"),
      /budgetParams\.walletTokenName \(aa\) is not wallet\.tokenName \(77616c6c6574\)/,
    ],
    [
      "a funded_deposit wallet token name that is not the wallet's",
      (j) => (j.depositParams.walletTokenName = "aa"),
      /depositParams\.walletTokenName \(aa\) is not wallet\.tokenName \(77616c6c6574\)/,
    ],
    [
      "an account Settings policy that is not the account Settings",
      (j) => (j.budgetParams.accountSettingsPolicy = "b2".repeat(28)),
      new RegExp(
        `budgetParams\\.accountSettingsPolicy \\(${"b2".repeat(28)}\\) is not ` +
          `accountSettings\\.scriptHash \\(${"a5".repeat(28)}\\)`,
      ),
    ],
    [
      "a budget_policy policy Settings that is not the policy Settings",
      (j) => (j.budgetParams.policySettingsPolicy = "b3".repeat(28)),
      new RegExp(
        `budgetParams\\.policySettingsPolicy \\(${"b3".repeat(28)}\\) is not ` +
          `policySettings\\.scriptHash \\(${"a6".repeat(28)}\\)`,
      ),
    ],
    [
      "a funded_deposit policy Settings that is not the policy Settings",
      (j) => (j.depositParams.policySettingsPolicy = "b3".repeat(28)),
      new RegExp(
        `depositParams\\.policySettingsPolicy \\(${"b3".repeat(28)}\\) is not ` +
          `policySettings\\.scriptHash \\(${"a6".repeat(28)}\\)`,
      ),
    ],
  ];

  it.each(malformed)("rejects %s and names the field", (_, change, message) => {
    expect(() => accountFromJson(edited(change))).toThrow(message);
  });

  it("rejects text that is not JSON and JSON that is not an object", () => {
    expect(() => accountFromJson("{")).toThrow(/not valid JSON/);
    expect(() => accountFromJson("[]")).toThrow(/The account must be a JSON object/);
  });

  it("never repeats a seed phrase given in place of the account", () => {
    expect(() => accountFromJson(PHRASE)).toThrow(/^The account is not valid JSON$/);
  });
});

describe("the account file on disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "imprest-account-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("saves and loads an account, and finds no file where there is none", () => {
    const path = join(dir, "account.json");
    expect(loadDeployment(path)).toBeNull();
    saveDeployment(deployment(), path);
    expect(readFileSync(path, "utf-8").endsWith("}\n")).toBe(true);
    expect(loadDeployment(path)).toEqual(deployment());
  });

  it("names the file when its content is not an account", () => {
    const path = join(dir, "broken.json");
    writeFileSync(path, edited((j) => (j.hotKey = "nope")));
    expect(() => loadDeployment(path)).toThrow(`${path}: hotKey must be 28 bytes`);

    const seed = join(dir, "seed");
    writeFileSync(seed, `${PHRASE}\n`);
    const refusal = (() => {
      try {
        loadDeployment(seed);
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(refusal).toBe(`${seed}: The account is not valid JSON`);
  });

  it("writes an account where no file is, and leaves a file that is there as it was", () => {
    const path = join(dir, "kept.json");
    saveDeployment(deployment(), path, { exclusive: true });
    expect(loadDeployment(path)).toEqual(deployment());
    const other = { ...deployment(), hotKey: STRANGER };
    expect(() => saveDeployment(other, path, { exclusive: true })).toThrow(
      `${path} already exists, and it is not overwritten`,
    );
    expect(loadDeployment(path)).toEqual(deployment());
  });
});
