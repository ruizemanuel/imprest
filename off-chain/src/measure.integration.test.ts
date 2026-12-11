import {
  applyParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  sortVestingBundle,
} from "@contracts-library/meshjs";
import {
  CachedFetcher,
  core,
  type MeshWallet,
  minCoin,
  mint,
  type NativeScript,
  output,
  type PlutusScript,
  type Protocol,
  resolveNativeScriptHash,
  TxBuilder,
  type UTxO,
  type YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  type AccountDeployment,
  buildPay,
  createAccountTxs,
  type CreateAccountInput,
  planAccount,
} from "./account.js";
import type { Payment } from "./accounting.js";
import { chainTime, rewardBalance, type TxContext } from "./chain.js";
import {
  type AssetAmount,
  type AssetClass,
  type PolicyConfig,
  policyConfigToData,
} from "./data.js";
import {
  MAX_EMPLOYEES,
  MAX_PAYEES,
  MAX_PAYROLL_VESTINGS,
  MAX_VENDOR_PAYMENTS,
  NETWORK_LIMITS,
  type PayLimits,
  withHeadroom,
} from "./limits.js";
import { waitUntil } from "./node.js";
import {
  QUORUM_AUTHORIZER,
  type Quorum,
  quorumCredential,
  quorumRewardAddress,
  quorumWitnessParts,
  signInTurn,
} from "./quorum.js";
import {
  canRunDevnet,
  devnetNetwork,
  devnetPayTime,
  devnetProvider,
  freshWallet,
  signAndSubmit,
  waitTx,
} from "./testing/devnet.js";
import { ADA, keyAddress, keyHash } from "./testing/fixture.js";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;
const TOKEN_NAME = "54455354";
const TOKEN_SUPPLY = 1_000_000_000_000n;
const UNLIMITED: PayLimits = { vendorPayments: Infinity, payrollVestings: Infinity };
const SEARCH_CEILING = 512;

type Usage = { size: number; mem: bigint; steps: bigint };
type Probe = (Usage & { n: number }) | { n: number; error: string };

const HEADROOM_LIMITS: Usage = {
  size: withHeadroom(NETWORK_LIMITS.maxTxSize),
  mem: withHeadroom(NETWORK_LIMITS.maxTxMem),
  steps: withHeadroom(NETWORK_LIMITS.maxTxSteps),
};

const fits = (u: Usage) =>
  u.size <= HEADROOM_LIMITS.size &&
  u.mem <= HEADROOM_LIMITS.mem &&
  u.steps <= HEADROOM_LIMITS.steps;

function shares(u: Usage): Record<keyof Usage, number> {
  return {
    size: u.size / NETWORK_LIMITS.maxTxSize,
    mem: Number(u.mem) / Number(NETWORK_LIMITS.maxTxMem),
    steps: Number(u.steps) / Number(NETWORK_LIMITS.maxTxSteps),
  };
}

function binding(u: Usage): keyof Usage {
  const s = shares(u);
  return (Object.keys(s) as (keyof Usage)[]).reduce((a, b) => (s[b] > s[a] ? b : a));
}

function report(label: string, data: unknown) {
  const text = JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  console.log(`MEASURE ${label} ${text}`);
}

const described = (u: Usage) => ({ ...u, shares: shares(u), binds: binding(u) });

async function search(probe: (n: number) => Promise<Probe>) {
  const seen = new Map<number, Probe>();
  const at = async (n: number) => {
    if (!seen.has(n)) seen.set(n, await probe(n));
    return seen.get(n)!;
  };
  const fitsAt = async (n: number) => {
    const found = await at(n);
    return !("error" in found) && fits(found);
  };
  const first = await at(1);
  if ("error" in first) throw new Error(`One payment does not build: ${first.error}`);
  if (!fits(first)) throw new Error(`BLOCKED: one payment takes more than the headroom allows`);
  let low = 1;
  let high = 0;
  for (let n = 2; high === 0; n *= 2) {
    if (n > SEARCH_CEILING) throw new Error(`${SEARCH_CEILING} payments still fit`);
    if (await fitsAt(n)) low = n;
    else high = n;
  }
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await fitsAt(middle)) low = middle;
    else high = middle;
  }
  return { n: low, atN: (await at(low)) as Usage & { n: number }, next: await at(low + 1) };
}

