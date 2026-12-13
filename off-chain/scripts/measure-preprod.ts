import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { type Credential, sortVestingBundle } from "@contracts-library/meshjs";
import {
  MeshWallet,
  minCoin,
  OfflineEvaluator,
  output,
  type Protocol,
  TxBuilder,
} from "@meshsdk/core";

import { type AccountDeployment, buildPay } from "../src/account.js";
import type { Payment } from "../src/accounting.js";
import { chainTime, type TxContext } from "../src/chain.js";
import { pickCollateral } from "../src/cip30.js";
import type { AssetAmount, AssetClass } from "../src/data.js";
import { describeError, redactSecrets } from "../src/http.js";
import {
  HEADROOM,
  MAX_PAYROLL_VESTINGS,
  MAX_VENDOR_PAYMENTS,
  NETWORK_LIMITS,
  PayLimitError,
  type PayLimits,
} from "../src/limits.js";
import { createProvider, loadDeployment, loadEnv, resolveNetwork } from "../src/node.js";
import { readAccount } from "../src/status.js";

const USAGE =
  "npx tsx scripts/measure-preprod.ts --account <account.json> --collateral-from <address>\n" +
  "       [--devnet-genesis <dir>]\n\n" +
  "Builds the Pay of every scenario of spec/measurements.md on the account, at its count,\n" +
  "without sending it, and has the provider's node evaluate it. --collateral-from names an\n" +
  "address that holds an output of 5 ADA or more of ADA alone. --devnet-genesis is the genesis\n" +
  "directory of a Yaci DevKit devnet, such as ~/.yaci-cli/local-clusters/default/node/genesis:\n" +
  "each Pay is then also evaluated offline with the devnet's cost models. It exits with 2 when\n" +
  "a Pay takes more than 80% of a limit.";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;
const SETTLING_PAYMENT = 600n * ONE_ADA;
const TOKEN_AMOUNT = 1_000n;
const W3_COUNT_FOUND_ON_DEVNET = 26;
const W3_TOKENS = 3;
const UNLIMITED: PayLimits = {
  vendorPayments: Infinity,
  payrollVestings: Infinity,
  headroom: Infinity,
};

type Units = { mem: bigint; steps: bigint };
type Limits = { size: number; mem: bigint; steps: bigint };

type Account = {
  d: AccountDeployment;
  payee: string;
  employee: Credential;
  tokens: AssetClass[];
  params: Protocol;
};

type Scenario = {
  id: string;
  title: string;
  count: number;
  payments: (a: Account, n: number, now: number) => Payment[];
};

const ada = (amount: bigint): AssetAmount => ({ asset: { policyId: "", assetName: "" }, amount });

function vendorPayments(a: Account, n: number, tokens: number, settle: boolean): Payment[] {
  const carried = a.tokens.slice(0, tokens);
  const held = Object.fromEntries(
    carried.map(({ policyId, assetName }) => [policyId + assetName, TOKEN_AMOUNT]),
  );
  const value = { lovelace: 2n * ONE_ADA, ...held };
  const usual =
    carried.length > 0 ? minCoin(output({ address: a.payee, value }), a.params) : value.lovelace;
  return Array.from({ length: n }, (_, k): Payment => {
    const lovelace = k === 0 && settle ? SETTLING_PAYMENT : usual;
    return {
      kind: "vendor",
      address: a.payee,
      assets: [ada(lovelace), ...carried.map((asset) => ({ asset, amount: TOKEN_AMOUNT }))],
    };
  });
}

function vestings(a: Account, n: number, now: number, settle: boolean): Payment[] {
  const startTime = now + 600_000;
  const endTime = startTime + 10 * DAY;
  return Array.from({ length: n }, (_, k): Payment => {
    const lovelace = k === 0 && settle ? SETTLING_PAYMENT : 3n * ONE_ADA;
    const assets = [ada(lovelace), { asset: a.tokens[0]!, amount: TOKEN_AMOUNT }];
    return {
      kind: "payroll",
      assets,
      datum: {
        beneficiary: a.employee,
        locker: a.d.budgetParams.quorum,
        vesting: sortVestingBundle(
          assets.map(({ asset, amount }) => ({ ...asset, total: amount })),
        ),
        startTime,
        endTime,
        recoveryTime: endTime + 5 * DAY,
      },
    };
  });
}

