use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types as settings_types
use contracts_library/smart_wallet/types as wallet_types
use contracts_library/vesting/types as vesting_types
use imprest/types.{
  AssetClass, BudgetParams, DepositParams, PayrollRules, PolicyConfig,
  PolicyState, ada, settings_token_name,
}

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

pub const funder_key: VerificationKeyHash =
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

pub const budget_hash: ScriptHash =
  #"a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7"

pub const deposit_hash: ScriptHash =
  #"a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8"

const reference_hash: ScriptHash =
  #"a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9"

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

pub fn state() -> PolicyState {
  PolicyState { period: 259_200_000, spent: [], owed: [] }
}

fn funds() -> Assets {
  assets.from_lovelace(1_000_000_000)
    |> assets.add(usdm.policy, usdm.name, 1_000_000_000)
}

pub fn wallet_output(value: Assets, policy_state: PolicyState) -> Output {
  let budget_data: Data = policy_state
  let deposit_data: Data = 0
  Output {
    address: Address {
      payment_credential: Script(wallet_hash),
      stake_credential: Some(Inline(Script(reference_hash))),
    },
    value: assets.add(value, wallet_hash, params().wallet_token_name, 1),
    datum: InlineDatum(
      wallet_types.WalletDatum {
        spenders: [Pair(budget_hash, budget_data)],
        depositors: [Pair(deposit_hash, deposit_data)],
      },
    ),
    reference_script: None,
  }
}

pub fn wallet_input(policy_state: PolicyState) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0101010101010101010101010101010101010101010101010101010101010101",
      output_index: 0,
    },
    output: wallet_output(funds(), policy_state),
  }
}

fn settings_input(policy: PolicyId, current: Data, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: #"0202020202020202020202020202020202020202020202020202020202020202",
      output_index: index,
    },
    output: Output {
      address: Address {
        payment_credential: Script(policy),
        stake_credential: None,
      },
      value: assets.from_lovelace(5_000_000)
        |> assets.add(policy, settings_token_name, 1),
      datum: InlineDatum(
        settings_types.SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

pub fn settings_inputs(
  members: List<VerificationKeyHash>,
  policy_config: PolicyConfig,
) -> List<Input> {
  let wallet_config: Data = wallet_types.WalletConfig { members, threshold: 1 }
  let policy_data: Data = policy_config
  [
    settings_input(account_settings_policy, wallet_config, 0),
    settings_input(policy_settings_policy, policy_data, 1),
  ]
}

pub fn pay_tx(outputs: List<Output>, next: PolicyState, fee: Int) -> Transaction {
  let paid_out = list.foldl(
    outputs,
    assets.from_lovelace(fee),
    fn(output, total) { assets.merge(total, output.value) },
  )
  let change = assets.merge(funds(), assets.negate(paid_out))
  Transaction {
    ..placeholder,
    inputs: [wallet_input(state())],
    reference_inputs: settings_inputs([hot_key], config()),
    outputs: [wallet_output(change, next), ..outputs],
    fee,
    withdrawals: [Pair(Script(budget_hash), 0)],
    validity_range: interval.between(172_801_000, 173_401_000),
    extra_signatories: [hot_key],
  }
}

pub fn deposit_params() -> DepositParams {
  DepositParams {
    wallet: Script(wallet_hash),
    wallet_token_name: "wallet",
    policy_settings_policy,
  }
}

pub fn deposit_tx(
  added: Assets,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  let funder_input = Input {
    output_reference: OutputReference {
      transaction_id: #"0303030303030303030303030303030303030303030303030303030303030303",
      output_index: 0,
    },
    output: Output {
      address: Address {
        payment_credential: VerificationKey(funder_key),
        stake_credential: None,
      },
      value: added,
      datum: NoDatum,
      reference_script: None,
    },
  }
  Transaction {
    ..placeholder,
    inputs: [wallet_input(state()), funder_input],
    reference_inputs: settings_inputs([hot_key], config()),
    outputs: [wallet_output(assets.merge(funds(), added), state())],
    withdrawals: [Pair(Script(deposit_hash), 0)],
    extra_signatories: signers,
  }
}