// Yaci evaluates through Ogmios, so this is the node's own figure. Mesh's evaluateTx
// cannot parse the `withdraw` entries of the answer.
async function nodeUnits(txHex: string): Promise<{ mem: bigint; steps: bigint }> {
  const base = (process.env.INDEXER_URL ?? "").trim().replace(/\/?$/, "/");
  const response = await fetch(`${base}utils/txs/evaluate`, {
    method: "POST",
    headers: { "Content-Type": "application/cbor" },
    body: txHex,
  });
  const body = (await response.json()) as {
    result?: { EvaluationResult?: Record<string, { memory: number; steps: number }> };
  };
  const evaluation = body.result?.EvaluationResult;
  if (evaluation === undefined) {
    throw new Error(`The node did not evaluate: ${JSON.stringify(body)}`);
  }
  return Object.values(evaluation).reduce(
    (total, { memory, steps }) => ({
      mem: total.mem + BigInt(memory),
      steps: total.steps + BigInt(steps),
    }),
    { mem: 0n, steps: 0n },
  );
}

function declaredUnits(txHex: string): { mem: bigint; steps: bigint } {
  const redeemers = core.deserializeTx(txHex).witnessSet().redeemers();
  let mem = 0n;
  let steps = 0n;
  for (const redeemer of redeemers?.values() ?? []) {
    mem += BigInt(redeemer.exUnits().mem());
    steps += BigInt(redeemer.exUnits().steps());
  }
  return { mem, steps };
}

type Figures = { label: string; bytes: number; fee: bigint; mem: bigint; steps: bigint };

type Fixture = {
  ctx: TxContext;
  d: AccountDeployment;
  config: PolicyConfig;
  payees: string[];
  employees: { kind: "key"; hash: string }[];
  token: AssetClass;
  payer: { wallet: MeshWallet; address: string };
  creation: Figures[];
};

const SPECS = {
  base: { payees: 20, employees: 0 },
  payroll: { payees: 20, employees: 20 },
  wide: { payees: MAX_PAYEES, employees: MAX_EMPLOYEES },
} as const;

type FixtureName = keyof typeof SPECS;

const WIDE = `${MAX_PAYEES} payees and ${MAX_EMPLOYEES} employees`;

type Scenario = {
  id: string;
  title: string;
  fixture: FixtureName;
  limit: "vendor" | "payroll";
  payments: (fx: Fixture, n: number, now: number) => Payment[];
};

