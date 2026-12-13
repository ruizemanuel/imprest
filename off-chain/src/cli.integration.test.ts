import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import { MeshWallet, type YaciProvider } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type CreateAccountInput, totalValue } from "./account.js";
import { freezeConfig } from "./checks.js";
import { accountFromJson } from "./deployment.js";
import { envelopeFromJson, envelopeToJson } from "./describe.js";
import { proposeAccountConfig } from "./governance.js";
import { createInputToJson } from "./inputs.js";
import { waitUntil } from "./node.js";
import { quorumAddress } from "./quorum.js";
import {
  canRunDevnet,
  devnetNetwork,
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

describe("the CLI's errors", () => {
  let dir: string;
  let proxy: Server;
  let proxyUrl: string;
  const tunnels: string[] = [];
  const file = (name: string) => join(dir, name);

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "imprest-cli-errors-"));
    proxy = createServer();
    proxy.on("connect", (request: IncomingMessage, socket: Duplex) => {
      tunnels.push(request.url ?? "");
      const body = JSON.stringify({
        status_code: 400,
        error: "Bad Request",
        message: `No route to ${request.url}`,
      });
      socket.end(
        "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\n" +
          `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => proxy.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  it("never prints a seed phrase or the provider's key, though the provider's answer repeats its host", async () => {
    const seedFile = (words: string[]) => {
      writeFileSync(file("phrase.seed"), `${words.join(" ")}\n`, { mode: 0o600 });
      return file("phrase.seed");
    };
    const phrase = seedFile(MeshWallet.brew() as string[]);
    const claim = [
      "claim",
      "--vesting",
      `${"ab".repeat(32)}#0`,
      "--employee",
      phrase,
      "--vesting-ref",
      `${"cd".repeat(32)}#0`,
    ];
    const commands = [
      claim,
      ["create", "--input", phrase, "--out", file("phrase.json"), "--payer", phrase],
      ["deposit", "--account", phrase, "--funder", phrase, "ada=1"],
    ];
    const keys = ["dmtr_fake123", "blockfrostFAKEkey12345"];
    const away = {
      INDEXER_URL: "",
      CARDANO_NETWORK: "preview",
      https_proxy: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      no_proxy: "",
      NO_PROXY: "",
    };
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
    seedFile(words);

    for (const key of keys) {
      tunnels.length = 0;
      for (const args of commands) {
        const run = await cli(args, { env: { ...away, DEMETER_API_KEY: key } });
        expect(run.code).toBe(1);
        expect(run.stderr).not.toBe("");
        const printed = run.stdout + run.stderr;
        expect(printed.toLowerCase()).not.toContain(key.toLowerCase());
        expect(words.filter((word) => wordsOf(printed).has(word))).toEqual([]);
        if (args === claim) {
          expect(printed).toContain("HTTP 400: No route to ***.cardano-preview.blockfrost-m1.demeter.run:443");
        }
      }
      expect(tunnels.length).toBeGreaterThan(0);
      expect(new Set(tunnels)).toEqual(
        new Set([`${key.toLowerCase()}.cardano-preview.blockfrost-m1.demeter.run:443`]),
      );
    }
    expect(existsSync(file("phrase.json"))).toBe(false);
  }, 300_000);
});

