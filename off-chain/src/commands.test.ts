import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deserializeAddress, MeshWallet } from "@meshsdk/core";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createAccountTxs, planAccount } from "./account.js";
import { parseAmount, parseDuration, parseOutRef, parsePayee, runCommand } from "./commands.js";
import { accountToJson } from "./deployment.js";
import { createInputToJson } from "./inputs.js";
import { createProvider, loadEnv, saveDeployment } from "./node.js";
import { submitChain } from "./submit.js";
import { ADA, ADDRESSES, USDM } from "./testing/fixture.js";
import { offlineAccount } from "./testing/offline.js";

vi.mock("./node.js", async (importOriginal) => {
  const node = await importOriginal<typeof import("./node.js")>();
  return { ...node, loadEnv: vi.fn(node.loadEnv), createProvider: vi.fn(node.createProvider) };
});
vi.mock("./account.js", async (importOriginal) => {
  const account = await importOriginal<typeof import("./account.js")>();
  return { ...account, createAccountTxs: vi.fn(account.createAccountTxs) };
});
vi.mock("./submit.js", async (importOriginal) => {
  const submit = await importOriginal<typeof import("./submit.js")>();
  return { ...submit, submitChain: vi.fn(submit.submitChain) };
});

const USDM_UNIT = USDM.policyId + USDM.assetName;
const TX_HASH = "ab".repeat(32);

describe("the values the CLI reads from its arguments", () => {
  it("reads an amount of ADA, of lovelace or of a token by its unit", () => {
    expect(parseAmount("ada=1.5")).toEqual({ asset: ADA, amount: 1_500_000n });
    expect(parseAmount("ada=500")).toEqual({ asset: ADA, amount: 500_000_000n });
    expect(parseAmount("ada=0.000001")).toEqual({ asset: ADA, amount: 1n });
    expect(parseAmount("lovelace=42")).toEqual({ asset: ADA, amount: 42n });
    expect(parseAmount(`${USDM_UNIT}=7`)).toEqual({ asset: USDM, amount: 7n });
    expect(parseAmount(`${USDM.policyId}=7`)).toEqual({
      asset: { policyId: USDM.policyId, assetName: "" },
      amount: 7n,
    });
    for (const refused of [
      "ada=1.0000001",
      "ada=-1",
      "ada=",
      "ada",
      "lovelace=1.5",
      "usdm=5",
      `${USDM_UNIT}0=1`,
      `${USDM_UNIT}=1.5`,
    ]) {
      expect(() => parseAmount(refused)).toThrow(`"${refused}" is not an amount`);
    }
  });

  it("reads a duration with its unit", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("10m")).toBe(600_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("31d")).toBe(2_678_400_000);
    for (const refused of ["10", "1.5h", "m", "-1s", "10w", "99999999999999999d"]) {
      expect(() => parseDuration(refused)).toThrow(`"${refused}" is not a duration`);
    }
  });

  it("reads an output reference, and a payee with the amounts it is paid", () => {
    expect(parseOutRef(`${TX_HASH}#3`)).toEqual({ txHash: TX_HASH, outputIndex: 3 });
    for (const refused of ["ab#1", TX_HASH, `${TX_HASH}#x`, `${TX_HASH}#-1`]) {
      expect(() => parseOutRef(refused)).toThrow(`"${refused}" is not an output reference`);
    }
    expect(parsePayee(`  ${ADDRESSES.vendor}  ada=5 lovelace=1 `)).toEqual({
      address: ADDRESSES.vendor,
      assets: [
        { asset: ADA, amount: 5_000_000n },
        { asset: ADA, amount: 1n },
      ],
    });
    expect(() => parsePayee(ADDRESSES.vendor)).toThrow(
      `"${ADDRESSES.vendor}" names no amount: give it as "<address> <amount>..."`,
    );
    expect(() => parsePayee("nowhere ada=1")).toThrow(`"nowhere" is not a bech32 address`);
  });
});