const SCENARIOS: Scenario[] = [
  {
    id: "M1",
    title: "ADA payments, the same Pay as M5 on this policy",
    count: MAX_VENDOR_PAYMENTS,
    payments: (a, n) => vendorPayments(a, n, 0, false),
  },
  {
    id: "M2",
    title: "token payments with their minimum ADA",
    count: MAX_VENDOR_PAYMENTS,
    payments: (a, n) => vendorPayments(a, n, 1, false),
  },
  {
    id: "M3",
    title: "payroll vestings of ADA and a token",
    count: MAX_PAYROLL_VESTINGS,
    payments: (a, n, now) => vestings(a, n, now, false),
  },
  {
    id: "M4",
    title: "ADA payments with a settlement",
    count: MAX_VENDOR_PAYMENTS,
    payments: (a, n) => vendorPayments(a, n, 0, true),
  },
  {
    id: "W1",
    title: "token payments with a settlement",
    count: MAX_VENDOR_PAYMENTS,
    payments: (a, n) => vendorPayments(a, n, 1, true),
  },
  {
    id: "W2",
    title: "payroll vestings with a settlement",
    count: MAX_PAYROLL_VESTINGS,
    payments: (a, n, now) => vestings(a, n, now, true),
  },
  {
    id: "W3",
    title: "payments of three tokens with a settlement",
    count: W3_COUNT_FOUND_ON_DEVNET,
    payments: (a, n) => vendorPayments(a, n, W3_TOKENS, true),
  },
];

const total = (actions: { budget: { mem: number; steps: number } }[]): Units =>
  actions.reduce(
    (sum, { budget }) => ({
      mem: sum.mem + BigInt(budget.mem),
      steps: sum.steps + BigInt(budget.steps),
    }),
    { mem: 0n, steps: 0n },
  );

const sharesOf = (size: number, units: Units, limits: Limits) => ({
  size: size / limits.size,
  mem: Number(units.mem) / Number(limits.mem),
  steps: Number(units.steps) / Number(limits.steps),
});

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

function devnetCostModels(dir: string): number[][] {
  const read = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf-8"));
  const alonzo = read("alonzo-genesis.json").costModels as Record<
    string,
    number[] | Record<string, number> | undefined
  >;
  const listed = (model: number[] | Record<string, number> | undefined) =>
    model === undefined ? [] : Array.isArray(model) ? model : Object.values(model);
  return [
    listed(alonzo.PlutusV1),
    listed(alonzo.PlutusV2),
    read("conway-genesis.json").plutusV3CostModel,
  ];
}