(canRunDevnet ? describe : describe.skip)("the CLI on a Yaci devnet", () => {
  let provider: YaciProvider;
  let dir: string;
  const file = (name: string) => join(dir, name);
  let accountPath: string;
  let payee: string;
  let employee: { address: string; keyHash: string };
  let quorumMembers: Awaited<ReturnType<typeof freshWallet>>[];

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
    quorumMembers = members;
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

  const applyAfterIn = (stdout: string) =>
    Date.parse(/It applies from (\S+): run/.exec(stdout)![1]!);

  const quorumOf = (path: string) => accountFromJson(readFileSync(path, "utf-8")).quorum;

  it("rotates the hot key with propose and apply, exporting the transaction and signing it in turn", async () => {
    const keygen = await cli(["keygen", "--out", file("hot2.skey")]);
    succeeded(keygen);
    const newKey = /Key hash: ([0-9a-f]{56})/.exec(keygen.stdout)![1]!;
    const proposal = file("rotate.json");
    const account = ["--account", accountPath];

    const exported = await cli([
      "rotate",
      ...account,
      "--payer",
      file("payer.seed"),
      "--hot-key",
      newKey,
      "--export",
      proposal,
      "--window",
      "2m",
    ]);
    succeeded(exported);
    expect(exported.stdout).toContain("Propose a new hot key.");
    expect(exported.stdout).toContain(`Proposed: ${newKey}, 1 of 1 signs a payment.`);
    expect(exported.stdout).not.toMatch(/Landed/);
    const applyAfter = applyAfterIn(exported.stdout);

    const shown = await cli(["tx", "show", proposal, ...account]);
    succeeded(shown);
    expect(shown.stdout).toContain("Quorum signatures: 0 of the 2 it needs.");
    const early = await cli(["tx", "submit", proposal, ...account]);
    expect(early.code).toBe(1);
    expect(early.stderr).toContain(
      "Nothing was sent. The quorum's script still needs more signatures",
    );

    const [first, second] = quorumOf(accountPath).members;
    const byFirst = await cli(["tx", "sign", proposal, "--wallet", file("q1.seed"), ...account]);
    succeeded(byFirst);
    expect(byFirst.stdout).toContain(`Signed with ${first}`);
    expect(byFirst.stdout).toContain(`Quorum signatures: 1 of the 2 it needs, from ${first}.`);
    const again = await cli(["tx", "sign", proposal, "--wallet", file("q1.seed"), ...account]);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain(`The key ${first} has already signed this transaction.`);
    const bySecond = await cli(["tx", "sign", proposal, "--wallet", file("q2.seed"), ...account]);
    succeeded(bySecond);
    expect(bySecond.stdout).toContain(`Signed with ${second}`);
    expect(bySecond.stdout).toContain("It holds enough to send.");

    const sent = await cli(["tx", "submit", proposal, ...account]);
    succeeded(sent);
    expect(sent.stdout).toMatch(/^Landed: [0-9a-f]{64}$/m);
    expect((await cli(["status", accountPath])).stdout).toContain(
      `account config, applies after ${new Date(applyAfter).toISOString()}: ${newKey}`,
    );

    await waitUntil(provider, applyAfter);
    const applied = await cli([
      "apply-account",
      ...account,
      "--payer",
      file("payer.seed"),
      "--sign",
      file("q2.seed"),
      "--sign",
      file("q1.seed"),
    ]);
    succeeded(applied);
    expect(applied.stdout).toContain("Apply the hot key the quorum proposed.");
    const status = await cli(["status", accountPath]);
    expect(status.stdout).toContain(`Signers: ${newKey} (1 of 1 must sign)`);
    expect(status.stdout).toMatch(/^Pending changes:\n {2}none$/m);
  }, 600_000);

  it("lists what a passed transaction spends, and signs one that spends the member's own outputs only when told to", async () => {
    const account = ["--account", accountPath];
    const d = accountFromJson(readFileSync(accountPath, "utf-8"));
    const member = quorumMembers[1]!;
    await fund(provider, member.address, ["10", "10"]);
    const ctx = { provider, network: await devnetNetwork(provider), payer: member.wallet };
    const { unsignedTx, applyAfter } = await proposeAccountConfig(ctx, d, freezeConfig(), undefined, 120_000);
    const { network } = envelopeFromJson(readFileSync(file("rotate.json"), "utf-8"));
    const path = file("spends-member.json");
    writeFileSync(
      path,
      envelopeToJson({
        version: 1,
        network,
        account: d.wallet.address,
        action: "propose-account",
        tx: unsignedTx,
        applyAfter,
      }),
    );

    const shown = await cli(["tx", "show", path, ...account]);
    succeeded(shown);
    expect(shown.stdout).toMatch(new RegExp(`^ {2}spend +[0-9a-f]{64}#\\d+ {2}other {2}${member.address} {2}10 ADA$`, "m"));
    expect(shown.stdout).toMatch(/^ {2}spend +[0-9a-f]{64}#\d+ {2}settings {2}addr_test1\w+ {2}/m);
    expect(shown.stdout).toMatch(new RegExp(`^ {2}collateral +[0-9a-f]{64}#\\d+ {2}other {2}${member.address} `, "m"));
    expect(shown.stdout).toMatch(
      new RegExp(`^Collateral return, if a script fails:\\n {2}other {7}${member.address}  `, "m"),
    );
    expect(shown.stdout).toMatch(/^Total collateral, taken if a script fails: \d+(\.\d+)? ADA\.$/m);

    const refused = await cli(["tx", "sign", path, "--wallet", file("q2.seed"), ...account]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`held by the key ${member.keyHash}, as collateral`);
    expect(refused.stderr).toContain("so signing it may pay from that wallet");
    expect(envelopeFromJson(readFileSync(path, "utf-8")).tx).toBe(unsignedTx);

    const agreed = await cli(["tx", "sign", path, "--wallet", file("q2.seed"), "--spend-my-utxos", ...account]);
    succeeded(agreed);
    expect(agreed.stdout).toContain(`Signed with ${member.keyHash}`);
  }, 300_000);

  it("swaps the instance in two steps, publishing the reference first", async () => {
    const quorum = ["--payer", file("payer.seed"), "--sign", file("q1.seed"), "--sign", file("q2.seed")];
    const account = ["--account", accountPath];
    const freeze = await cli(["freeze", ...account, ...quorum]);
    succeeded(freeze);
    expect(freeze.stdout).toContain("Propose freezing the hot key.");
    await waitUntil(provider, applyAfterIn(freeze.stdout));
    succeeded(await cli(["apply-account", ...account, ...quorum]));
    expect((await cli(["status", accountPath])).stdout).toContain(
      "Signers: frozen, no key can sign for the account",
    );

    writeFileSync(file("changes.json"), `${JSON.stringify({ interval: 2 * DAY })}\n`);
    const changes = ["--changes", file("changes.json")];
    const swapped = file("account-swapped.json");
    const unpublished = await cli(["swap", ...account, ...changes, "--out", swapped, ...quorum]);
    expect(unpublished.code).toBe(1);
    expect(unpublished.stderr).toContain("publish it first with publishInstanceTx");
    expect(existsSync(swapped)).toBe(false);

    const published = await cli(["publish-instance", ...account, ...changes, "--payer", file("payer.seed")]);
    succeeded(published);
    expect(published.stdout).toContain("Publish the reference script of a new budget_policy instance.");
    expect(published.stdout).toMatch(/^Landed: [0-9a-f]{64}$/m);
    const twice = await cli(["publish-instance", ...account, ...changes, "--payer", file("payer.seed")]);
    succeeded(twice);
    expect(twice.stdout).toContain("already at");

    const swap = await cli(["swap", ...account, ...changes, "--out", swapped, ...quorum]);
    succeeded(swap);
    expect(swap.stdout).toContain("Swap the account's budget_policy instance.");
    expect(swap.stdout).toContain(`Account written to ${swapped}: use it from now on.`);
    const next = accountFromJson(readFileSync(swapped, "utf-8"));
    expect(next.budgetParams.interval).toBe(2 * DAY);
    const status = await cli(["status", swapped]);
    succeeded(status);
    expect(status.stdout).toMatch(/^Balance: \d+(\.\d+)? ADA$/m);
    accountPath = swapped;
  }, 600_000);

  it("closes the account and sends everything to the quorum, its second transaction signed before the first lands", async () => {
    const d = accountFromJson(readFileSync(accountPath, "utf-8"));
    const at = quorumAddress(d.quorum, 0);
    const held = await lovelaceAt(d.wallet.address);
    const before = await lovelaceAt(at);
    const account = ["--account", accountPath];
    const first = file("close.json");
    const second = file("close-2.json");

    const close = await cli(["close", ...account, "--payer", file("payer.seed"), "--export", first]);
    succeeded(close);
    expect(close.stdout.match(/^Close the account: everything it holds goes to the quorum\.$/gm)).toHaveLength(2);
    expect(close.stdout).toContain(`Wrote ${second}.`);
    expect(close.stdout).toContain(`tx sign ${second} --after ${first}`);

    const blind = await cli(["tx", "sign", second, "--wallet", file("q1.seed"), ...account]);
    expect(blind.code).toBe(1);
    expect(blind.stdout).toContain("Close the account. Its inputs were not read");
    expect(blind.stderr).toContain("which could not be read");
    expect(blind.stderr).toContain("tx sign --after <file>");
    for (const wallet of ["q1.seed", "q2.seed"]) {
      const signed = await cli(["tx", "sign", second, "--wallet", file(wallet), "--after", first, ...account]);
      succeeded(signed);
      expect(signed.stdout).toContain("Close the account: everything it holds goes to the quorum.");
    }
    for (const wallet of ["q1.seed", "q2.seed"]) {
      succeeded(await cli(["tx", "sign", first, "--wallet", file(wallet), ...account]));
    }
    succeeded(await cli(["tx", "submit", first, ...account]));
    const last = await cli(["tx", "submit", second, ...account]);
    succeeded(last);
    expect(last.stdout).toContain("Close the account: everything it holds goes to the quorum.");
    expect(last.stdout).toMatch(/^Landed: [0-9a-f]{64}$/m);
    expect(await lovelaceAt(d.wallet.address)).toBe(0n);
    expect((await lovelaceAt(at)) - before).toBeGreaterThan(held);
    expect(await provider.fetchAddressUTxOs(d.refAddress)).toEqual([]);
  }, 600_000);
});
