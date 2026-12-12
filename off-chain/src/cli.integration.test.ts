import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MeshWallet, type YaciProvider } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type CreateAccountInput, totalValue } from "./account.js";
import { createInputToJson } from "./inputs.js";
import {
  canRunDevnet,
  devnetPayTime,
  devnetProvider,
  freshWallet,
  fund,
} from "./testing/devnet.js";
import { ADA } from "./testing/fixture.js";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;
const TSX = join(process.cwd(), "node_modules", ".bin", "tsx");

type Run = { code: number | null; stdout: string; stderr: string };

function cli(
  args: string[],
  o: { env?: Record<string, string>; onLine?: (line: string) => void } = {},
): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, ["src/cli.ts", ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...o.env },
    });
    let stdout = "";
    let stderr = "";
    let partial = "";
    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
      stdout += chunk;
      const lines = (partial + chunk).split("\n");
      partial = lines.pop()!;
      for (const line of lines) o.onLine?.(line);
    });
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const succeeded = (run: Run) => expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);

const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[a-z]+/g) ?? []);

(canRunDevnet ? describe : describe.skip)("the CLI on a Yaci devnet", () => {
  let provider: YaciProvider;
  let dir: string;
  const file = (name: string) => join(dir, name);
  let accountPath: string;
  let payee: string;
  let employee: { address: string; keyHash: string };

  const lovelaceAt = async (address: string) =>
    totalValue(await provider.fetchAddressUTxOs(address)).lovelace ?? 0n;

  async function seedFile(name: string, words: string[]): Promise<string> {
    writeFileSync(file(name), `${words.join(" ")}\n`, { mode: 0o600 });
    return file(name);
  }

  beforeAll(async () => {
    provider = devnetProvider();
    dir = mkdtempSync(join(tmpdir(), "imprest-cli-"));
    accountPath = file("account.json");

    const payer = await freshWallet(provider, ["10", "10", "10", "10", "2000"]);
    const members = [];
    for (let i = 0; i < 3; i++) members.push(await freshWallet(provider, []));
    const funder = await freshWallet(provider, ["500"]);
    const employed = await freshWallet(provider, ["10"]);
    employee = employed;
    payee = (await freshWallet(provider, [])).address;
    const feeAddress = (await freshWallet(provider, [])).address;
    await seedFile("payer.seed", payer.words);
    await seedFile("q1.seed", members[0]!.words);
    await seedFile("q2.seed", members[1]!.words);
    await seedFile("funder.seed", funder.words);
    await seedFile("employee.seed", employed.words);

    const keygen = await cli(["keygen", "--out", file("hot.skey")]);
    succeeded(keygen);
    const hotKey = /Key hash: ([0-9a-f]{56})/.exec(keygen.stdout)![1]!;
    const hotAddress = /Address: (addr_test1\w+)/.exec(keygen.stdout)![1]!;
    await fund(provider, hotAddress, ["10"]);

    const input: CreateAccountInput = {
      quorum: { members: members.map((m) => m.keyHash), threshold: 2 },
      hotKey,
      config: {
        budgets: [{ asset: ADA, amount: 1_000n * ONE_ADA }],
        payees: [payee],
        payroll: {
          employees: [{ kind: "key", hash: employed.keyHash }],
          minDuration: 60_000,
          maxDuration: DAY,
          startMargin: 600_000,
          recoveryGrace: DAY,
        },
        maxTxFee: 2n * ONE_ADA,
        funders: [funder.keyHash],
      },
      interval: DAY,
      feeBps: 20,
      feeAddress,
      settleThresholds: [{ asset: ADA, amount: 100n * ONE_ADA }],
      settleMinLovelace: 1_500_000n,
      initialFunds: [{ asset: ADA, amount: 100n * ONE_ADA }],
    };
    writeFileSync(file("create.json"), createInputToJson(input));
  }, 300_000);

  afterAll(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  it("creates an account from an input file and writes the file only after every transaction landed", async () => {
    const landed: { k: number; n: number; written: boolean }[] = [];
    const run = await cli(
      [
        "create",
        "--input",
        file("create.json"),
        "--out",
        accountPath,
        "--payer",
        file("payer.seed"),
        "--sign",
        file("q1.seed"),
        "--sign",
        file("q2.seed"),
      ],
      {
        onLine: (line) => {
          const match = /^Transaction (\d+) of (\d+) landed/.exec(line);
          if (match === null) return;
          const written = existsSync(accountPath);
          landed.push({ k: Number(match[1]), n: Number(match[2]), written });
        },
      },
    );
    succeeded(run);

    const n = landed[0]!.n;
    expect(n).toBeGreaterThanOrEqual(4);
    expect(landed.map(({ k }) => k)).toEqual(Array.from({ length: n }, (_, k) => k + 1));
    expect(landed.slice(0, -1).every(({ written }) => !written)).toBe(true);
    expect(existsSync(accountPath)).toBe(true);
    expect(existsSync(file("account.incomplete.json"))).toBe(false);

    const status = await cli(["status", accountPath]);
    succeeded(status);
    expect(status.stdout).toMatch(/^Balance: 100 ADA$/m);
  }, 600_000);

  it("refuses a create whose wallets hold fewer quorum members than its threshold before sending anything", async () => {
    const payer = await freshWallet(provider, ["10", "10", "10", "10", "500"]);
    const out = file("short.json");
    const run = await cli([
      "create",
      "--input",
      file("create.json"),
      "--out",
      out,
      "--payer",
      await seedFile("short-payer.seed", payer.words),
      "--sign",
      file("q1.seed"),
    ]);
    expect(run.code).toBe(1);
    expect(run.stdout).not.toMatch(/landed/);
    expect(run.stderr).toContain(
      "The quorum signs with 2 of its 3 members, and the wallets given hold 1: give the " +
        "wallets of 1 more of",
    );
    expect(existsSync(out)).toBe(false);
    expect(existsSync(file("short.incomplete.json"))).toBe(false);
    expect(await lovelaceAt(payer.address)).toBe(540n * ONE_ADA);
  }, 600_000);

  it("deposits, pays a payee and pays payroll that the employee claims", async () => {
    succeeded(
      await cli(["deposit", "--account", accountPath, "--funder", file("funder.seed"), "ada=50"]),
    );
    expect((await cli(["status", accountPath])).stdout).toMatch(/^Balance: 150 ADA$/m);

    const paidBefore = await lovelaceAt(payee);
    const pay = await cli([
      "pay",
      "--account",
      accountPath,
      "--hot",
      file("hot.skey"),
      "--to",
      `${payee} ada=5`,
      "--valid-from",
      String(await devnetPayTime(provider, DAY)),
    ]);
    succeeded(pay);
    expect((await lovelaceAt(payee)) - paidBefore).toBe(5n * ONE_ADA);

    const payroll = await cli([
      "payroll",
      "--account",
      accountPath,
      "--hot",
      file("hot.skey"),
      "--employee",
      employee.keyHash,
      "--duration",
      "2m",
      "--grace",
      "1h",
      "ada=10",
      "--valid-from",
      String(await devnetPayTime(provider, DAY)),
    ]);
    succeeded(payroll);
    const vesting = /--vesting ([0-9a-f]{64}#\d+)/.exec(payroll.stdout)![1]!;

    const before = await lovelaceAt(employee.address);
    const claim = await cli([
      "claim",
      "--vesting",
      vesting,
      "--employee",
      file("employee.seed"),
      "--account",
      accountPath,
    ]);
    succeeded(claim);
    const gained = (await lovelaceAt(employee.address)) - before;
    expect(gained).toBeGreaterThan(9n * ONE_ADA);
    expect(gained).toBeLessThan(10n * ONE_ADA);
  }, 600_000);

  it("refuses a deposit from a key that is not a funder before building anything", async () => {
    const unbudgeted = `${"c1".repeat(28)}4e4f`;
    const run = await cli([
      "deposit",
      "--account",
      accountPath,
      "--funder",
      file("employee.seed"),
      "ada=1",
      `${unbudgeted}=5`,
    ]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(
      `The key ${employee.keyHash} is not one of the policy's funders, and funded_deposit only ` +
        "accepts a deposit a funder signs.",
    );
    expect(run.stderr).toContain(`${unbudgeted} has no budget in the policy`);
    expect(run.stdout).not.toMatch(/landed/);
  }, 120_000);

  it("never prints a seed phrase or the provider's key", async () => {
    const phrase = await seedFile("phrase.seed", MeshWallet.brew() as string[]);
    const commands = [
      [
        "claim",
        "--vesting",
        `${"ab".repeat(32)}#0`,
        "--employee",
        phrase,
        "--vesting-ref",
        `${"cd".repeat(32)}#0`,
      ],
      ["create", "--input", phrase, "--out", file("phrase.json"), "--payer", phrase],
      ["deposit", "--account", phrase, "--funder", phrase, "ada=1"],
    ];
    const keys = ["dmtr_fake123", "blockfrostFAKEkey12345"];
    const away = { INDEXER_URL: "", CARDANO_NETWORK: "preview" };
    const vocabulary = new Set<string>();
    for (const args of commands) {
      const first = await cli(args, { env: { ...away, DEMETER_API_KEY: keys[0]! } });
      expect(first.code).toBe(1);
      for (const word of wordsOf(first.stdout + first.stderr)) vocabulary.add(word);
    }

    // A seed word can also be an ordinary word of the error, so the phrase is drawn to avoid
    // every word the same commands printed before.
    let words: string[];
    do words = MeshWallet.brew() as string[];
    while (words.some((word) => vocabulary.has(word)));
    await seedFile("phrase.seed", words);

    for (const key of keys) {
      for (const args of commands) {
        const run = await cli(args, { env: { ...away, DEMETER_API_KEY: key } });
        expect(run.code).toBe(1);
        expect(run.stderr).not.toBe("");
        const printed = run.stdout + run.stderr;
        expect(printed).not.toContain(key);
        expect(words.filter((word) => wordsOf(printed).has(word))).toEqual([]);
      }
    }
    expect(existsSync(file("phrase.json"))).toBe(false);
  }, 300_000);
});