describe("the commands that refuse before reaching the chain", () => {
  const dir = mkdtempSync(join(tmpdir(), "imprest-commands-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("takes the vesting reference script from exactly one of the account file or --vesting-ref", async () => {
    const claim = ["--vesting", `${TX_HASH}#0`, "--employee", join(dir, "employee.seed")];
    const either = [["--account", join(dir, "account.json")], ["--vesting-ref", `${TX_HASH}#1`]];
    for (const args of [claim, [...claim, ...either[0]!, ...either[1]!]]) {
      await expect(runCommand("claim", args)).rejects.toThrow(
        "Give exactly one of --account <account.json> or --vesting-ref <tx hash>#<index>",
      );
    }
  });

  it("refuses a claim from an account file that names no vesting reference, before it lists script_store", async () => {
    const { ctx, input } = await offlineAccount([5n, 6n, 7n, 10_000n]);
    const account = join(dir, "no-vesting.json");
    saveDeployment(await planAccount(ctx, input), account);
    const args = ["--vesting", `${TX_HASH}#0`, "--employee", join(dir, "employee.seed"), "--account", account];
    await expect(runCommand("claim", args)).rejects.toThrow(
      `${account} names no linear_vesting reference script: give --vesting-ref <tx hash>#<index> instead`,
    );
  }, 60_000);

  it("knows no command by the name of an object's built-in property", async () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      await expect(runCommand(name, [])).resolves.toBe(false);
    }
  });

  it("refuses to create over the record a create that stopped midway left", async () => {
    const out = join(dir, "account.json");
    const incomplete = join(dir, "account.incomplete.json");
    writeFileSync(incomplete, "{}\n");
    const args = ["--out", out, "--input", join(dir, "create.json"), "--payer", "payer.seed"];
    await expect(runCommand("create", args)).rejects.toThrow(
      `${incomplete} already exists: it keeps what an earlier create published before it stopped`,
    );
    expect(readFileSync(incomplete, "utf-8")).toBe("{}\n");
    expect(existsSync(out)).toBe(false);
  });
});

describe("a create that stops after it sent a transaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "imprest-create-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function stoppedCreate(name: string, stop: (incomplete: string) => void) {
    const { ledger, input: offline } = await offlineAccount([]);
    const words = MeshWallet.brew() as string[];
    const payer = new MeshWallet({ networkId: 0, fetcher: ledger.provider, key: { type: "mnemonic", words } });
    await payer.init();
    const address = await payer.getChangeAddress();
    [5n, 6n, 7n, 10_000n].forEach((ada, outputIndex) =>
      ledger.utxos.push({
        input: { txHash: "5f".repeat(32), outputIndex },
        output: { address, amount: [{ unit: "lovelace", quantity: String(ada * 1_000_000n) }] },
      }),
    );
    const input = { ...offline, quorum: { members: [deserializeAddress(address).pubKeyHash], threshold: 1 } };
    writeFileSync(join(dir, `${name}.seed`), `${words.join(" ")}\n`, { mode: 0o600 });
    writeFileSync(join(dir, `${name}-create.json`), createInputToJson(input));
    const out = join(dir, `${name}.json`);
    const incomplete = join(dir, `${name}.incomplete.json`);

    vi.mocked(loadEnv).mockReturnValueOnce({
      ok: true,
      env: {
        network: "preprod",
        networkId: 0,
        provider: { kind: "blockfrost", url: "https://offline.invalid" },
        mnemonic: [],
      },
    });
    vi.mocked(createProvider).mockReturnValueOnce(ledger.provider);
    vi.mocked(createAccountTxs).mockResolvedValueOnce(["tx 1", "tx 2", "tx 3"]);
    vi.mocked(submitChain).mockImplementationOnce(async (_ctx, _txs, _wallets, o) => {
      o?.onSent?.(TX_HASH, 0);
      stop(incomplete);
      throw new Error("The node refused transaction 2");
    });
    const args = ["--input", join(dir, `${name}-create.json`), "--out", out, "--payer", join(dir, `${name}.seed`)];
    const error = await runCommand("create", args).then(
      () => new Error("The create went through"),
      (thrown: unknown) => thrown as Error,
    );
    const planned = await planAccount({ provider: ledger.provider, network: "preprod", payer }, input);
    return { error, out, incomplete, account: accountToJson(planned) };
  }

  it("keeps the account it planned in <out>.incomplete.json, and names what was sent and what landed", async () => {
    const { error, out, incomplete, account } = await stoppedCreate("kept", () => {});
    expect(error.message).toBe(
      "The node refused transaction 2\n1 of 3 transactions were sent and 0 of them landed, so the " +
        "account may be half made: the quorum takes it back with close --wallet-gone (spec §6.9). " +
        `${incomplete} keeps what was published.`,
    );
    expect(readFileSync(incomplete, "utf-8")).toBe(`${account}\n`);
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it("prints the account when <out>.incomplete.json cannot be written, rather than lose it", async () => {
    const { error, incomplete, account } = await stoppedCreate("printed", (path) => writeFileSync(path, "{}\n"));
    expect(error.message).toContain(
      `${incomplete} could not be written (${incomplete} already exists, and it is not overwritten), ` +
        `so here is the account:\n${account}`,
    );
    expect(readFileSync(incomplete, "utf-8")).toBe("{}\n");
  }, 60_000);
});
