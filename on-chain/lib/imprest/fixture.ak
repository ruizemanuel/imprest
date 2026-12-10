use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{InlineDatum, NoDatum, Output}
use contracts_library/vesting/types as vesting_types
use imprest/types.{AssetClass, BudgetParams, PayrollRules, PolicyConfig, ada}

pub const hot_key: VerificationKeyHash =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

pub const usdm: AssetClass =
  AssetClass {
    policy: #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0",
    name: "USDM",
  }

const vendor_key: VerificationKeyHash =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const contractor_key: VerificationKeyHash =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const contractor_stake_key: VerificationKeyHash =
  #"b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3"

const employee_key: VerificationKeyHash =
  #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"

const funder_key: VerificationKeyHash =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

const fee_key: VerificationKeyHash =
  #"f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"

const wallet_hash: ScriptHash =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

const vesting_script_hash: ScriptHash =
  #"a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3"

const quorum_hash: ScriptHash =
  #"a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4"

const account_settings_policy: PolicyId =
  #"a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5"

const policy_settings_policy: PolicyId =
  #"a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6a6"

pub fn config() -> PolicyConfig {
  PolicyConfig {
    budgets: [Pair(ada, 100_000_000), Pair(usdm, 500_000_000)],
    payees: [
      Address {
        payment_credential: VerificationKey(vendor_key),
        stake_credential: None,
      },
      Address {
        payment_credential: VerificationKey(contractor_key),
        stake_credential: Some(Inline(VerificationKey(contractor_stake_key))),
      },
    ],
    payroll: PayrollRules {
      employees: [VerificationKey(employee_key)],
      min_duration: 86_400_000,
      max_duration: 2_678_400_000,
      start_margin: 3_600_000,
      recovery_grace: 2_592_000_000,
    },
    max_tx_fee: 1_000_000,
    funders: [funder_key],
  }
}

pub fn params() -> BudgetParams {
  BudgetParams {
    wallet: Script(wallet_hash),
    wallet_token_name: "wallet",
    account_settings_policy,
    policy_settings_policy,
    interval: 86_400_000,
    vesting_hash: vesting_script_hash,
    quorum: Script(quorum_hash),
    fee_bps: 20,
    fee_address: Address {
      payment_credential: VerificationKey(fee_key),
      stake_credential: None,
    },
    settle_thresholds: [Pair(ada, 1_000_000), Pair(usdm, 1_000_000)],
    settle_min_lovelace: 1_500_000,
  }
}

pub fn vendor_output(lovelace: Int) -> Output {
  expect [vendor, ..] = config().payees
  Output {
    address: vendor,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn payroll_output(
  start: Int,
  end: Int,
  recovery: Int,
  bundle: List<vesting_types.VestedAsset>,
) -> Output {
  let datum = vesting_types.VestingDatum {
    beneficiary: VerificationKey(employee_key),
    locker: params().quorum,
    vesting: bundle,
    start_time: start,
    end_time: end,
    recovery_time: recovery,
  }
  Output {
    address: Address {
      payment_credential: Script(vesting_script_hash),
      stake_credential: None,
    },
    value: list.foldl(
      bundle,
      assets.zero,
      fn(asset, value) {
        assets.add(value, asset.policy, asset.name, asset.total)
      },
    ),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

pub fn settlement_output(value: Assets) -> Output {
  Output {
    address: params().fee_address,
    value,
    datum: NoDatum,
    reference_script: None,
  }
}
