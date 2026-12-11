import {
  applyParts,
  cancelParts,
  type Credential,
  launchParts,
  lockParts,
  lovelaceSpendingLimitScript,
  lovelaceSpendingPeriodLimitScript,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  type SpendingPeriodState,
  spendingPeriodStateToData,
  type VestingDatum,
  vestingScriptAddress,
  walletCloseParts,
  walletConfigToData,
  type WalletDatum,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  walletSpendRedeemer,
  walletUpdatePermissionsParts,
} from "@contracts-library/meshjs";
import {
  type Asset,
  type BuiltTx,
  core,
  deserializeDatum,
  guard,
  mConStr0,
  type MeshWallet,
  output,
  type PartEntry,
  type PartsInput,
  type PlutusScript,
  type Protocol,
  referenceInput,
  resolveDataHash,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxInput,
  type UTxO,
  validity,
  withdrawal,
  type YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { chainTime, DEVNET_PROPOSE_TTL_MS, type TxContext } from "./chain.js";
import { waitUntil } from "./node.js";
import {
  QUORUM_AUTHORIZER,
  type Quorum,
  quorumCredential,
  quorumRegisterParts,
  quorumScript,
  quorumWitnessParts,
  signInTurn,
} from "./quorum.js";
import { fetchReferenceUtxos, publishReferenceScripts } from "./store.js";
import {
  canRunDevnet,
  devnetNetwork,
  devnetProvider,
  freshWallet,
  signAndSubmit,
  waitTx,
} from "./testing/devnet.js";
import {
  assertFresh,
  buildWalletOnlyTx,
  minFee,
  StaleAccountError,
  type WalletOnlyTx,
} from "./txbuild.js";

const NETWORK_ID = 0;
const WALLET_TOKEN_NAME = "77616c6c6574";
// Mint, UpdatePermissions and Close never read the wallet's Settings: only Spend does.
const UNREAD_SETTINGS_POLICY = "00".repeat(28);
const EMPTY_WALLET: WalletDatum = { spenders: [], depositors: [] };
// Propose and apply keep the launch value, so it must cover the min ADA of a
// datum that holds both the current and the next value.
const SETTINGS_LOVELACE = 3_000_000n;

function inlineDatumHash(utxo: UTxO): string | undefined {
  const { plutusData } = utxo.output;
  return plutusData === undefined ? undefined : resolveDataHash(plutusData, "CBOR");
}

function lovelaceOf(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

function minusLovelace(amount: Asset[], lovelace: bigint): Asset[] {
  return amount.map((a) =>
    a.unit === "lovelace" ? { unit: a.unit, quantity: String(BigInt(a.quantity) - lovelace) } : a,
  );
}

function spentInputs(txHex: string): TxInput[] {
  return core
    .deserializeTx(txHex)
    .body()
    .inputs()
    .values()
    .map((input) => ({ txHash: input.transactionId(), outputIndex: Number(input.index()) }));
}

function reasonOf(error: unknown): string {
  const reasons: string[] = [];
  for (let e: unknown = error; e !== undefined && e !== null; ) {
    reasons.push(typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e));
    e = e instanceof Error ? e.cause : undefined;
  }
  return reasons.join("\n");
}

(canRunDevnet ? describe : describe.skip)("library contracts under a native 2-of-3 quorum", () => {
  let provider: YaciProvider;
  let ctx: TxContext;
  let payer: MeshWallet;
  let members: MeshWallet[];
  let quorum: Quorum;

  const witness = () => quorumWitnessParts(quorum, NETWORK_ID, 0n);

  function build(parts: PartsInput): Promise<BuiltTx> {
    return new TxBuilder({ network: ctx.network, provider: ctx.provider }).build(parts, {
      payer: ctx.payer,
    });
  }

  async function submit(built: BuiltTx, signedTx: string): Promise<string> {
    await built.addWitnesses(signedTx);
    await built.submit();
    await waitTx(provider, built.txHash);
    return built.txHash;
  }

  async function submitSignedBy(parts: PartsInput, signers: MeshWallet[]): Promise<string> {
    const built = await build(parts);
    return submit(built, await signInTurn(built.tx, signers));
  }

  async function outputAt(txHash: string, address: string): Promise<UTxO> {
    const found = (await provider.fetchUTxOs(txHash)).find((u) => u.output.address === address);
    if (found === undefined) throw new Error(`${txHash} has no output at ${address}`);
    return found;
  }

  async function quorumWallet() {
    const [seedUtxo] = await payer.getUtxos();
    const admin = quorumCredential(quorum);
    const script = smartWalletScript({
      seedUtxo: seedUtxo!.input,
      settingsPolicy: UNREAD_SETTINGS_POLICY,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: WALLET_TOKEN_NAME,
      admin,
    });
    const policy = resolveScriptHash(script.code, script.version);
    return {
      script,
      policy,
      address: smartWalletScriptAddress(script, NETWORK_ID),
      nft: expect.objectContaining({ unit: policy + WALLET_TOKEN_NAME, quantity: "1" }),
      mint: [
        walletMintParts({
          script,
          walletTokenName: WALLET_TOKEN_NAME,
          seedUtxo: seedUtxo!,
          datum: EMPTY_WALLET,
          admin,
          authorizer: QUORUM_AUTHORIZER,
          networkId: NETWORK_ID,
        }),
        witness(),
      ],
    };
  }

  beforeAll(async () => {
    provider = devnetProvider();
    payer = (await freshWallet(provider, ["10", "1000"])).wallet;
    const signers = [];
    for (let i = 0; i < 3; i++) signers.push(await freshWallet(provider, []));
    members = signers.map((s) => s.wallet);
    quorum = { members: signers.map((s) => s.keyHash), threshold: 2 };
    ctx = { provider, network: await devnetNetwork(provider), payer };

    await submitSignedBy(quorumRegisterParts(quorum, NETWORK_ID), [payer, members[0]!, members[1]!]);
  }, 180_000);

  it("mints, updates and closes a smart wallet whose admin is the quorum", async () => {
    const wallet = await quorumWallet();
    const admin = quorumCredential(quorum);

    const minted = await outputAt(
      await submitSignedBy(wallet.mint, [payer, members[0]!, members[1]!]),
      wallet.address,
    );
    expect(minted.output.amount).toContainEqual(wallet.nft);

    const limit = lovelaceSpendingLimitScript({
      wallet: { kind: "script", hash: wallet.policy },
      walletTokenName: WALLET_TOKEN_NAME,
      bound: 5_000_000,
    });
    const limited: WalletDatum = {
      spenders: [{ scriptHash: resolveScriptHash(limit.code, limit.version), data: 0 }],
      depositors: [],
    };
    const updated = await outputAt(
      await submitSignedBy(
        [
          walletUpdatePermissionsParts({
            script: wallet.script,
            walletUtxo: minted,
            newDatum: limited,
            admin,
            authorizer: QUORUM_AUTHORIZER,
            registerScripts: [limit],
          }),
          witness(),
        ],
        [payer, members[1]!, members[2]!],
      ),
      wallet.address,
    );
    expect(inlineDatumHash(updated)).toBe(resolveDataHash(walletDatumToData(limited)));

    const closed = await submitSignedBy(
      [
        walletCloseParts({
          script: wallet.script,
          walletTokenName: WALLET_TOKEN_NAME,
          walletUtxo: updated,
          admin,
          authorizer: QUORUM_AUTHORIZER,
          deregisterScripts: [limit],
        }),
        witness(),
      ],
      [payer, members[0]!, members[2]!],
    );
    const outputs = await provider.fetchUTxOs(closed);
    expect(outputs.some((u) => u.output.address === wallet.address)).toBe(false);
  }, 180_000);

  it("rejects a quorum action signed by one member", async () => {
    const wallet = await quorumWallet();
    const built = await build(wallet.mint);
    const oneMember = await signInTurn(built.tx, [payer, members[0]!]);

    const rejection = await built
      .addWitnesses(oneMember)
      .then((tx) => tx.submit())
      .then(
        () => "accepted",
        (error: unknown) => reasonOf(error),
      );
    expect(rejection).toMatch(/ScriptWitnessNotValidatingUTXOW/);
    expect(rejection).toContain(quorumScript(quorum).hash);

    const twoMembers = await signInTurn(oneMember, [members[2]!]);
    const minted = await outputAt(await submit(built, twoMembers), wallet.address);
    expect(minted.output.amount).toContainEqual(wallet.nft);
  }, 180_000);

  it("proposes and applies a Settings change authorized by the quorum", async () => {
    const [seedUtxo] = await payer.getUtxos();
    const auth = quorumCredential(quorum);
    const script = settingsScript({
      seedUtxo: seedUtxo!.input,
      proposeAuth: auth,
      applyAuth: auth,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const address = settingsScriptAddress(script, NETWORK_ID);
    const before = walletConfigToData({ members: [quorum.members[0]!], threshold: 1 });
    const after = walletConfigToData({ members: quorum.members.slice(1), threshold: 2 });

    const launched = await outputAt(
      await submitSignedBy(
        [
          launchParts({
            script,
            seedUtxo: seedUtxo!,
            datum: { current: before, next: null, nextApply: null },
            applyAuth: auth,
            authorizer: QUORUM_AUTHORIZER,
            networkId: NETWORK_ID,
            minUtxoLovelace: SETTINGS_LOVELACE,
          }),
          witness(),
        ],
        [payer, members[0]!, members[1]!],
      ),
      address,
    );

    const timing = { validFrom: await chainTime(provider), applyDelay: 0, ttlMs: DEVNET_PROPOSE_TTL_MS };
    const proposed = await outputAt(
      await submitSignedBy(
        [
          proposeParts({
            script,
            settingsUtxo: launched,
            datum: { current: before, next: null, nextApply: null },
            newValue: after,
            proposeAuth: auth,
            authorizer: QUORUM_AUTHORIZER,
            ...timing,
          }),
          witness(),
        ],
        [payer, members[1]!, members[2]!],
      ),
      address,
    );

    const { nextApply } = proposalTiming(timing);
    await waitUntil(provider, nextApply);
    const applied = await outputAt(
      await submitSignedBy(
        [
          applyParts({
            script,
            settingsUtxo: proposed,
            datum: { current: before, next: after, nextApply },
            validFrom: await chainTime(provider),
            applyAuth: auth,
            authorizer: QUORUM_AUTHORIZER,
          }),
          witness(),
        ],
        [payer, members[0]!, members[2]!],
      ),
      address,
    );
    expect(inlineDatumHash(applied)).toBe(
      resolveDataHash(settingsDatumToData({ current: after, next: null, nextApply: null })),
    );
  }, 180_000);

  it("cancels a vesting whose locker is the quorum after recovery", async () => {
    const employee = await freshWallet(provider, []);
    const now = await chainTime(provider);
    const datum: VestingDatum = {
      beneficiary: { kind: "key", hash: employee.keyHash },
      locker: quorumCredential(quorum),
      vesting: [{ policyId: "", assetName: "", total: 5_000_000n }],
      startTime: now,
      endTime: now + 5_000,
      recoveryTime: now + 10_000,
    };
    const address = vestingScriptAddress(NETWORK_ID);
    const locked = await outputAt(
      await submitSignedBy(lockParts({ datum, networkId: NETWORK_ID }), [payer]),
      address,
    );

    await waitUntil(provider, datum.recoveryTime + 1_000);
    const cancelled = await submitSignedBy(
      [
        cancelParts({
          vestingUtxo: locked,
          datum,
          validFrom: await chainTime(provider),
          authorizer: QUORUM_AUTHORIZER,
        }),
        witness(),
      ],
      [payer, members[1]!, members[2]!],
    );
    const outputs = await provider.fetchUTxOs(cancelled);
    expect(outputs.some((u) => u.output.address === address)).toBe(false);
    const stillLocked = await provider.fetchAddressUTxOs(address);
    expect(stillLocked.map((u) => u.input)).not.toContainEqual(locked.input);
  }, 180_000);
});

const ADA = 1_000_000n;
const PERIOD_MS = 86_400_000;
const PERIOD_CAP = 1_000n * ADA;
const DRAFT_FEE = 2n * ADA;
const FEE_MARGIN = 2_000n;

type Payout = { address: string; lovelace: bigint };
type PlannedSpend = {
  wallet: UTxO;
  payouts: Payout[];
  total: bigint;
  validFrom: number;
  validUntil: number;
};
type WalletDatumJson = {
  fields: [{ map: { k: { bytes: string }; v: { fields: { int: number | bigint }[] } }[] }];
};

const periodEnd = (time: number) => (Math.floor(time / PERIOD_MS) + 1) * PERIOD_MS;

(canRunDevnet ? describe : describe.skip)("a wallet Spend whose only input is the wallet", () => {
  let provider: YaciProvider;
  let ctx: TxContext;
  let params: Protocol;
  let hot: { wallet: MeshWallet; address: string; keyHash: string };
  let vendors: string[];
  let walletScript: PlutusScript;
  let walletAddress: string;
  let walletNft: string;
  let spender: PlutusScript;
  let spenderHash: string;
  let settingsUtxo: UTxO;
  let scriptRefs: UTxO[];

  const walletDatum = (state: SpendingPeriodState): WalletDatum => ({
    spenders: [{ scriptHash: spenderHash, data: spendingPeriodStateToData(state) }],
    depositors: [],
  });

  function periodState(wallet: UTxO): SpendingPeriodState {
    const { fields } = deserializeDatum<WalletDatumJson>(wallet.output.plutusData!);
    const entry = fields[0].map.find(({ k }) => k.bytes === spenderHash);
    const [period, accSpend] = entry!.v.fields.map((f) => Number(f.int));
    return { period: period!, accSpend: accSpend! };
  }

  async function outputAt(txHash: string, address: string): Promise<UTxO> {
    const found = (await provider.fetchUTxOs(txHash)).find((u) => u.output.address === address);
    if (found === undefined) throw new Error(`${txHash} has no output at ${address}`);
    return found;
  }

  async function submitByFunder(parts: PartEntry[]): Promise<string> {
    const builder = new TxBuilder({ network: ctx.network, provider });
    const txHash = await signAndSubmit(await builder.build(parts, { payer: ctx.payer }));
    await waitTx(provider, txHash);
    return txHash;
  }

  async function planSpend(payouts: Payout[]): Promise<PlannedSpend> {
    const [wallet] = await provider.fetchAddressUTxOs(walletAddress, walletNft);
    const validFrom = await chainTime(provider);
    return {
      wallet: wallet!,
      payouts,
      total: payouts.reduce((sum, p) => sum + p.lovelace, 0n),
      validFrom,
      validUntil: Math.min(validFrom + 300_000, periodEnd(validFrom)),
    };
  }

  function nextState(s: PlannedSpend, fee: bigint): SpendingPeriodState {
    const current = periodState(s.wallet);
    const period = periodEnd(s.validFrom);
    const spent = Number(s.total + fee);
    return { period, accSpend: current.period === period ? current.accSpend + spent : spent };
  }

  function libraryParts(s: PlannedSpend, fee: bigint): PartEntry[] {
    const [first, ...extra] = s.payouts;
    return [
      walletSpendParts({
        script: walletScript,
        walletUtxo: s.wallet,
        settingsUtxo,
        datum: walletDatum(nextState(s, fee)),
        payoutAddress: first!.address,
        payoutAmount: [{ unit: "lovelace", quantity: String(first!.lovelace) }],
        changeAmount: minusLovelace(s.wallet.output.amount, s.total + fee),
        signers: [hot.keyHash],
        spenderScripts: [spender],
        validFrom: s.validFrom,
        validUntil: s.validUntil,
      }),
      extra.map((p) => output({ address: p.address, value: { lovelace: p.lovelace } })),
    ];
  }

  function referenceParts(s: PlannedSpend, fee: bigint): PartEntry[] {
    const [walletRef, spenderRef] = scriptRefs;
    return [
      guard.pubKey({ keyHash: hot.keyHash }),
      withdrawal.plutus({
        script: { reference: spenderRef! },
        redeemer: { data: mConStr0([]) },
        amount: 0n,
      }),
      validity({ from: s.validFrom, until: s.validUntil }),
      spend.plutus({
        utxo: s.wallet,
        script: { reference: walletRef! },
        redeemer: { data: walletSpendRedeemer() },
      }),
      referenceInput({ utxo: settingsUtxo }),
      s.payouts.map((p) => output({ address: p.address, value: { lovelace: p.lovelace } })),
      output({
        address: walletAddress,
        value: minusLovelace(s.wallet.output.amount, s.total + fee),
        datum: { type: "inline", data: walletDatumToData(walletDatum(nextState(s, fee))) },
      }),
    ];
  }

  async function buildAtMinFee(
    parts: (fee: bigint) => PartEntry[],
    referenceInputs: UTxO[],
  ): Promise<WalletOnlyTx> {
    const [collateral] = await provider.fetchAddressUTxOs(hot.address);
    const opts = { collateral: collateral!, requiredSigners: [hot.keyHash], referenceInputs };
    const draft = await buildWalletOnlyTx(ctx, parts(DRAFT_FEE), { ...opts, fee: DRAFT_FEE });
    const fee = minFee(params, draft.size, draft.exUnits, draft.refScriptBytes) + FEE_MARGIN;
    return buildWalletOnlyTx(ctx, parts(fee), { ...opts, fee });
  }

  async function submitByHotKey(tx: WalletOnlyTx): Promise<string> {
    const txHash = await provider.submitTx(await signInTurn(tx.unsignedTx, [hot.wallet]));
    await waitTx(provider, txHash);
    return txHash;
  }

  async function feeRequiredByLedger(tx: WalletOnlyTx): Promise<bigint> {
    const underpaid = core.deserializeTx(tx.unsignedTx);
    const body = underpaid.body();
    // Every fee from 2^16 to 2^32 - 1 takes five bytes of CBOR, so the
    // underpaid transaction is as large as `tx`.
    body.setFee(65_536n);
    underpaid.setBody(body);
    const rejection = await provider
      .submitTx(await signInTurn(underpaid.toCbor(), [hot.wallet]))
      .then(() => "accepted", reasonOf);
    const required = /FeeTooSmallUTxO [^}]*expected: Coin (\d+)/.exec(rejection);
    if (required === null) throw new Error(`The ledger asked for no higher fee: ${rejection}`);
    return BigInt(required[1]!);
  }

  beforeAll(async () => {
    provider = devnetProvider();
    const funder = await freshWallet(provider, ["10", "1000"]);
    ctx = { provider, network: await devnetNetwork(provider), payer: funder.wallet };
    params = await provider.fetchProtocolParameters();
    hot = await freshWallet(provider, ["10"]);
    vendors = [];
    for (let i = 0; i < 3; i++) vendors.push((await freshWallet(provider, [])).address);
    const admin: Credential = { kind: "key", hash: funder.keyHash };

    const [settingsSeed] = await funder.wallet.getUtxos();
    const settings = settingsScript({
      seedUtxo: settingsSeed!.input,
      proposeAuth: admin,
      applyAuth: admin,
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const launched = await submitByFunder(
      launchParts({
        script: settings,
        seedUtxo: settingsSeed!,
        datum: {
          current: walletConfigToData({ members: [hot.keyHash], threshold: 1 }),
          next: null,
          nextApply: null,
        },
        applyAuth: admin,
        networkId: NETWORK_ID,
        minUtxoLovelace: SETTINGS_LOVELACE,
      }),
    );
    settingsUtxo = await outputAt(launched, settingsScriptAddress(settings, NETWORK_ID));

    const [walletSeed] = await funder.wallet.getUtxos();
    walletScript = smartWalletScript({
      seedUtxo: walletSeed!.input,
      settingsPolicy: resolveScriptHash(settings.code, settings.version),
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: WALLET_TOKEN_NAME,
      admin,
    });
    const walletPolicy = resolveScriptHash(walletScript.code, walletScript.version);
    walletAddress = smartWalletScriptAddress(walletScript, NETWORK_ID);
    walletNft = walletPolicy + WALLET_TOKEN_NAME;
    spender = lovelaceSpendingPeriodLimitScript({
      wallet: { kind: "script", hash: walletPolicy },
      walletTokenName: WALLET_TOKEN_NAME,
      interval: PERIOD_MS,
      maxSpend: Number(PERIOD_CAP),
    });
    spenderHash = resolveScriptHash(spender.code, spender.version);

    const initial = walletDatum({ period: 0, accSpend: 0 });
    const minted = await submitByFunder(
      walletMintParts({
        script: walletScript,
        walletTokenName: WALLET_TOKEN_NAME,
        seedUtxo: walletSeed!,
        datum: initial,
        admin,
        registerScripts: [spender],
        networkId: NETWORK_ID,
      }),
    );
    await submitByFunder(
      walletDepositParts({
        script: walletScript,
        walletUtxo: await outputAt(minted, walletAddress),
        datum: initial,
        deposit: [{ unit: "lovelace", quantity: String(100n * ADA) }],
      }),
    );

    const published = await publishReferenceScripts(ctx, [walletScript, spender]);
    await waitTx(provider, await signAndSubmit(published.built));
    scriptRefs = await fetchReferenceUtxos(ctx, published.refs);
  }, 300_000);

  it("spends the wallet as the only input, with the fee taken from it and collateral from another wallet", async () => {
    const collateralWallet = await provider.fetchAddressUTxOs(hot.address);
    const s = await planSpend([{ address: vendors[0]!, lovelace: 5n * ADA }]);
    const tx = await buildAtMinFee((fee) => libraryParts(s, fee), [settingsUtxo]);

    expect(spentInputs(tx.unsignedTx)).toEqual([s.wallet.input]);

    const after = await outputAt(await submitByHotKey(tx), walletAddress);
    expect(lovelaceOf(s.wallet) - lovelaceOf(after)).toBe(5n * ADA + tx.fee);
    expect(await provider.fetchAddressUTxOs(hot.address)).toEqual(collateralWallet);
  }, 180_000);

  it("uses reference scripts for the wallet and the spender", async () => {
    const s = await planSpend([{ address: vendors[1]!, lovelace: 3n * ADA }]);
    const withAttached = await buildAtMinFee((fee) => libraryParts(s, fee), [settingsUtxo]);
    const withRefs = await buildAtMinFee(
      (fee) => referenceParts(s, fee),
      [settingsUtxo, ...scriptRefs],
    );

    expect(withRefs.size).toBeLessThan(withAttached.size - 1_000);
    expect(withAttached.refScriptBytes).toBe(0);
    expect(withRefs.refScriptBytes).toBeGreaterThan(0);
    expect(withRefs.fee).toBeLessThan(withAttached.fee);

    const after = await outputAt(await submitByHotKey(withRefs), walletAddress);
    expect(lovelaceOf(s.wallet) - lovelaceOf(after)).toBe(3n * ADA + withRefs.fee);
  }, 180_000);

  it("walletSpendParts accepts extra payout outputs, and the spender counts them", async () => {
    const payouts = [
      { address: vendors[0]!, lovelace: 2n * ADA },
      { address: vendors[1]!, lovelace: 1_500_000n },
      { address: vendors[2]!, lovelace: 1_500_000n },
    ];
    const s = await planSpend(payouts);
    const tx = await buildAtMinFee((fee) => libraryParts(s, fee), [settingsUtxo]);
    const txHash = await submitByHotKey(tx);

    const outputs = await provider.fetchUTxOs(txHash);
    expect(outputs.map((u) => [u.output.address, lovelaceOf(u)])).toEqual(
      expect.arrayContaining(payouts.map((p) => [p.address, p.lovelace])),
    );
    const after = await outputAt(txHash, walletAddress);
    expect(lovelaceOf(s.wallet) - lovelaceOf(after)).toBe(5n * ADA + tx.fee);
    expect(periodState(after)).toEqual(nextState(s, tx.fee));
  }, 180_000);

  it("reports a wallet UTxO that a later spend consumed as stale", async () => {
    const s = await planSpend([{ address: vendors[2]!, lovelace: ADA }]);
    await expect(assertFresh(ctx, [s.wallet.input])).resolves.toBeUndefined();

    const tx = await buildAtMinFee((fee) => libraryParts(s, fee), [settingsUtxo]);
    const after = await outputAt(await submitByHotKey(tx), walletAddress);

    await expect(assertFresh(ctx, [s.wallet.input])).rejects.toBeInstanceOf(StaleAccountError);
    await expect(assertFresh(ctx, [after.input, s.wallet.input])).rejects.toThrow(
      `${s.wallet.input.txHash}#${s.wallet.input.outputIndex}`,
    );
    await expect(assertFresh(ctx, [after.input])).resolves.toBeUndefined();
  }, 180_000);

  it("computes the minimum fee the ledger requires, reference scripts included", async () => {
    const s = await planSpend([{ address: vendors[1]!, lovelace: ADA }]);
    const withRefs = await buildAtMinFee(
      (fee) => referenceParts(s, fee),
      [settingsUtxo, ...scriptRefs],
    );
    const withAttached = await buildAtMinFee((fee) => libraryParts(s, fee), [settingsUtxo]);

    for (const tx of [withRefs, withAttached]) {
      expect(await feeRequiredByLedger(tx)).toBe(
        minFee(params, tx.size, tx.exUnits, tx.refScriptBytes),
      );
    }
  }, 180_000);
});
