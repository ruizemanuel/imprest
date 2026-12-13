import { readFileSync } from "node:fs";

import { walletDatumToData } from "@contracts-library/meshjs";
import {
  BuiltTx,
  core,
  MeshWallet,
  serializeData,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
} from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import { accountScripts, amountsOf } from "./account.js";
import { budgetLeft, periodEnd } from "./accounting.js";
import { type AttackContext, ATTACKS, type AttackId, attackAvailable, runAttack } from "./attacks.js";
import { freezeConfig } from "./checks.js";
import { EMPTY_STATE, type PolicyConfig, type PolicyState, policyStateToData } from "./data.js";
import { accountFromJson } from "./deployment.js";
import type { ChainProvider } from "./node.js";
import { ForgeryRefusedError, rejectionOf, tryFailure, TwinRefusedError } from "./rejection.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash } from "./scripts.js";
import type { AccountStatus } from "./status.js";
import { ADA } from "./testing/fixture.js";
import { governedAccount, type Ledger, OFFLINE_HOT_KEY } from "./testing/offline.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const OPEN = accountFromJson(read("../../deployments/preprod/open.json"));
const PREPROD = read("./testing/rejection-preprod.txt");
const YACI = read("./testing/rejection-yaci.txt");
const STORE_HASH = "22c9a103ed3f2fa97c982d76d6e2af50c5d54ac306983b196c8fcdab";
const YACI_BUDGET_HASH = "95d40c547a921cac9059b28aa63cef22ae81501a48288ae7da9bea3d";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 12, 15, 0, 0);
const TEST_USD = {
  policyId: "4cc66b8013dcbe41d30feb1326b9e2a39b746488a8b4cb10a97edf7f",
  assetName: "54657374555344",
};
const PAYEE =
  "addr_test1qryem3e0dqm98yn0macgt084mypdkdvuk7j46pm8xupzhdntcahqva96t6rlwvhy0k5nu34n9lusw7l2gaafau4x7x0s2rhlz7";

function openConfig(): PolicyConfig {
  return {
    budgets: [
      { asset: ADA, amount: 50n * ONE_ADA },
      { asset: TEST_USD, amount: 100n },
    ],
    payees: [PAYEE],
    payroll: {
      employees: [{ kind: "key", hash: "04ab9c3c3a5800466cbcd71ba55a5022551ec48848c837ad0771cbb8" }],
      minDuration: 600_000,
      maxDuration: DAY,
      startMargin: 600_000,
      recoveryGrace: 3_600_000,
    },
    maxTxFee: 2n * ONE_ADA,
    funders: ["31ad8aac013f6ce72461759a9f5f18e4058b64e7f770779f9984d278"],
  };
}

function openStatus(o: { state?: PolicyState; config?: PolicyConfig; frozen?: boolean } = {}) {
  const config = o.config ?? openConfig();
  const state = o.state ?? { period: periodEnd(NOW, DAY), spent: [], owed: [] };
  const walletUtxo = {
    input: { txHash: "ab".repeat(32), outputIndex: 0 },
    output: {
      address: OPEN.wallet.address,
      amount: [
        { unit: "lovelace", quantity: String(290n * ONE_ADA) },
        { unit: TEST_USD.policyId + TEST_USD.assetName, quantity: "1000" },
      ],
    },
  };
  const walletConfig = o.frozen ? freezeConfig() : { members: [OPEN.hotKey], threshold: 1 };
  const status: AccountStatus = {
    walletUtxo,
    balance: amountsOf(walletUtxo),
    state,
    config,
    walletConfig,
    frozen: o.frozen ?? false,
    remaining: budgetLeft(config.budgets, state.spent),
    owedWhole: [],
    pendingAccountConfig: null,
    pendingPolicy: null,
  };
  return status;
}

const available = (status: AccountStatus) =>
  ATTACKS.map(({ id }) => id).filter((id) => attackAvailable(id, status, OPEN, NOW));

