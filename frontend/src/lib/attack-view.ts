import { MeshWallet, type RequiredKeys, type TxWallet } from "@meshsdk/core";
import {
  type AccountDeployment,
  type AttackContext,
  type AttackId,
  type AttackOutcome,
  type Cip30Api,
  connectWallet,
  pickCollateral,
  type ScriptName,
} from "imprest-off-chain";

export const HOT_KEY_FILE = "open-hot-key.json";
export const HOT_KEY_DOWNLOAD = "open-hot.skey";

export type PublishedKey = { cborHex: string; file: string };

const SIGNING_KEY_TYPE = "PaymentSigningKeyShelley_ed25519";
const SIGNING_KEY_CBOR = /^5820[0-9a-f]{64}$/;
const SPEC_URL = "https://github.com/ruizemanuel/imprest/blob/main/spec/imprest.md";
const SPEC_SECTIONS: Readonly<Record<string, string>> = {
  "7.2": "budget_policy on Pay",
  "7.5": "funded_deposit",
  "7.6": "budget_policy on Sweep",
  "9.2": "A leaked hot key",
};

export function headingAnchor(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

export function specLink(section: string): { href: string; text: string } {
  const title = SPEC_SECTIONS[section];
  if (title === undefined) throw new Error(`The spec has no section ${section} this page links to`);
  return { href: `${SPEC_URL}#${headingAnchor(`${section} ${title}`)}`, text: `§${section} ${title}` };
}

const SCRIPT_LABELS: Readonly<Record<ScriptName, string>> = {
  budget_policy: "budget_policy",
  "smart wallet": "the smart wallet",
  funded_deposit: "funded_deposit",
  unknown: "a script that is not one of this account's",
};

export const scriptLabel = (name: ScriptName): string => SCRIPT_LABELS[name];

export function purposeText(purpose: string): string {
  if (purpose === "SpendingScript") return "as it checked the spend of the account's UTxO";
  if (purpose === "RewardingScript") return "as it checked its zero withdrawal";
  return `(${purpose})`;
}

export type Verdict = { tone: "refused" | "other-script" | "accepted"; text: string };

export function verdictOf(outcome: AttackOutcome, expected: ScriptName): Verdict {
  if (!outcome.rejected) {
    return {
      tone: "accepted",
      text:
        "The node accepted this transaction, which the validators should have refused. " +
        "Please report it on the project's GitHub.",
    };
  }
  const by = scriptLabel(outcome.script.name);
  if (outcome.script.name === expected) {
    return { tone: "refused", text: `Refused by ${by} ${purposeText(outcome.script.purpose)}.` };
  }
  return {
    tone: "other-script",
    text: `Refused, but by ${by} ${purposeText(outcome.script.purpose)}, where the spec expects ${scriptLabel(expected)}.`,
  };
}

export type PlaceCheck = { wallet: boolean; collateral: boolean };

export function placeText(check: PlaceCheck): string {
  const wallet = check.wallet
    ? "The account's UTxO that the forgery tried to spend is still unspent"
    : "The account's UTxO that the forgery tried to spend has been spent since, by another transaction";
  const collateral = check.collateral
    ? "your collateral is still in your wallet"
    : "your collateral is no longer at your address";
  return `Read again from preprod: ${wallet}, and ${collateral}.`;
}

export function unavailableText(id: AttackId): string {
  if (id === "deposit-not-funder") {
    return "Not available: the policy lists no funder, or lists the hot key as one.";
  }
  if (id === "skipped-settlement") {
    return (
      "Not available now: it needs a payment within today's budget that brings the protocol fee " +
      "owed to its threshold, and the fee owed is far from it."
    );
  }
  return (
    "Not available now: the account is frozen, or what is left of today's budget is too little " +
    "for the honest payment this attack is a copy of."
  );
}

export function hotKeyOf(text: string): string {
  let parsed: { type?: unknown; cborHex?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error(`${HOT_KEY_FILE} is not JSON`);
  }
  if (parsed.type !== SIGNING_KEY_TYPE || typeof parsed.cborHex !== "string") {
    throw new Error(`${HOT_KEY_FILE} is not a cardano-cli payment signing key (${SIGNING_KEY_TYPE})`);
  }
  if (!SIGNING_KEY_CBOR.test(parsed.cborHex)) {
    throw new Error(`${HOT_KEY_FILE} holds a signing key that is not 32 bytes of lower-case hex`);
  }
  return parsed.cborHex;
}

// A key file has no stake key, so its wallet lives at its enterprise address.
export async function keyFileWallet(cborHex: string): Promise<TxWallet> {
  const wallet = new MeshWallet({ networkId: 0, key: { type: "cli", payment: cborHex } });
  await wallet.init();
  return {
    getNetworkId: async () => 0,
    getChangeAddress: () => wallet.getChangeAddress("enterprise"),
    signTxWitnesses: (tx: string, keyHashes?: RequiredKeys) => wallet.signTxWitnesses(tx, keyHashes),
  };
}

export async function attackContext(
  provider: AttackContext["provider"],
  d: AccountDeployment,
  visitor: Cip30Api,
  hotKeyCbor: string,
): Promise<AttackContext> {
  const { utxos } = await connectWallet(visitor, provider);
  return {
    provider,
    network: "preprod",
    d,
    hotKey: await keyFileWallet(hotKeyCbor),
    visitor,
    collateral: pickCollateral(utxos),
  };
}