(canRunDevnet ? describe : describe.skip)("the worst-case Pay on a Yaci devnet", () => {
  let provider: YaciProvider;
  let params: Protocol;
  let network: TxContext["network"];
  let hot: { wallet: MeshWallet; address: string; keyHash: string };
  let members: MeshWallet[];
  let quorum: Quorum;
  let collateral: UTxO;
  const fixtures = {} as Record<FixtureName, Fixture>;

  async function submit(signedTx: string): Promise<string> {
    const txHash = await provider.submitTx(signedTx);
    await waitTx(provider, txHash);
    CachedFetcher.wrap(provider).clearVolatile();
    return txHash;
  }

  function signersOf(txHex: string, payer: MeshWallet): MeshWallet[] {
    const scripts = core.deserializeTx(txHex).witnessSet().nativeScripts();
    return (scripts?.values().length ?? 0) > 0 ? [payer, members[0]!, members[1]!] : [payer];
  }

  async function figuresOf(label: string, signedTx: string): Promise<Figures> {
    const tx = core.deserializeTx(signedTx);
    const scripted = tx.witnessSet().redeemers() !== undefined;
    const units = scripted ? await nodeUnits(signedTx) : { mem: 0n, steps: 0n };
    return { label, bytes: signedTx.length / 2, fee: BigInt(tx.body().fee()), ...units };
  }

  async function mintTo(address: string, lovelace: bigint): Promise<AssetClass> {
    const minter = await freshWallet(provider, [String(lovelace / ONE_ADA + 100n)]);
    const script: NativeScript = { type: "sig", keyHash: minter.keyHash };
    const policyId = resolveNativeScriptHash(script);
    const built = await new TxBuilder({ network, provider }).build(
      [
        mint.native({ script, assets: { [TOKEN_NAME]: TOKEN_SUPPLY } }),
        output({ address, value: { lovelace, [policyId + TOKEN_NAME]: TOKEN_SUPPLY } }),
      ],
      { payer: minter.wallet },
    );
    await waitTx(provider, await signAndSubmit(built));
    return { policyId, assetName: TOKEN_NAME };
  }

  function policyOf(
    payees: number,
    employees: number,
    token?: AssetClass,
  ): { config: PolicyConfig; payees: string[]; employees: Fixture["employees"] } {
    const payeeAddresses = Array.from({ length: payees }, (_, k) => keyAddress(k));
    const employeeCredentials = Array.from({ length: employees }, (_, k) => ({
      kind: "key" as const,
      hash: keyHash("employee", k),
    }));
    return {
      payees: payeeAddresses,
      employees: employeeCredentials,
      config: {
        budgets: [
          { asset: ADA, amount: 100_000n * ONE_ADA },
          ...(token === undefined ? [] : [{ asset: token, amount: 10n ** 15n }]),
        ],
        payees: payeeAddresses,
        payroll: {
          employees: employeeCredentials,
          minDuration: DAY,
          maxDuration: 31 * DAY,
          startMargin: 3_600_000,
          recoveryGrace: 30 * DAY,
        },
        maxTxFee: 5n * ONE_ADA,
        funders: [],
      },
    };
  }

  function accountOf(
    config: PolicyConfig,
    funds: AssetAmount[],
    thresholds: AssetAmount[],
  ): CreateAccountInput {
    return {
      quorum,
      hotKey: hot.keyHash,
      config,
      interval: DAY,
      feeBps: 20,
      feeAddress: keyAddress(9_999),
      settleThresholds: thresholds,
      settleMinLovelace: 2n * ONE_ADA,
      initialFunds: funds,
    };
  }

  async function createFixture(name: FixtureName): Promise<Fixture> {
    const spec = SPECS[name];
    const payer = await freshWallet(provider, ["10", "10", "10", "10", "10"]);
    const token = await mintTo(payer.address, 4_000n * ONE_ADA);
    const ctx: TxContext = { provider, network, payer: payer.wallet };
    const { config, payees, employees } = policyOf(spec.payees, spec.employees, token);
    const input = accountOf(
      config,
      [
        { asset: ADA, amount: 3_000n * ONE_ADA },
        { asset: token, amount: TOKEN_SUPPLY },
      ],
      [
        { asset: ADA, amount: ONE_ADA },
        { asset: token, amount: 1_000_000_000n },
      ],
    );

    const d = await planAccount(ctx, input);
    const txs = await createAccountTxs(ctx, d, input);
    const labels = ["publication A", "publication B", "registration", "launch", "mint"];
    const creation: Figures[] = [];
    for (const [k, tx] of txs.entries()) {
      const label = k >= txs.length - 2 ? labels[labels.length - (txs.length - k)]! : labels[k]!;
      const signed = await signInTurn(tx, signersOf(tx, payer.wallet));
      creation.push(await figuresOf(label, signed));
      await submit(signed);
    }
    report(`creation ${name}`, creation);
    return { ctx, d, config, payees, employees, token, payer, creation };
  }

  beforeAll(async () => {
    provider = devnetProvider();
    network = await devnetNetwork(provider);
    params = await provider.fetchProtocolParameters();
    hot = await freshWallet(provider, ["20"]);
    const signers = [];
    for (let i = 0; i < 3; i++) signers.push(await freshWallet(provider, []));
    members = signers.map((s) => s.wallet);
    quorum = { members: signers.map((s) => s.keyHash), threshold: 2 };
    [collateral] = await provider.fetchAddressUTxOs(hot.address);
    for (const name of Object.keys(SPECS) as FixtureName[]) {
      fixtures[name] = await createFixture(name);
    }
  }, 1_800_000);

  const ada = (lovelace: bigint): AssetAmount[] => [{ asset: ADA, amount: lovelace }];

  function vendorPayments(fx: Fixture, n: number, extra: { token?: boolean; settle?: boolean }) {
    const address = fx.payees[fx.payees.length - 1]!;
    const unit = fx.token.policyId + fx.token.assetName;
    const tokenAmount = 1_000n;
    const minAda = minCoin(
      output({ address, value: { lovelace: 2n * ONE_ADA, [unit]: tokenAmount } }),
      params,
    );
    return Array.from({ length: n }, (_, k): Payment => {
      const lovelace =
        k === 0 && extra.settle ? 600n * ONE_ADA : extra.token ? minAda : 2n * ONE_ADA;
      const assets = extra.token
        ? [...ada(lovelace), { asset: fx.token, amount: tokenAmount }]
        : ada(lovelace);
      return { kind: "vendor", address, assets };
    });
  }

  function vestings(fx: Fixture, n: number, now: number, settle: boolean): Payment[] {
    const beneficiary = fx.employees[fx.employees.length - 1]!;
    const startTime = now + 600_000;
    const endTime = startTime + 10 * DAY;
    return Array.from({ length: n }, (_, k): Payment => {
      const lovelace = k === 0 && settle ? 600n * ONE_ADA : 3n * ONE_ADA;
      const assets: AssetAmount[] = [...ada(lovelace), { asset: fx.token, amount: 1_000n }];
      return {
        kind: "payroll",
        assets,
        datum: {
          beneficiary,
          locker: fx.d.budgetParams.quorum,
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
      title: "ADA payments, 20 payees",
      fixture: "base",
      limit: "vendor",
      payments: (fx, n) => vendorPayments(fx, n, {}),
    },
    {
      id: "M2",
      title: "token payments with their minimum ADA, 20 payees",
      fixture: "base",
      limit: "vendor",
      payments: (fx, n) => vendorPayments(fx, n, { token: true }),
    },
    {
      id: "M3",
      title: "payroll vestings of ADA and a token, 20 payees and 20 employees",
      fixture: "payroll",
      limit: "payroll",
      payments: (fx, n, now) => vestings(fx, n, now, false),
    },
    {
      id: "M4",
      title: "ADA payments with a settlement, 20 payees",
      fixture: "base",
      limit: "vendor",
      payments: (fx, n) => vendorPayments(fx, n, { settle: true }),
    },
    {
      id: "M5",
      title: `ADA payments, ${WIDE}`,
      fixture: "wide",
      limit: "vendor",
      payments: (fx, n) => vendorPayments(fx, n, {}),
    },
    {
      id: "W1",
      title: `token payments with a settlement, ${WIDE}`,
      fixture: "wide",
      limit: "vendor",
      payments: (fx, n) => vendorPayments(fx, n, { token: true, settle: true }),
    },
    {
      id: "W2",
      title: `payroll vestings with a settlement, ${WIDE}`,
      fixture: "wide",
      limit: "payroll",
      payments: (fx, n, now) => vestings(fx, n, now, true),
    },
  ];

  const found = new Map<string, Awaited<ReturnType<typeof search>>>();

  async function probeAt(scenario: Scenario, n: number, now: number): Promise<Probe> {
    const fx = fixtures[scenario.fixture];
    try {
      const tx = await buildPay(fx.ctx, fx.d, scenario.payments(fx, n, now), {
        collateral,
        now,
        limits: UNLIMITED,
      });
      return { n, size: tx.size, mem: tx.exUnits.mem, steps: tx.exUnits.steps };
    } catch (error) {
      return { n, error: error instanceof Error ? error.message : String(error) };
    }
  }

  for (const scenario of SCENARIOS) {
    it(`${scenario.id}: the most payments within the headroom, ${scenario.title}`, async () => {
      const now = await devnetPayTime(provider, DAY);
      const result = await search((n) => probeAt(scenario, n, now));
      found.set(scenario.id, result);
      report(scenario.id, {
        title: scenario.title,
        n: result.n,
        atN: described(result.atN),
        next: "error" in result.next ? result.next : described(result.next),
      });
      const pinned = scenario.limit === "vendor" ? MAX_VENDOR_PAYMENTS : MAX_PAYROLL_VESTINGS;
      expect(pinned).toBeLessThanOrEqual(result.n);
    }, 900_000);
  }

  it("the node accepts the largest Pay of each scenario with the units Mesh declared", async () => {
    for (const scenario of SCENARIOS) {
      const result = found.get(scenario.id);
      if (result === undefined) throw new Error(`${scenario.id} was not measured`);
      const fx = fixtures[scenario.fixture];
      const now = await devnetPayTime(provider, DAY);
      const payments = scenario.payments(fx, result.n, now);
      const tx = await buildPay(fx.ctx, fx.d, payments, { collateral, now, limits: UNLIMITED });
      const node = await nodeUnits(tx.unsignedTx);
      const signed = await signInTurn(tx.unsignedTx, [hot.wallet]);
      const txHash = await submit(signed);
      const outputs = await provider.fetchUTxOs(txHash);
      report(`${scenario.id} on the node`, {
        n: result.n,
        txHash,
        bytes: signed.length / 2,
        size: tx.size,
        fee: tx.fee,
        mesh: tx.exUnits,
        node,
        outputs: outputs.length,
      });
      expect(outputs.length).toBeGreaterThanOrEqual(result.n + 1);
      expect(node.mem).toBeLessThanOrEqual(tx.exUnits.mem);
      expect(node.steps).toBeLessThanOrEqual(tx.exUnits.steps);
    }
  }, 900_000);

  it("keeps a mix whose shares of both limits add up to one within the headroom", async () => {
    const fx = fixtures.wide;
    const now = await devnetPayTime(provider, DAY);
    const vendorCount = Math.floor((MAX_VENDOR_PAYMENTS * 2) / 3);
    const vestingCount = Math.floor(MAX_PAYROLL_VESTINGS / 3);
    const payments = [
      ...vendorPayments(fx, vendorCount, { token: true, settle: true }),
      ...vestings(fx, vestingCount, now, false),
    ];
    const tx = await buildPay(fx.ctx, fx.d, payments, { collateral, now });
    const used = { size: tx.size, ...tx.exUnits };
    report("mix", { vendors: vendorCount, vestings: vestingCount, ...described(used) });
    expect(fits(used)).toBe(true);
  }, 300_000);

  it("creates, proposes and applies the largest policy within the headroom", async () => {
    const fx = fixtures.wide;
    const launch = fx.creation.find(({ label }) => label === "launch")!;
    const launched = { size: launch.bytes, mem: launch.mem, steps: launch.steps };
    report("launch of the largest policy", described(launched));
    expect(fits(launched)).toBe(true);

    const policyId = fx.d.policySettings.scriptHash;
    const settingsAddress = core.scriptHashToBech32(policyId, undefined, 0);
    const [reference] = await provider.fetchUTxOs(
      fx.d.refs.policySettings!.txHash,
      fx.d.refs.policySettings!.outputIndex,
    );
    const script = { reference } as unknown as PlutusScript;
    const auth = quorumCredential(quorum);
    const rewards = await rewardBalance(fx.ctx, quorumRewardAddress(quorum, 0));
    const current = policyConfigToData(fx.config);
    const signers = [fx.payer.wallet, members[0]!, members[1]!];

    const settingsUnit = policyId + SETTINGS_TOKEN_NAME;

    async function propose(next: PolicyConfig) {
      const [settings] = await provider.fetchAddressUTxOs(settingsAddress, settingsUnit);
      const timing = { validFrom: await chainTime(provider), applyDelay: 0, ttlMs: 15_000 };
      const built = await new TxBuilder({ network, provider }).build(
        [
          proposeParts({
            script,
            settingsUtxo: settings!,
            datum: { current, next: null, nextApply: null },
            newValue: policyConfigToData(next),
            proposeAuth: auth,
            authorizer: QUORUM_AUTHORIZER,
            ...timing,
          }),
          quorumWitnessParts(quorum, 0, rewards),
        ],
        { payer: fx.payer.wallet },
      );
      const signed = await signInTurn(built.tx, signers);
      return { built, signed, nextApply: proposalTiming(timing).nextApply };
    }

    const changed = { ...fx.config, maxTxFee: 4n * ONE_ADA };
    const proposal = await propose(changed);
    const proposed = { size: proposal.signed.length / 2, ...proposal.built.exUnits };
    const node = await nodeUnits(proposal.signed);
    report("propose", { ...described(proposed), node });
    expect(fits(proposed)).toBe(true);
    await submit(proposal.signed);

    await waitUntil(provider, proposal.nextApply);
    const [pending] = await provider.fetchAddressUTxOs(settingsAddress, settingsUnit);
    const applying = await new TxBuilder({ network, provider }).build(
      [
        applyParts({
          script,
          settingsUtxo: pending!,
          datum: { current, next: policyConfigToData(changed), nextApply: proposal.nextApply },
          validFrom: await chainTime(provider),
          applyAuth: auth,
          authorizer: QUORUM_AUTHORIZER,
        }),
        quorumWitnessParts(quorum, 0, rewards),
      ],
      { payer: fx.payer.wallet },
    );
    const signedApply = await signInTurn(applying.tx, signers);
    const applied = { size: signedApply.length / 2, ...applying.exUnits };
    report("apply", { ...described(applied), node: await nodeUnits(signedApply) });
    expect(fits(applied)).toBe(true);
    await submit(signedApply);
  }, 600_000);

  it("scales the launch of a policy with its payees and employees", async () => {
    const probe = await freshWallet(provider, ["10", "10", "10", "10", "10", "6000"]);
    const ctx: TxContext = { provider, network, payer: probe.wallet };
    const grid: [number, number][] = [
      [MAX_PAYEES - 10, MAX_EMPLOYEES],
      [MAX_PAYEES, MAX_EMPLOYEES],
      [MAX_PAYEES + 10, MAX_EMPLOYEES],
      [MAX_PAYEES + 20, MAX_EMPLOYEES],
      [MAX_PAYEES, MAX_EMPLOYEES + 10],
      [MAX_PAYEES, MAX_EMPLOYEES + 20],
    ];
    for (const [payees, employees] of grid) {
      const { config } = policyOf(Math.max(payees, 1), employees);
      const input = accountOf(
        { ...config, payees: config.payees.slice(0, payees) },
        ada(100n * ONE_ADA),
        [{ asset: ADA, amount: ONE_ADA }],
      );
      try {
        const d = await planAccount(ctx, input, {
          limits: { payees: Infinity, employees: Infinity },
        });
        const txs = await createAccountTxs(ctx, d, input);
        const launch = txs[txs.length - 2]!;
        const used = {
          size: (await signInTurn(launch, [probe.wallet, members[0]!, members[1]!])).length / 2,
          ...declaredUnits(launch),
        };
        report("launch scaling", { payees, employees, ...described(used) });
        if (payees === MAX_PAYEES && employees === MAX_EMPLOYEES) expect(fits(used)).toBe(true);
      } catch (error) {
        report("launch scaling", {
          payees,
          employees,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }, 600_000);
});
