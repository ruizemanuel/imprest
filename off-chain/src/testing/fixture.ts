import { core } from "@meshsdk/core";

import type { AssetClass, BudgetParams, DepositParams, PolicyConfig, PolicyState } from "../data.js";

export const ADA: AssetClass = { policyId: "", assetName: "" };

const ROLE_PREFIX = { payee: "b0", stake: "b1", employee: "b2", funder: "b3" } as const;

export function keyHash(role: keyof typeof ROLE_PREFIX, k: number): string {
  return ROLE_PREFIX[role] + k.toString(16).padStart(54, "0");
}

export function keyAddress(k: number, networkId: 0 | 1 = 0): string {
  return core
    .buildBaseAddress(networkId, keyHash("payee", k) as never, keyHash("stake", k) as never)
    .toAddress()
    .toBech32();
}

export const USDM: AssetClass = { policyId: "c0".repeat(28), assetName: "5553444d" };

export function certificatesOf(txHex: string): [string, string][] {
  const certs = core.deserializeTx(txHex).body().certs()?.values() ?? [];
  return certs.map((cert) => {
    const { __typename, stakeCredential } = cert.toCore() as {
      __typename: string;
      stakeCredential: { hash: string };
    };
    return [__typename, stakeCredential.hash];
  });
}

export const ADDRESSES = {
  vendor: "addr_test1vzcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvgja9grw",
  contractor:
    "addr_test1qzet9v4jk2et9v4jk2et9v4jk2et9v4jk2et9v4jk2et9v4nkwem8vankwem8vankwem8vankwem8vankwem8vankwesrgmyuq",
  fee: "addr_test1vrclru0378clru0378clru0378clru0378clru0378clrug8swlp3",
  script: "addr_test1wrqurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qursg4gp8vn",
  scriptWithStake:
    "addr_test1xrpv9skzctpv9skzctpv9skzctpv9skzctpv9skzctpv9skrc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rc0psw6durn",
  keyWithScriptStake:
    "addr_test1yrzvf3xycnzvf3xycnzvf3xycnzvf3xycnzvf3xycnzvf3x9chzut3w9chzut3w9chzut3w9chzut3w9chzut3w9chzsxrtrad",
  pointer: "addr_test1gzcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvvpnz75xxcrk6yal2",
  reward: "stake_test1uzem8vankwem8vankwem8vankwem8vankwem8vankwem8vc3w9w4g",
} as const;

export const MAINNET_ADDRESSES = {
  vendor: "addr1vxcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvd3kxcmrvgf435vt",
  contractor:
    "addr1qxet9v4jk2et9v4jk2et9v4jk2et9v4jk2et9v4jk2et9v4nkwem8vankwem8vankwem8vankwem8vankwem8vankwesq7xysl",
  script: "addr1w8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qursgwq4mrk",
} as const;

export const WALLET_TOKEN_NAME = "77616c6c6574";

export function fixtureConfig(): PolicyConfig {
  return {
    budgets: [
      { asset: ADA, amount: 100_000_000n },
      { asset: USDM, amount: 500_000_000n },
    ],
    payees: [ADDRESSES.vendor, ADDRESSES.contractor],
    payroll: {
      employees: [{ kind: "key", hash: "d1".repeat(28) }],
      minDuration: 86_400_000,
      maxDuration: 2_678_400_000,
      startMargin: 3_600_000,
      recoveryGrace: 2_592_000_000,
    },
    maxTxFee: 1_000_000n,
    funders: ["e1".repeat(28)],
  };
}

export function fixtureState(): PolicyState {
  return { period: 259_200_000, spent: [], owed: [] };
}

export function busyState(): PolicyState {
  return {
    period: 345_600_000,
    spent: [
      { asset: ADA, amount: 5_000_000n },
      { asset: USDM, amount: 20_000_000n },
    ],
    owed: [
      { asset: ADA, amount: 10_000_000n },
      { asset: USDM, amount: 40_000_000n },
    ],
  };
}

