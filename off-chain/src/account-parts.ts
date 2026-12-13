import {
  type Credential,
  SETTINGS_TOKEN_NAME,
  type SettingsParams,
  smartWalletScript,
  type WalletDatum,
  walletDatumToData,
  walletMintRedeemer,
} from "@contracts-library/meshjs";
import {
  certificate,
  core,
  type Data,
  mConStr0,
  minCoin,
  mint,
  output,
  type OutputPart,
  type PartEntry,
  type PlutusScript,
  type Protocol,
  spend,
  type TxBuilder,
  type TxInput,
  type UTxO,
  type UtxoInput,
} from "@meshsdk/core";

import type { AccountDeployment, RefName } from "./account.js";
import type { TxContext } from "./chain.js";
import {
  type AssetAmount,
  type AssetClass,
  type BudgetParams,
  canonicalAmounts,
  EMPTY_STATE,
  type PolicyState,
  policyStateToData,
} from "./data.js";
import { quorumAddress, quorumWitnessParts } from "./quorum.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash, scriptRewardAddress } from "./scripts.js";
import { fetchReferenceUtxos } from "./store.js";

export const WALLET_TOKEN_NAME = "77616c6c6574";
const MAX_QUANTITY = 2n ** 64n - 1n;
const PUBLISH: Data = mConStr0([]);
export const WALLET_OUTPUT = "wallet";

export type OwnRefName = Exclude<RefName, "vesting">;

export const unitOf = ({ policyId, assetName }: AssetClass) =>
  policyId === "" ? "lovelace" : policyId + assetName;

export const sameRef = (a: TxInput, b: { txHash: string; outputIndex: number }) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;

export const slotStart = (builder: TxBuilder, time: number) => builder.timeAt(builder.slotAt(time));

export function valueOf(amounts: readonly AssetAmount[]): Record<string, bigint> {
  return Object.fromEntries(
    canonicalAmounts(amounts).map(({ asset, amount }) => [unitOf(asset), amount]),
  );
}

export const enterpriseScriptAddress = (hash: string, networkId: 0 | 1): string =>
  core.scriptHashToBech32(hash, undefined, networkId);

