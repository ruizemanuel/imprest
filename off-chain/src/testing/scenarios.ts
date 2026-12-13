import { type Credential, sortVestingBundle } from "@contracts-library/meshjs";
import { minCoin, output, type Protocol } from "@meshsdk/core";

import type { Payment } from "../accounting.js";
import type { AssetAmount, AssetClass, PolicyConfig } from "../data.js";

const ONE_ADA = 1_000_000n;
const DAY = 86_400_000;
const SETTLING_PAYMENT = 600n * ONE_ADA;
const TOKEN_AMOUNT = 1_000n;

export const W3_TOKENS = 3;

export type PayingAccount = {
  payee: string;
  employee: Credential;
  locker: Credential;
  tokens: readonly AssetClass[];
  params: Protocol;
};

const ada = (amount: bigint): AssetAmount => ({ asset: { policyId: "", assetName: "" }, amount });

export function payingAccount(
  config: PolicyConfig,
  locker: Credential,
  params: Protocol,
): PayingAccount {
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
  return {
    payee: config.payees[config.payees.length - 1]!,
    employee: config.payroll.employees[config.payroll.employees.length - 1]!,
    locker,
    tokens,
    params,
  };
}

export function vendorPayment(
  a: Pick<PayingAccount, "payee" | "params">,
  carried: readonly AssetClass[],
  lovelace?: bigint,
): Payment {
  const held = Object.fromEntries(
    carried.map(({ policyId, assetName }) => [policyId + assetName, TOKEN_AMOUNT]),
  );
  const value = { lovelace: 2n * ONE_ADA, ...held };
  const usual =
    carried.length > 0 ? minCoin(output({ address: a.payee, value }), a.params) : value.lovelace;
  return {
    kind: "vendor",
    address: a.payee,
    assets: [ada(lovelace ?? usual), ...carried.map((asset) => ({ asset, amount: TOKEN_AMOUNT }))],
  };
}

export function vendorPayments(a: PayingAccount, n: number, tokens: number, settle: boolean): Payment[] {
  const carried = a.tokens.slice(0, tokens);
  return Array.from({ length: n }, (_, k) =>
    vendorPayment(a, carried, k === 0 && settle ? SETTLING_PAYMENT : undefined),
  );
}

export function vestings(a: PayingAccount, n: number, now: number, settle: boolean): Payment[] {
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
        locker: a.locker,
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
