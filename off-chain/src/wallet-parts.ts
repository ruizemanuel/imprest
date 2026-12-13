import { core, type UTxO } from "@meshsdk/core";

const lovelaceOf = (utxo: UTxO) =>
  BigInt(utxo.output.amount.find(({ unit }) => unit === "lovelace")?.quantity ?? "0");

export function paymentKeyOf(address: string): string | undefined {
  const payment = core.Address.fromString(address)?.getProps().paymentPart;
  return payment?.type === core.CredentialType.KeyHash ? String(payment.hash) : undefined;
}

// The ledger takes collateral only from an address paid to a key.
export function collateralCandidates(utxos: readonly UTxO[], minLovelace = 0n): UTxO[] {
  return utxos
    .filter(
      (utxo) =>
        utxo.output.amount.every(({ unit }) => unit === "lovelace") &&
        utxo.output.scriptRef === undefined &&
        paymentKeyOf(utxo.output.address) !== undefined &&
        lovelaceOf(utxo) >= minLovelace,
    )
    .sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : lovelaceOf(a) > lovelaceOf(b) ? 1 : 0));
}
