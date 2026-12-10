import {
  applyParts,
  cancelParts,
  launchParts,
  lockParts,
  lovelaceSpendingLimitScript,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  type VestingDatum,
  vestingScriptAddress,
  walletCloseParts,
  walletConfigToData,
  type WalletDatum,
  walletDatumToData,
  walletMintParts,
  walletUpdatePermissionsParts,
} from "@contracts-library/meshjs";
import {
  type BuiltTx,
  type MeshWallet,
  type PartsInput,
  resolveDataHash,
  resolveScriptHash,
  TxBuilder,
  type UTxO,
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
import {
  canRunDevnet,
  devnetNetwork,
  devnetProvider,
  freshWallet,
  waitTx,
} from "./testing/devnet.js";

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

    await waitUntil(provider, datum.recoveryTime);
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
