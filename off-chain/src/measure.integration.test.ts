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
  HEADROOM,
  MAX_BUDGETS,
  MAX_EMPLOYEES,
  MAX_FUNDERS,
  MAX_PAYEES,
  MAX_PAYROLL_VESTINGS,
  MAX_SETTLE_THRESHOLDS,
  MAX_VENDOR_PAYMENTS,
  MaxTxFeeError,
  NETWORK_LIMITS,
  type PayLimits,
  PayLimitError,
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
const TOKEN_SUPPLY = 1_000_000_000_000n;
const UNLIMITED: PayLimits = {
  vendorPayments: Infinity,
  payrollVestings: Infinity,
  headroom: Infinity,
};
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

const SHORT_NAME = "54455354";
const longName = (k: number) => k.toString(16).padStart(2, "0") + "ab".repeat(31);

type Figures = { label: string; bytes: number; fee: bigint; mem: bigint; steps: bigint };

type Fixture = {
  ctx: TxContext;
  d: AccountDeployment;
  config: PolicyConfig;
  payees: string[];
  employees: { kind: "key"; hash: string }[];
  tokens: AssetClass[];
  payer: { wallet: MeshWallet; address: string };
  creation: Figures[];
};

type Spec = {
  payees: number;
  employees: number;
  funders: number;
  tokens: number;
  long: boolean;
  maxTxFee?: bigint;
};

const SPECS = {
  base: { payees: 20, employees: 0, funders: 0, tokens: 1, long: false },
  payroll: { payees: 20, employees: 20, funders: 0, tokens: 1, long: false },
  wide: { payees: MAX_PAYEES, employees: MAX_EMPLOYEES, funders: MAX_FUNDERS, tokens: 1, long: false },
  corner: {
    payees: MAX_PAYEES,
    employees: MAX_EMPLOYEES,
    funders: MAX_FUNDERS,
    tokens: MAX_BUDGETS - 1,
    long: true,
  },
  tight: { payees: 20, employees: 0, funders: 0, tokens: 1, long: false, maxTxFee: ONE_ADA },
} as const satisfies Record<string, Spec>;

type FixtureName = keyof typeof SPECS;

const WIDE = `${MAX_PAYEES} payees and ${MAX_EMPLOYEES} employees`;
const CORNER = `${WIDE}, ${MAX_FUNDERS} funders, ${MAX_BUDGETS} budgets and ${MAX_SETTLE_THRESHOLDS} thresholds`;