export function fixtureParams(): BudgetParams {
  return {
    wallet: { kind: "script", hash: "a2".repeat(28) },
    walletTokenName: WALLET_TOKEN_NAME,
    accountSettingsPolicy: "a5".repeat(28),
    policySettingsPolicy: "a6".repeat(28),
    interval: 86_400_000,
    vestingHash: "a3".repeat(28),
    quorum: { kind: "script", hash: "a4".repeat(28) },
    feeBps: 20,
    feeAddress: ADDRESSES.fee,
    settleThresholds: [
      { asset: ADA, amount: 1_000_000n },
      { asset: USDM, amount: 1_000_000n },
    ],
    settleMinLovelace: 1_500_000n,
  };
}

export function fixtureDepositParams(): DepositParams {
  return {
    wallet: { kind: "script", hash: "a2".repeat(28) },
    walletTokenName: WALLET_TOKEN_NAME,
    policySettingsPolicy: "a6".repeat(28),
  };
}

export const BUDGET_HASH = "a7".repeat(28);
export const DEPOSIT_HASH = "a8".repeat(28);
export const NEXT_APPLY = 1_800_000_000_000;

export const AIKEN_CBOR = {
  config:
    "d8799fa2d8799f4040ff1a05f5e100d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a1dcd65009fd8799fd8799f581cb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1ffd87a80ffd8799fd8799f581cb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2ffd8799fd8799fd8799f581cb3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3ffffffffffd8799f9fd8799f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1ffff1a05265c001a9fa524001a0036ee801a9a7ec800ff1a000f42409f581ce1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1ffff",
  state: "d8799f1a0f731400a0a0ff",
  busyState:
    "d8799f1a14997000a2d8799f4040ff1a004c4b40d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a01312d00a2d8799f4040ff1a00989680d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a02625a00ff",
  emptyState: "d8799f00a0a0ff",
  params:
    "d8799fd87a9f581ca2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2ff4677616c6c6574581ca5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5581ca6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a61a05265c00581ca3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3d87a9f581ca4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4ff14d8799fd8799f581cf1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1ffd87a80ffa2d8799f4040ff1a000f4240d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a000f42401a0016e360ff",
  depositParams:
    "d8799fd87a9f581ca2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2ff4677616c6c6574581ca6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6ff",
  walletDatum:
    "d8799fa1581ca7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7d8799f1a14997000a2d8799f4040ff1a004c4b40d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a01312d00a2d8799f4040ff1a00989680d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a02625a00ffa1581ca8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a800ff",
  pendingSettings:
    "d8799fd8799fa2d8799f4040ff1a05f5e100d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a1dcd65009fd8799fd8799f581cb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1ffd87a80ffd8799fd8799f581cb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2ffd8799fd8799fd8799f581cb3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3ffffffffffd8799f9fd8799f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1ffff1a05265c001a9fa524001a0036ee801a9a7ec800ff1a000f42409f581ce1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1ffffd8799fd8799fa2d8799f4040ff1a05f5e100d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a1dcd65009fd8799fd8799f581cb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1ffd87a80ffd8799fd8799f581cb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2ffd8799fd8799fd8799f581cb3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3ffffffffffd8799f9fd8799f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1ffff1a05265c001a9fa524001a0036ee801a9a7ec800ff1a000f42409f581ce1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1ffffffd8799f1b000001a3185c5000ffff",
  idleSettings:
    "d8799fd8799fa2d8799f4040ff1a05f5e100d8799f581cc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0445553444dff1a1dcd65009fd8799fd8799f581cb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1ffd87a80ffd8799fd8799f581cb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2ffd8799fd8799fd8799f581cb3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3ffffffffffd8799f9fd8799f581cd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1ffff1a05265c001a9fa524001a0036ee801a9a7ec800ff1a000f42409f581ce1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1ffffd87a80d87a80ff",
} as const;

export function markedInvalid(txHex: string): string {
  return core.Transaction.fromCore({ ...core.deserializeTx(txHex).toCore(), isValid: false }).toCbor();
}

export function collateralReturnedTo(txHex: string, address: string): string {
  const tx = core.deserializeTx(txHex);
  const body = tx.body();
  const returned = body.collateralReturn();
  if (returned === undefined) throw new Error("The transaction has no collateral return");
  body.setCollateralReturn(new core.TransactionOutput(core.Address.fromBech32(address), returned.amount()));
  tx.setBody(body);
  return tx.toCbor();
}