function report(label: string, data: unknown) {
  const text = JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  console.log(`MEASURE ${label} ${text}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      account: { type: "string" },
      "collateral-from": { type: "string" },
      "devnet-genesis": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  const accountPath = values.account;
  const collateralFrom = values["collateral-from"];
  if (values.help === true || accountPath === undefined || collateralFrom === undefined) {
    console.log(`Usage: ${USAGE}`);
    process.exit(values.help === true ? 0 : 1);
  }
  const loaded = loadEnv({ signing: false });
  if (!loaded.ok) {
    throw new Error(`Set ${loaded.missing.join(" and ")} to reach the chain (see .env.example)`);
  }
  const { env } = loaded;
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  const d = loadDeployment(accountPath);
  if (d === null) throw new Error(`No account file at ${accountPath}`);

  const collateral = pickCollateral(await provider.fetchAddressUTxOs(collateralFrom));
  const payer = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    key: { type: "address", address: collateralFrom },
  });
  const ctx: TxContext = { provider, network, payer };
  const { params } = await new TxBuilder({ network, provider }).chain();
  const node: Limits = {
    size: Number(params.maxTxSize),
    mem: BigInt(params.maxTxExMem),
    steps: BigInt(params.maxTxExSteps),
  };
  const builders: Limits = {
    size: NETWORK_LIMITS.maxTxSize,
    mem: NETWORK_LIMITS.maxTxMem,
    steps: NETWORK_LIMITS.maxTxSteps,
  };
  report("limits", { network: env.network, node, builders });

  const now = await chainTime(provider);
  const { config, state } = await readAccount(ctx, d, now);
  report("account", {
    wallet: d.wallet.address,
    payees: config.payees.length,
    employees: config.payroll.employees.length,
    funders: config.funders.length,
    budgets: config.budgets.length,
    thresholds: d.budgetParams.settleThresholds.length,
    state,
  });
  const tokens = config.budgets.map(({ asset }) => asset).filter(({ policyId }) => policyId !== "");
  const lacking = [
    tokens.length < W3_TOKENS && `${W3_TOKENS} budgeted tokens, and it budgets ${tokens.length}`,
    config.payees.length === 0 && "a payee",
    config.payroll.employees.length === 0 && "an employee",
  ].filter((what): what is string => what !== false);
  if (lacking.length > 0) {
    throw new Error(
      `The scenarios of spec/measurements.md need a policy with ${lacking.join(", ")}: ` +
        "measure an account whose policy has them",
    );
  }
  const account: Account = {
    d,
    payee: config.payees[config.payees.length - 1]!,
    employee: config.payroll.employees[config.payroll.employees.length - 1]!,
    tokens,
    params,
  };
  const devnetGenesis = values["devnet-genesis"];
  const devnet =
    devnetGenesis === undefined
      ? undefined
      : new OfflineEvaluator(provider, env.network, undefined, devnetCostModels(devnetGenesis));

  const over: string[] = [];
  const rows: string[] = [];
  for (const scenario of SCENARIOS) {
    const payments = scenario.payments(account, scenario.count, now);
    const tx = await buildPay(ctx, d, payments, { collateral, now, limits: UNLIMITED });
    const evaluated = total(await provider.evaluateTx(tx.unsignedTx));
    const onDevnet = devnet && total(await devnet.evaluateTx(tx.unsignedTx));
    const ofBuilders = sharesOf(tx.size, evaluated, builders);
    report(scenario.id, {
      title: scenario.title,
      n: scenario.count,
      bytes: tx.size,
      fee: tx.fee,
      node: evaluated,
      mesh: tx.exUnits,
      onDevnetCostModels: onDevnet,
      ofBuilderLimits: ofBuilders,
      ofNodeLimits: sharesOf(tx.size, evaluated, node),
    });
    for (const [limit, share] of Object.entries(ofBuilders)) {
      if (share > HEADROOM) over.push(`${scenario.id}: ${percent(share)} of the ${limit} limit`);
    }
    const sameAsMesh = evaluated.mem === tx.exUnits.mem && evaluated.steps === tx.exUnits.steps;
    rows.push(
      [
        scenario.id,
        scenario.count,
        `${tx.size} (${percent(ofBuilders.size)})`,
        `${evaluated.mem} (${percent(ofBuilders.mem)})`,
        `${evaluated.steps} (${percent(ofBuilders.steps)})`,
        sameAsMesh ? "equal" : `${tx.exUnits.mem} / ${tx.exUnits.steps}`,
        onDevnet === undefined ? "-" : `${onDevnet.mem} / ${onDevnet.steps}`,
      ].join(" | "),
    );
  }

  const w3 = SCENARIOS.find(({ id }) => id === "W3")!;
  const refused = await buildPay(ctx, d, w3.payments(account, MAX_VENDOR_PAYMENTS, now), {
    collateral,
    now,
  }).then(
    () => undefined,
    (error: unknown) => {
      if (error instanceof PayLimitError) return error;
      throw error;
    },
  );
  report("W3 at the pinned count", {
    n: MAX_VENDOR_PAYMENTS,
    refused: refused === undefined ? "it built" : { bound: refused.bound, share: refused.share },
  });
  if (refused === undefined) {
    over.push(`W3 at ${MAX_VENDOR_PAYMENTS} payments was not refused by the check`);
  }

  console.log("");
  console.log("| Scenario | Payments | Bytes | Memory | Steps | Mesh | Devnet cost models |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of rows) console.log(`| ${row} |`);
  if (over.length > 0) {
    console.error(`\nOver ${percent(HEADROOM)}: ${over.join("; ")}`);
    process.exit(2);
  }
}

main().catch((error: unknown) => {
  console.error(redactSecrets(describeError(error), [process.env.DEMETER_API_KEY ?? ""]));
  process.exit(1);
});