type Scenario = {
  id: string;
  title: string;
  fixture: FixtureName;
  pinned: number | undefined;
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

  async function mintTo(address: string, lovelace: bigint, names: string[]): Promise<AssetClass[]> {
    const minter = await freshWallet(provider, [String(lovelace / ONE_ADA + 100n)]);
    const script: NativeScript = { type: "sig", keyHash: minter.keyHash };
    const policyId = resolveNativeScriptHash(script);
    const supply = Object.fromEntries(names.map((name) => [name, TOKEN_SUPPLY]));
    const built = await new TxBuilder({ network, provider }).build(
      [
        mint.native({ script, assets: supply }),
        output({
          address,
          value: {
            lovelace,
            ...Object.fromEntries(names.map((name) => [policyId + name, TOKEN_SUPPLY])),
          },
        }),
      ],
      { payer: minter.wallet },
    );
    await waitTx(provider, await signAndSubmit(built));
    return names.map((assetName) => ({ policyId, assetName }));
  }

  function policyOf(
    payees: number,
    employees: number,
    funders: number,
    tokens: AssetClass[],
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
          ...tokens.map((asset) => ({ asset, amount: 10n ** 15n })),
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
        funders: Array.from({ length: funders }, (_, k) => keyHash("funder", k)),
      },
    };
  }

  function accountOf(
    config: PolicyConfig,
    funds: AssetAmount[],
    thresholds: AssetAmount[],
    settleMinLovelace = 2n * ONE_ADA,
  ): CreateAccountInput {
    return {
      quorum,
      hotKey: hot.keyHash,
      config,
      interval: DAY,
      feeBps: 20,
      feeAddress: keyAddress(9_999),
      settleThresholds: thresholds,
      settleMinLovelace,
      initialFunds: funds,
    };
  }

  async function createFixture(name: FixtureName): Promise<Fixture> {
    const spec: Spec = SPECS[name];
    const payer = await freshWallet(provider, ["10", "10", "10", "10", "10"]);
    const names = Array.from({ length: spec.tokens }, (_, k) =>
      spec.long ? longName(k) : SHORT_NAME,
    );
    const tokens = await mintTo(payer.address, 4_000n * ONE_ADA, names);
    const ctx: TxContext = { provider, network, payer: payer.wallet };
    const { config: policy, payees, employees } = policyOf(
      spec.payees,
      spec.employees,
      spec.funders,
      tokens,
    );
    const config = spec.maxTxFee === undefined ? policy : { ...policy, maxTxFee: spec.maxTxFee };
    const input = accountOf(
      config,
      [
        { asset: ADA, amount: 3_000n * ONE_ADA },
        ...tokens.map((asset) => ({ asset, amount: TOKEN_SUPPLY })),
      ],
      [
        { asset: ADA, amount: ONE_ADA },
        ...tokens.map((asset) => ({ asset, amount: 1_000_000_000n })),
      ],
      spec.tokens > 1 ? 3n * ONE_ADA : 2n * ONE_ADA,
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
    return { ctx, d, config, payees, employees, tokens, payer, creation };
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

  function vendorPayment(fx: Fixture, carried: AssetClass[], lovelace?: bigint): Payment {
    const address = fx.payees[fx.payees.length - 1]!;
    const tokenAmount = 1_000n;
    const held = Object.fromEntries(
      carried.map(({ policyId, assetName }) => [policyId + assetName, tokenAmount]),
    );
    const minAda = minCoin(output({ address, value: { lovelace: 2n * ONE_ADA, ...held } }), params);
    return {
      kind: "vendor",
      address,
      assets: [
        ...ada(lovelace ?? (carried.length > 0 ? minAda : 2n * ONE_ADA)),
        ...carried.map((asset) => ({ asset, amount: tokenAmount })),
      ],
    };
  }

  function vendorPayments(fx: Fixture, n: number, tokens: number, settle: boolean): Payment[] {
    const carried = fx.tokens.slice(0, tokens);
    return Array.from({ length: n }, (_, k) =>
      vendorPayment(fx, carried, k === 0 && settle ? 600n * ONE_ADA : undefined),
    );
  }

  function vestings(fx: Fixture, n: number, now: number, settle: boolean): Payment[] {
    const beneficiary = fx.employees[fx.employees.length - 1]!;
    const startTime = now + 600_000;
    const endTime = startTime + 10 * DAY;
    return Array.from({ length: n }, (_, k): Payment => {
      const lovelace = k === 0 && settle ? 600n * ONE_ADA : 3n * ONE_ADA;
      const assets: AssetAmount[] = [...ada(lovelace), { asset: fx.tokens[0]!, amount: 1_000n }];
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
      pinned: MAX_VENDOR_PAYMENTS,
      payments: (fx, n) => vendorPayments(fx, n, 0, false),
    },
    {
      id: "M2",
      title: "token payments with their minimum ADA, 20 payees",
      fixture: "base",
      pinned: MAX_VENDOR_PAYMENTS,
      payments: (fx, n) => vendorPayments(fx, n, 1, false),
    },
    {
      id: "M3",
      title: "payroll vestings of ADA and a token, 20 payees and 20 employees",
      fixture: "payroll",
      pinned: MAX_PAYROLL_VESTINGS,
      payments: (fx, n, now) => vestings(fx, n, now, false),
    },
    {
      id: "M4",
      title: "ADA payments with a settlement, 20 payees",
      fixture: "base",
      pinned: MAX_VENDOR_PAYMENTS,
      payments: (fx, n) => vendorPayments(fx, n, 0, true),
    },
    {
      id: "M5",
      title: `ADA payments, ${WIDE}`,
      fixture: "wide",
      pinned: MAX_VENDOR_PAYMENTS,
      payments: (fx, n) => vendorPayments(fx, n, 0, false),
    },
    {
      id: "W1",
      title: `token payments with a settlement, ${WIDE}`,
      fixture: "wide",
      pinned: MAX_VENDOR_PAYMENTS,
      payments: (fx, n) => vendorPayments(fx, n, 1, true),
    },
    {
      id: "W2",
      title: `payroll vestings with a settlement, ${WIDE}`,
      fixture: "wide",
      pinned: MAX_PAYROLL_VESTINGS,
      payments: (fx, n, now) => vestings(fx, n, now, true),
    },
    {
      id: "W3",
      title: `payments of three tokens with a settlement, ${CORNER}, every token paid before`,
      fixture: "corner",
      pinned: undefined,
      payments: (fx, n) => vendorPayments(fx, n, 3, true),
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

  it("pays every token of the full policy once, so its state holds every asset", async () => {
    const fx = fixtures.corner;
    const now = await devnetPayTime(provider, DAY);
    const payments = fx.tokens.map((token) => vendorPayment(fx, [token]));
    const tx = await buildPay(fx.ctx, fx.d, payments, { collateral, now });
    await submit(await signInTurn(tx.unsignedTx, [hot.wallet]));
    report("every token paid", described({ size: tx.size, ...tx.exUnits }));
  }, 300_000);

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
    }, 900_000);
  }

  it("the node accepts the largest Pay of each scenario, and the pinned count fits the account's state", async () => {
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

      if (scenario.pinned !== undefined) {
        const pinnedNow = await devnetPayTime(provider, DAY);
        const pinned = await buildPay(
          fx.ctx,
          fx.d,
          scenario.payments(fx, scenario.pinned, pinnedNow),
          { collateral, now: pinnedNow },
        );
        const used = { size: pinned.size, ...pinned.exUnits };
        report(`${scenario.id} at the pinned count`, { n: scenario.pinned, ...described(used) });
        expect(fits(used)).toBe(true);
      }
    }
  }, 1_200_000);

  it("the transaction check refuses the pinned count of payments with three tokens each", async () => {
    const scenario = SCENARIOS.find(({ id }) => id === "W3")!;
    const result = found.get("W3");
    if (result === undefined) throw new Error("W3 was not measured");
    expect(result.n).toBeLessThan(MAX_VENDOR_PAYMENTS);

    const fx = fixtures.corner;
    const now = await devnetPayTime(provider, DAY);
    const refused = await buildPay(
      fx.ctx,
      fx.d,
      scenario.payments(fx, MAX_VENDOR_PAYMENTS, now),
      { collateral, now },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(PayLimitError);
    report("W3 at the pinned count", {
      n: MAX_VENDOR_PAYMENTS,
      bound: (refused as PayLimitError).bound,
      share: (refused as PayLimitError).share,
      message: (refused as PayLimitError).message,
    });
    expect((refused as PayLimitError).share ?? 0).toBeGreaterThan(0.8);
  }, 300_000);

  it("turns what Mesh throws for a Pay over the ledger's limits into a PayLimitError, in memory and in size", async () => {
    const fx = fixtures.corner;
    const now = await devnetPayTime(provider, DAY);
    const refusedAt = async (n: number): Promise<PayLimitError> => {
      const refused = await buildPay(fx.ctx, fx.d, vendorPayments(fx, n, fx.tokens.length, false), {
        collateral,
        now,
        limits: { vendorPayments: Infinity, payrollVestings: Infinity },
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(PayLimitError);
      const { bound, share, allowed } = refused as PayLimitError;
      report(`a Pay of ${n} payments of seven tokens`, { bound, share, allowed });
      return refused as PayLimitError;
    };

    const scripts = await refusedAt(MAX_VENDOR_PAYMENTS);
    expect(scripts.bound).toBe("memory");
    expect(scripts.share ?? 0).toBeGreaterThan(1);
    expect(scripts.allowed).toBe(HEADROOM);

    const bytes = await refusedAt(50);
    expect(bytes.bound).toBe("size");
    expect(bytes.share ?? 0).toBeGreaterThan(1);
    expect(bytes.allowed).toBe(HEADROOM);
  }, 300_000);

  it("refuses a Pay whose fee is above the maxTxFee of the policy with a MaxTxFeeError", async () => {
    const fx = fixtures.tight;
    const now = await devnetPayTime(provider, DAY);
    const payments = vendorPayments(fx, MAX_VENDOR_PAYMENTS, 1, true);
    const refused = await buildPay(fx.ctx, fx.d, payments, { collateral, now }).then(
      () => undefined,
      (error: unknown) => error,
    );
    report("a Pay above the maxTxFee", {
      maxTxFee: fx.config.maxTxFee,
      error: refused instanceof Error ? { name: refused.name, message: refused.message } : "built",
    });
    expect(refused).toBeInstanceOf(MaxTxFeeError);
    expect((refused as MaxTxFeeError).max).toBe(ONE_ADA);
    expect((refused as MaxTxFeeError).needed).toBeGreaterThan(ONE_ADA);
  }, 300_000);

  it("keeps a mix whose shares of both limits add up to one within the headroom", async () => {
    const fx = fixtures.wide;
    const now = await devnetPayTime(provider, DAY);
    const vendorCount = Math.floor((MAX_VENDOR_PAYMENTS * 2) / 3);
    const vestingCount = Math.floor(MAX_PAYROLL_VESTINGS / 3);
    const payments = [
      ...vendorPayments(fx, vendorCount, 1, true),
      ...vestings(fx, vestingCount, now, false),
    ];
    const tx = await buildPay(fx.ctx, fx.d, payments, { collateral, now });
    const used = { size: tx.size, ...tx.exUnits };
    report("mix", { vendors: vendorCount, vestings: vestingCount, ...described(used) });
    expect(fits(used)).toBe(true);
  }, 300_000);

  it("holds the ledger's limits of the devnet", () => {
    expect(Number(params.maxTxSize)).toBe(NETWORK_LIMITS.maxTxSize);
    expect(BigInt(params.maxTxExMem)).toBe(NETWORK_LIMITS.maxTxMem);
    expect(BigInt(params.maxTxExSteps)).toBe(NETWORK_LIMITS.maxTxSteps);
  });

  it("creates, proposes and applies the policy with every list full", async () => {
    const fx = fixtures.corner;
    for (const label of ["launch", "mint"]) {
      const figures = fx.creation.find((tx) => tx.label === label)!;
      const used = { size: figures.bytes, mem: figures.mem, steps: figures.steps };
      report(`corner ${label}`, described(used));
      expect(fits(used)).toBe(true);
    }

    const policyId = fx.d.policySettings.scriptHash;
    const settingsAddress = core.scriptHashToBech32(policyId, undefined, 0);
    const settingsUnit = policyId + SETTINGS_TOKEN_NAME;
    const [reference] = await provider.fetchUTxOs(
      fx.d.refs.policySettings!.txHash,
      fx.d.refs.policySettings!.outputIndex,
    );
    const script = { reference } as unknown as PlutusScript;
    const auth = quorumCredential(quorum);
    const rewards = await rewardBalance(fx.ctx, quorumRewardAddress(quorum, 0));
    const current = policyConfigToData(fx.config);
    const signers = [fx.payer.wallet, members[0]!, members[1]!];

    const [settings] = await provider.fetchAddressUTxOs(settingsAddress, settingsUnit);
    report("corner settings output", {
      lovelace: settings!.output.amount.find(({ unit }) => unit === "lovelace")!.quantity,
    });

    const changed = { ...fx.config, maxTxFee: 4n * ONE_ADA };
    const timing = { validFrom: await chainTime(provider), applyDelay: 0, ttlMs: 15_000 };
    const proposing = await new TxBuilder({ network, provider }).build(
      [
        proposeParts({
          script,
          settingsUtxo: settings!,
          datum: { current, next: null, nextApply: null },
          newValue: policyConfigToData(changed),
          proposeAuth: auth,
          authorizer: QUORUM_AUTHORIZER,
          ...timing,
        }),
        quorumWitnessParts(quorum, 0, rewards),
      ],
      { payer: fx.payer.wallet },
    );
    const signedPropose = await signInTurn(proposing.tx, signers);
    const proposed = { size: signedPropose.length / 2, ...proposing.exUnits };
    report("corner propose", { ...described(proposed), node: await nodeUnits(signedPropose) });
    expect(fits(proposed)).toBe(true);
    await submit(signedPropose);

    await waitUntil(provider, proposalTiming(timing).nextApply);
    const [pending] = await provider.fetchAddressUTxOs(settingsAddress, settingsUnit);
    const applying = await new TxBuilder({ network, provider }).build(
      [
        applyParts({
          script,
          settingsUtxo: pending!,
          datum: {
            current,
            next: policyConfigToData(changed),
            nextApply: proposalTiming(timing).nextApply,
          },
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
    report("corner apply", { ...described(applied), node: await nodeUnits(signedApply) });
    expect(fits(applied)).toBe(true);
    await submit(signedApply);
  }, 600_000);

  // The grid behind the bounds of a policy takes about a minute, so it only runs on request.
  it.skipIf(process.env.MEASURE_SCALING === undefined)(
    "scales the creation of an account with the lists of its policy",
    async () => {
      const probe = await freshWallet(provider, ["10", "10", "10", "10", "10", "6000"]);
      const ctx: TxContext = { provider, network, payer: probe.wallet };
      const grid: [number, number, number, number, number][] = [
        [MAX_PAYEES - 10, MAX_EMPLOYEES, 0, 2, 1],
        [MAX_PAYEES, MAX_EMPLOYEES, 0, 2, 1],
        [MAX_PAYEES + 10, MAX_EMPLOYEES, 0, 2, 1],
        [MAX_PAYEES + 20, MAX_EMPLOYEES, 0, 2, 1],
        [MAX_PAYEES, MAX_EMPLOYEES + 10, 0, 2, 1],
        [MAX_PAYEES, MAX_EMPLOYEES + 20, 0, 2, 1],
        [MAX_PAYEES, MAX_EMPLOYEES, 20, 2, 1],
        [MAX_PAYEES, MAX_EMPLOYEES, 40, 2, 1],
        [MAX_PAYEES, MAX_EMPLOYEES, 0, 20, 1],
        [MAX_PAYEES, MAX_EMPLOYEES, 0, 2, 5],
        [MAX_PAYEES, MAX_EMPLOYEES, MAX_FUNDERS, MAX_BUDGETS, MAX_SETTLE_THRESHOLDS],
        [MAX_PAYEES, MAX_EMPLOYEES, 20, 20, 12],
      ];
      const asset = (k: number): AssetClass => ({
        policyId: keyHash("funder", 900),
        assetName: longName(k),
      });
      for (const [payees, employees, funders, budgets, thresholds] of grid) {
        const { config } = policyOf(payees, employees, funders, []);
        const input = accountOf(
          {
            ...config,
            budgets: Array.from({ length: budgets }, (_, k) => ({
              asset: k === 0 ? ADA : asset(k),
              amount: 100_000n * ONE_ADA,
            })),
          },
          ada(100n * ONE_ADA),
          Array.from({ length: thresholds }, (_, k) => ({
            asset: k === 0 ? ADA : asset(k),
            amount: k === 0 ? ONE_ADA : 1_000_000_000n,
          })),
          3n * ONE_ADA,
        );
        const at = { payees, employees, funders, budgets, thresholds };
        try {
          const d = await planAccount(ctx, input, {
            limits: {
              payees: Infinity,
              employees: Infinity,
              funders: Infinity,
              budgets: Infinity,
              settleThresholds: Infinity,
            },
          });
          const txs = await createAccountTxs(ctx, d, input);
          const sized = async (tx: string) =>
            (await signInTurn(tx, [probe.wallet, members[0]!, members[1]!])).length / 2;
          const launch = txs[txs.length - 2]!;
          const mintTx = txs[txs.length - 1]!;
          report("creation scaling", {
            ...at,
            publicationA: await sized(txs[0]!),
            publicationB: await sized(txs[1]!),
            launch: described({ size: await sized(launch), ...declaredUnits(launch) }),
            mint: described({ size: await sized(mintTx), ...declaredUnits(mintTx) }),
          });
        } catch (error) {
          report("creation scaling", {
            ...at,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
    1_200_000,
  );
});
