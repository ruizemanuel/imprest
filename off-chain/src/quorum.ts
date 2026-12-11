import type { Credential, ScriptAuthorizer } from "@contracts-library/meshjs";
import {
  addWitnesses,
  certificate,
  core,
  type NativeScript,
  type PartEntry,
  resolveNativeScriptHash,
  serializeNativeScript,
  serializeRewardAddress,
  type Signer,
  signWitnesses,
  type TxWallet,
  withdrawal,
} from "@meshsdk/core";

export type Quorum = { members: string[]; threshold: number };

const KEY_HASH = /^[0-9a-f]{56}$/;

function nativeScript(q: Quorum): NativeScript {
  if (q.members.length === 0) throw new Error("A quorum needs at least one member");
  for (const member of q.members) {
    if (!KEY_HASH.test(member)) {
      throw new Error(`Quorum member ${member} is not a payment key hash (56 lowercase hex)`);
    }
  }
  // The ledger counts every satisfied entry of an `atLeast`, so a repeated key
  // would count one signature twice; and any transaction meets a threshold of 0.
  if (new Set(q.members).size !== q.members.length) {
    throw new Error("Quorum members must be unique");
  }
  if (!Number.isInteger(q.threshold) || q.threshold < 1 || q.threshold > q.members.length) {
    throw new Error(
      `Quorum threshold must be a whole number from 1 to ${q.members.length}, got ${q.threshold}`,
    );
  }
  return {
    type: "atLeast",
    required: q.threshold,
    scripts: q.members.map((keyHash) => ({ type: "sig", keyHash })),
  };
}

function serialized(script: NativeScript): { cbor: string; hash: string } {
  const { scriptCbor } = serializeNativeScript(script);
  if (scriptCbor === undefined) throw new Error("Mesh did not serialize the quorum script");
  return { cbor: scriptCbor, hash: resolveNativeScriptHash(script) };
}

export function quorumScript(q: Quorum): { cbor: string; hash: string } {
  return serialized(nativeScript(q));
}

// Another hash for the same signatures, so the team's multisig wallet, which
// spends at the quorum's own address, never selects these outputs as inputs.
export function allQuorumScript(q: Quorum): { cbor: string; hash: string } {
  return serialized({ type: "all", scripts: [nativeScript(q)] });
}

export function quorumCredential(q: Quorum): Credential {
  return { kind: "script", hash: quorumScript(q).hash };
}

export function quorumRewardAddress(q: Quorum, networkId: 0 | 1): string {
  return serializeRewardAddress(quorumScript(q).hash, true, networkId);
}

export function quorumAddress(q: Quorum, networkId: 0 | 1): string {
  return core.scriptHashToBech32(quorumScript(q).hash, undefined, networkId);
}

// The ledger checks withdrawals against the accounts that exist before the
// transaction's certificates apply, so the quorum registers in an earlier one.
export function quorumRegisterParts(q: Quorum, networkId: 0 | 1): PartEntry[] {
  return [
    certificate.stakeRegistration({
      stake: quorumRewardAddress(q, networkId),
      witness: { native: quorumScript(q).cbor },
    }),
  ];
}

// A withdrawal must take the account's whole balance, so a quorum whose reward
// account ever earns rewards withdraws them here.
export function quorumWitnessParts(
  q: Quorum,
  networkId: 0 | 1,
  rewardBalance: bigint,
): PartEntry[] {
  return [
    withdrawal.native({
      script: quorumScript(q).cbor,
      rewardAddress: quorumRewardAddress(q, networkId),
      amount: rewardBalance,
    }),
  ];
}

export const QUORUM_AUTHORIZER: ScriptAuthorizer = { manual: true };

export async function signInTurn(txHex: string, signers: TxWallet[]): Promise<string> {
  let tx = txHex;
  for (const signer of signers) {
    tx = await addWitnesses(tx, await signWitnesses(signer as Signer, tx));
  }
  return tx;
}