describe("the attack catalog", () => {
  it("lists nine attacks, each with the validator that refuses it and its spec section", () => {
    expect(ATTACKS.map(({ id }) => id)).toEqual([
      "unlisted-payee",
      "over-cap",
      "extra-input",
      "empty-spend",
      "payroll-far-future",
      "payroll-wrong-locker",
      "skipped-settlement",
      "forged-sweep",
      "deposit-not-funder",
    ] satisfies AttackId[]);
    for (const attack of ATTACKS) {
      expect(attack.title).not.toBe("");
      expect(attack.claim).toMatch(/\.$/);
      expect(["7.2", "7.5", "7.6"]).toContain(attack.spec);
    }
    const refusedBy = Object.fromEntries(ATTACKS.map(({ id, rejectedBy }) => [id, rejectedBy]));
    expect(refusedBy["forged-sweep"]).toBe("budget_policy");
    expect(refusedBy["deposit-not-funder"]).toBe("funded_deposit");
    expect(new Set(Object.values(refusedBy))).toEqual(new Set(["budget_policy", "funded_deposit"]));
  });

  it("reads the failed script and its purpose from a node rejection", () => {
    const preprod = rejectionOf(PREPROD, OPEN);
    expect(preprod).toMatchObject({
      rejected: true,
      script: { hash: STORE_HASH, name: "unknown", purpose: "SpendingScript" },
    });
    expect(preprod?.message).toMatch(
      new RegExp(
        '^\\nThe PlutusV3 script failed:\\nBase64-encoded script bytes:\\n"UAEBACMlmAC0UmibKyACVzU="' +
          `\\nThe script hash is:ScriptHash "${STORE_HASH}"\\n`,
      ),
    );
    expect(preprod?.message).toContain("Caused by: error\n");
    expect(preprod?.message).not.toMatch(/\\[n"]/);

    const yaci = rejectionOf(YACI, OPEN);
    expect(yaci).toMatchObject({
      rejected: true,
      script: { hash: YACI_BUDGET_HASH, name: "unknown", purpose: "RewardingScript" },
    });
    expect(yaci?.message).toContain(`ScriptInfo: RewardingScript (ScriptCredential ${YACI_BUDGET_HASH})`);

    expect(rejectionOf(new Error("The submit failed", { cause: PREPROD }), OPEN)).toEqual(preprod);
    expect(rejectionOf(JSON.parse(PREPROD), OPEN)).toEqual(preprod);
  });

  it("finds no script in a refusal that ran none, or in one that ran out of budget", () => {
    const badInputs =
      '{"data":{"status_code":400,"error":"Bad Request","message":"{\\"contents\\":' +
      '\\"ConwayUtxowFailure (UtxoFailure (BadInputsUTxO (fromList [])))\\"}"},"status":400}';
    expect(rejectionOf(badInputs, OPEN)).toBeNull();
    expect(rejectionOf(new Error("timeout of 60000ms exceeded"), OPEN)).toBeNull();
    expect(rejectionOf(undefined, OPEN)).toBeNull();
    const overspent = PREPROD.replace(
      "Caused by: error",
      "The machine terminated part way through evaluation due to overspending the budget.",
    );
    expect(rejectionOf(overspent, OPEN)).toBeNull();
  });

  it("names budget_policy, the smart wallet and funded_deposit by the account's hashes", () => {
    const budget = scriptHash(budgetPolicyScript(OPEN.budgetParams));
    const deposit = scriptHash(fundedDepositScript(OPEN.depositParams));
    const failing = (hash: string) => YACI.replaceAll(YACI_BUDGET_HASH, hash);
    expect(rejectionOf(failing(budget), OPEN)?.script).toEqual({
      hash: budget,
      name: "budget_policy",
      purpose: "RewardingScript",
    });
    expect(rejectionOf(failing(OPEN.wallet.scriptHash), OPEN)?.script.name).toBe("smart wallet");
    expect(rejectionOf(failing(deposit), OPEN)?.script.name).toBe("funded_deposit");
    expect(rejectionOf(failing(STORE_HASH), OPEN)?.script.name).toBe("unknown");
  });

  it("calls a try that shows nothing refused by the node only when the node answered it", () => {
    const answer = (status: number, message: string) =>
      JSON.stringify({ data: { status_code: status, error: "Refused", message }, headers: {}, status });
    const badInputs = answer(400, "ConwayUtxowFailure (UtxoFailure (BadInputsUTxO (fromList [])))");
    const evaluated = JSON.stringify(
      JSON.stringify({ result: { EvaluationFailure: { ScriptFailures: {} } } }),
    );
    const overLimit = answer(429, "The chain proxy is over its limit for this visitor");
    const lost = JSON.stringify({ code: "ECONNABORTED", message: "timeout of 60000ms exceeded" });
    const keyRefused = answer(403, "The chain provider refused the proxy's key");
    const noRoute = answer(404, "Not Found");
    const noFailure = JSON.stringify(JSON.stringify({ result: [{ validator: "spend:0", budget: {} }] }));

    for (const refused of [badInputs, evaluated]) {
      const twin = tryFailure(refused, "twin");
      expect(twin).toBeInstanceOf(TwinRefusedError);
      expect(twin.message).toMatch(
        /^The node refused the honest twin of this attack, so trying the attack would prove nothing: /,
      );
    }
    const early = tryFailure(badInputs, "forgery");
    expect(early).toBeInstanceOf(ForgeryRefusedError);
    expect(early.message).toMatch(
      /^The node refused the forged transaction before any script rejected it, so this try shows nothing/,
    );
    expect(early.message).toContain("BadInputsUTxO");

    const unjudged = [overLimit, lost, keyRefused, noRoute, noFailure, answer(503, "The chain provider did not answer")];
    for (const unanswered of unjudged) {
      for (const stage of ["twin", "forgery"] as const) {
        const failure = tryFailure(unanswered, stage);
        expect(failure).not.toBeInstanceOf(TwinRefusedError);
        expect(failure).not.toBeInstanceOf(ForgeryRefusedError);
        expect(failure.message).toMatch(/^The node gave no verdict on .*, so .* shows nothing: /);
        expect(failure.message).not.toMatch(/no answer from the node/);
      }
    }
  });
});

describe("a try the node judges or does not, built offline", () => {
  const answer = (status: number, message: string) =>
    JSON.stringify({ data: { status_code: status, error: "Refused", message }, headers: {}, status });
  const BAD_INPUTS = "ConwayUtxowFailure (UtxoFailure (BadInputsUTxO (fromList [])))";

  async function walletOn(ledger: Ledger, byte: string, lovelace: bigint[]) {
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: ledger.provider,
      key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    lovelace.forEach((amount, outputIndex) =>
      ledger.utxos.push({
        input: { txHash: byte.repeat(32), outputIndex },
        output: { address, amount: [{ unit: "lovelace", quantity: String(amount * ONE_ADA) }] },
      }),
    );
    return { wallet, address };
  }

  async function offlineAttack(id: AttackId, hotKey?: TxWallet) {
    const { ledger, d } = await governedAccount();
    const scripts = accountScripts(d);
    for (const [name, byte] of [["wallet", "e1"], ["budgetPolicy", "e2"], ["fundedDeposit", "e3"]] as const) {
      d.refs[name] = { txHash: byte.repeat(32), outputIndex: 0 };
      ledger.utxos.push(
        toMeshUtxo({
          txHash: byte.repeat(32),
          outputIndex: 0,
          address: d.refAddress,
          value: { lovelace: 30n * ONE_ADA },
          script: { type: "plutus", version: "V3", code: scripts[name].code, hash: scriptHash(scripts[name]) },
        }),
      );
    }
    ledger.utxos.push({
      input: { txHash: "e4".repeat(32), outputIndex: 0 },
      output: {
        address: d.wallet.address,
        amount: [
          { unit: "lovelace", quantity: String(50n * ONE_ADA) },
          { unit: d.wallet.scriptHash + d.wallet.tokenName, quantity: "1" },
        ],
        plutusData: serializeData(
          walletDatumToData({
            spenders: [{ scriptHash: scriptHash(scripts.budgetPolicy), data: policyStateToData(EMPTY_STATE) }],
            depositors: [{ scriptHash: scriptHash(scripts.fundedDeposit), data: 0 }],
          }),
        ),
      },
    });
    const hot = hotKey ?? (await walletOn(ledger, "e5", [])).wallet;
    const visitor = await walletOn(ledger, "e6", [20n, 20n]);
    const [collateral] = await ledger.provider.fetchAddressUTxOs(visitor.address);
    const tried = (provider: object) => {
      const context: AttackContext = {
        provider: Object.assign(Object.create(ledger.provider) as ChainProvider, provider),
        network: "preprod",
        d,
        hotKey: hot,
        visitor: visitor.wallet,
        collateral: collateral!,
      };
      return runAttack(context, id, { now: NOW }).catch((error: unknown) => error);
    };
    return { tried, visitor };
  }

  const depositAttack = () => offlineAttack("deposit-not-funder");

  const ranBoth = { evaluateTx: async () => [{}, {}] };
  const failing = (error: unknown) => async () => Promise.reject(error);

  it("calls the honest twin refused only on the node's own answer to its evaluation", async () => {
    const { tried } = await depositAttack();
    expect(await tried({ evaluateTx: failing(answer(400, BAD_INPUTS)) })).toBeInstanceOf(TwinRefusedError);
    const unjudged = await tried({ evaluateTx: failing(answer(503, "The chain provider did not answer")) });
    expect(unjudged).not.toBeInstanceOf(TwinRefusedError);
    expect((unjudged as Error).message).toMatch(/^The node gave no verdict on the honest twin of this attack/);
  }, 120_000);

  it("calls the forgery refused before any script only on the node's own answer to its submit", async () => {
    const { tried } = await depositAttack();
    const early = await tried({ ...ranBoth, submitTx: failing(answer(400, BAD_INPUTS)) });
    expect(early).toBeInstanceOf(ForgeryRefusedError);
    const unjudged = await tried({ ...ranBoth, submitTx: failing(answer(504, "The chain provider did not answer")) });
    expect(unjudged).not.toBeInstanceOf(ForgeryRefusedError);
    expect((unjudged as Error).message).toMatch(/^The node gave no verdict on the forged transaction/);
    expect(await tried({ ...ranBoth, submitTx: async () => "ab".repeat(32) })).toEqual({
      rejected: false,
      txHash: "ab".repeat(32),
    });
  }, 120_000);

  it("says a twin that does not build, or that the node runs only in part, proves nothing, without calling it refused", async () => {
    const { tried } = await depositAttack();
    const unbuilt = await tried({ fetchProtocolParameters: failing(new Error("no parameters today")) });
    expect(unbuilt).not.toBeInstanceOf(TwinRefusedError);
    expect((unbuilt as Error).message).toMatch(
      /^The honest twin of this attack does not build, so trying the attack would prove nothing: .*no parameters today$/,
    );
    const partly = await tried({ evaluateTx: async () => [{}] });
    expect(partly).not.toBeInstanceOf(TwinRefusedError);
    expect((partly as Error).message).toBe("The node ran 1 scripts of the honest twin, which has 2");
  }, 120_000);

  it("sends no forged sweep that would leave value without an output", async () => {
    const hotAddress = core.buildEnterpriseAddress(0, OFFLINE_HOT_KEY as never).toAddress().toBech32();
    const { tried, visitor } = await offlineAttack("forged-sweep", {
      getChangeAddress: async () => hotAddress,
    } as TxWallet);
    const sweeps = (built: BuiltTx) =>
      built.outputs.some(({ address, value }) => address === visitor.address && value.lovelace === 5n * ONE_ADA);
    const build = TxBuilder.prototype.build;
    vi.spyOn(TxBuilder.prototype, "build").mockImplementation(async function (
      this: TxBuilder,
      ...args: Parameters<TxBuilder["build"]>
    ) {
      const built = await build.apply(this, args);
      if (!sweeps(built)) return built;
      return Object.assign(Object.create(BuiltTx.prototype) as BuiltTx, built, { change: built.outputs.slice(0, 1) });
    });
    const submitTx = vi.fn(async () => "ab".repeat(32));
    const evaluateTx = async (tx: string) =>
      (core.deserializeTx(tx).witnessSet().redeemers()?.values() ?? []).map(() => ({}));
    try {
      const refused = await tried({ evaluateTx, submitTx });
      expect((refused as Error).message).toBe(
        "The forged spend leaves value without an output, so the ledger would refuse it",
      );
      expect(submitTx).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  }, 120_000);
});

describe("which attacks the open account can be tried with", () => {
  it("offers every attack but the skipped settlement while the fee owed is far from its threshold", () => {
    expect(available(openStatus())).toEqual(
      ATTACKS.map(({ id }) => id).filter((id) => id !== "skipped-settlement"),
    );
  });

  it("offers the skipped settlement once a payment within the budget makes the fee due, and then no over-cap", () => {
    const period = periodEnd(NOW, DAY);
    const nearlyDue = { period, spent: [], owed: [{ asset: TEST_USD, amount: 49_000n }] };
    const offered = available(openStatus({ state: nearlyDue }));
    expect(offered).toContain("skipped-settlement");
    expect(offered).toContain("unlisted-payee");

    const due = { period, spent: [], owed: [{ asset: ADA, amount: 9_999_000_000n }] };
    expect(available(openStatus({ state: due }))).not.toContain("over-cap");
  });

  it("offers only the deposit while the account is frozen or its budget is spent", () => {
    expect(available(openStatus({ frozen: true }))).toEqual(["deposit-not-funder"]);
    const spent = {
      period: periodEnd(NOW, DAY),
      spent: [{ asset: ADA, amount: 48n * ONE_ADA }],
      owed: [],
    };
    expect(available(openStatus({ state: spent }))).toEqual(["deposit-not-funder"]);
  });

  it("offers no payroll attack without an employee, and no deposit when the hot key is a funder", () => {
    const config = openConfig();
    const noStaff = { ...config, payroll: { ...config.payroll, employees: [] } };
    expect(available(openStatus({ config: noStaff }))).not.toContain("payroll-far-future");
    expect(available(openStatus({ config: noStaff }))).not.toContain("payroll-wrong-locker");
    const funding = { ...config, funders: [OPEN.hotKey] };
    expect(available(openStatus({ config: funding }))).not.toContain("deposit-not-funder");
  });
});