export function settingsParams(quorum: Credential, seedUtxo: TxInput): SettingsParams {
  return {
    seedUtxo,
    proposeAuth: quorum,
    applyAuth: quorum,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

export function walletScript(
  seedUtxo: TxInput,
  accountSettingsPolicy: string,
  quorum: Credential,
): PlutusScript {
  return smartWalletScript({
    seedUtxo,
    settingsPolicy: accountSettingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: quorum,
  });
}

type DelegatedHashes = { budget: string; deposit: string };

export function delegatedHashes(d: AccountDeployment): DelegatedHashes {
  return {
    budget: scriptHash(budgetPolicyScript(d.budgetParams)),
    deposit: scriptHash(fundedDepositScript(d.depositParams)),
  };
}

export function walletDatumOf(hashes: DelegatedHashes, state: PolicyState): WalletDatum {
  return {
    spenders: [{ scriptHash: hashes.budget, data: policyStateToData(state) }],
    depositors: [{ scriptHash: hashes.deposit, data: 0 }],
  };
}

export function walletDatum(hashes: DelegatedHashes, state: PolicyState): Data {
  return walletDatumToData(walletDatumOf(hashes, state));
}

export function settlementOutput(feeAddress: string, amounts: readonly AssetAmount[]): OutputPart {
  return output({
    address: feeAddress,
    value: valueOf(amounts.filter(({ asset }) => asset.policyId !== "")),
  });
}

export function assertSettleable(
  p: Pick<BudgetParams, "feeAddress" | "settleThresholds" | "settleMinLovelace">,
  params: Protocol,
): void {
  const thresholdTokens = p.settleThresholds
    .filter(({ asset }) => asset.policyId !== "")
    .map(({ asset }) => ({ asset, amount: MAX_QUANTITY }));
  const least = minCoin(settlementOutput(p.feeAddress, thresholdTokens), params);
  if (p.settleMinLovelace < least) {
    throw new Error(
      `settleMinLovelace (${p.settleMinLovelace}) is below ${least}, the min-UTxO of a ` +
        "settlement carrying every token that has a threshold: a settlement of tokens alone " +
        "could not be made",
    );
  }
}

export function quorumOutput(
  d: Pick<AccountDeployment, "quorum" | "networkId">,
  value: Record<string, bigint>,
  params: Protocol,
): OutputPart {
  const address = quorumAddress(d.quorum, d.networkId);
  const { lovelace = 0n, ...tokens } = value;
  const least = minCoin(output({ address, value: tokens }), params);
  return output({ address, value: { ...tokens, lovelace: lovelace > least ? lovelace : least } });
}

// What a quorum withdrawal takes belongs to the quorum, so it stays under M of N
// instead of going to the change of whichever member pays for the transaction.
export function quorumWithdrawal(
  d: Pick<AccountDeployment, "quorum" | "networkId">,
  rewards: bigint,
  params: Protocol,
): PartEntry[] {
  return [
    quorumWitnessParts(d.quorum, d.networkId, rewards),
    rewards > 0n && quorumOutput(d, { lovelace: rewards }, params),
  ];
}

export const publishByReference = (reference: UtxoInput) => ({
  plutus: { reference },
  redeemer: { data: PUBLISH },
});

export type DelegatedRefs = Record<"wallet" | "budgetPolicy" | "fundedDeposit", UtxoInput>;

export function mintingWallet(
  d: AccountDeployment,
  refs: DelegatedRefs,
  value: Record<string, bigint>,
): PartEntry[] {
  const register = (script: PlutusScript, reference: UtxoInput) =>
    certificate.stakeRegistration({
      stake: scriptRewardAddress(script, d.networkId),
      witness: publishByReference(reference),
    });
  return [
    register(budgetPolicyScript(d.budgetParams), refs.budgetPolicy),
    register(fundedDepositScript(d.depositParams), refs.fundedDeposit),
    mint.plutus({
      script: { reference: refs.wallet },
      policyId: d.wallet.scriptHash,
      redeemer: { data: (tx) => walletMintRedeemer(tx.output(WALLET_OUTPUT)) },
      assets: { [d.wallet.tokenName]: 1n },
    }),
    spend.pubKey({ utxo: d.wallet.seed }),
    output({
      label: WALLET_OUTPUT,
      address: d.wallet.address,
      value: { ...value, [d.wallet.scriptHash + d.wallet.tokenName]: 1n },
      datum: { type: "inline", data: walletDatum(delegatedHashes(d), EMPTY_STATE) },
    }),
  ];
}

export async function findWalletUtxo(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
): Promise<UTxO | undefined> {
  const nft = d.wallet.scriptHash + d.wallet.tokenName;
  return (await ctx.provider.fetchAddressUTxOs(d.wallet.address, nft)).find((u) =>
    u.output.amount.some((a) => a.unit === nft && a.quantity === "1"),
  );
}

export async function findSettingsUtxo(
  ctx: Pick<TxContext, "provider">,
  d: AccountDeployment,
  policyId: string,
): Promise<UTxO | undefined> {
  const address = enterpriseScriptAddress(policyId, d.networkId);
  const [utxo] = await ctx.provider.fetchAddressUTxOs(address, policyId + SETTINGS_TOKEN_NAME);
  return utxo;
}

export async function referenceUtxos(ctx: TxContext, d: AccountDeployment, names: RefName[]) {
  return fetchReferenceUtxos(
    ctx,
    names.map((name) => {
      const ref = d.refs[name];
      if (ref === undefined) {
        throw new Error(
          `The account has no ${name} reference script: createAccountTxs, or ` +
            "prepareMigrationTxs for a migration, publishes it",
        );
      }
      return ref;
    }),
  );
}
