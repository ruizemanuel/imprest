use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential}
use cardano/transaction.{
  Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/vesting/types as vesting_types
use imprest/budget.{validate_pay, validate_publish, validate_sweep}
use imprest/fixture.{
  budget_hash, config, params, pay_tx, payroll_output, settlement_output, usdm,
  vendor_output, wallet_input, wallet_output,
}
use imprest/types.{BudgetParams, PolicyState, ada}

const stranger_key: VerificationKeyHash =
  #"99999999999999999999999999999999999999999999999999999999"

const period: Int = 259_200_000

fn pays(tx: Transaction) -> Bool {
  validate_pay(tx, params(), budget_hash)
}

fn from_state(tx: Transaction, previous: PolicyState) -> Transaction {
  Transaction { ..tx, inputs: [wallet_input(previous)] }
}

fn contractor_output(lovelace: Int) -> Output {
  expect [_, contractor] = config().payees
  Output { ..vendor_output(lovelace), address: contractor }
}

fn usdm_value(lovelace: Int, quantity: Int) -> Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(usdm.policy, usdm.name, quantity)
}

fn token_payment(lovelace: Int, quantity: Int) -> Output {
  Output { ..vendor_output(lovelace), value: usdm_value(lovelace, quantity) }
}

fn registers(candidate: BudgetParams) -> Bool {
  let initial = PolicyState { period: 0, spent: [], owed: [] }
  let tx = Transaction {
    ..placeholder,
    outputs: [wallet_output(assets.from_lovelace(10_000_000), initial)],
  }
  validate_publish(
    RegisterCredential { credential: Script(budget_hash), deposit: Never },
    tx,
    candidate,
  )
}

fn staked(credential: Credential) -> Address {
  Address {
    payment_credential: credential,
    stake_credential: Some(Inline(VerificationKey(stranger_key))),
  }
}

test pay_one_vendor() {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 10_220_000)],
    owed: [Pair(ada, 200_000_000)],
  }
  pays(pay_tx([vendor_output(10_000_000)], next, 200_000))
}

test pay_two_vendors_same_tx() {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 15_230_003)],
    owed: [Pair(ada, 300_000_040)],
  }
  let outputs = [vendor_output(10_000_001), contractor_output(5_000_001)]
  pays(pay_tx(outputs, next, 200_000))
}

test pay_payroll_vesting() {
  let bundle = [
    vesting_types.VestedAsset {
      policy: ada.policy,
      name: ada.name,
      total: 5_000_000,
    },
    vesting_types.VestedAsset {
      policy: usdm.policy,
      name: usdm.name,
      total: 100_000_000,
    },
  ]
  let vesting = payroll_output(
    173_000_000,
    2_765_000_000,
    2_851_400_000,
    bundle,
  )
  let next = PolicyState {
    period,
    spent: [Pair(ada, 5_210_000), Pair(usdm, 100_200_000)],
    owed: [Pair(ada, 100_000_000), Pair(usdm, 2_000_000_000)],
  }
  pays(pay_tx([vesting], next, 200_000))
}

test pay_token_counts_min_ada() {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 2_204_000), Pair(usdm, 50_100_000)],
    owed: [Pair(ada, 40_000_000), Pair(usdm, 1_000_000_000)],
  }
  pays(pay_tx([token_payment(2_000_000, 50_000_000)], next, 200_000))
}

test pay_accumulates_in_same_period() {
  let previous = PolicyState {
    period,
    spent: [Pair(ada, 30_000_000), Pair(usdm, 10_000_000)],
    owed: [Pair(ada, 600_000_000), Pair(usdm, 200_000_000)],
  }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 40_220_000), Pair(usdm, 10_000_000)],
    owed: [Pair(ada, 800_000_000), Pair(usdm, 200_000_000)],
  }
  pays(from_state(pay_tx([vendor_output(10_000_000)], next, 200_000), previous))
}

test pay_resets_in_new_period() {
  let previous = PolicyState {
    period: 172_800_000,
    spent: [Pair(ada, 90_000_000), Pair(usdm, 10_000_000)],
    owed: [Pair(ada, 600_000_000)],
  }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 10_220_000)],
    owed: [Pair(ada, 800_000_000)],
  }
  pays(from_state(pay_tx([vendor_output(10_000_000)], next, 200_000), previous))
}

test pay_exact_cap() {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 100_000_000)],
    owed: [Pair(ada, 1_990_019_960)],
  }
  pays(pay_tx([vendor_output(99_500_998)], next, 300_000))
}

test pay_settles_when_due() {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(usdm_value(1_200_000, 1_000_000)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 3_400_000), Pair(usdm, 50_100_000)],
    owed: [],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test pay_keeps_remainder_after_settlement() {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(ada, 123_456_789), Pair(usdm, 9_000_012_345)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(usdm_value(1_216_345, 1_000_001)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 3_404_000), Pair(usdm, 50_100_000)],
    owed: [Pair(ada, 6_789), Pair(usdm, 2_345)],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test pay_settlement_extra_counts_against_cap() {
  let previous = PolicyState {
    period,
    spent: [Pair(ada, 96_296_000)],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(usdm_value(1_504_000, 1_000_000)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 100_000_000), Pair(usdm, 50_100_000)],
    owed: [],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test sweep_without_wallet_input() {
  let input = Input {
    output_reference: OutputReference {
      transaction_id: #"0303030303030303030303030303030303030303030303030303030303030303",
      output_index: 0,
    },
    output: vendor_output(10_000_000),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [input],
    outputs: [vendor_output(16_800_000)],
    fee: 200_000,
    withdrawals: [Pair(Script(budget_hash), 7_000_000)],
  }
  validate_sweep(tx, params())
}

test publish_accepts_valid_params_and_initial_state() {
  registers(params())
}

test publish_rejects_fee_bps_above_100() {
  and {
    registers(BudgetParams { ..params(), fee_bps: 100 }),
    !registers(BudgetParams { ..params(), fee_bps: 101 }),
  }
}

test publish_rejects_fee_address_at_wallet() {
  !registers(BudgetParams { ..params(), fee_address: staked(params().wallet) })
}

test publish_rejects_fee_address_at_vesting() {
  let vesting = Script(params().vesting_hash)
  !registers(BudgetParams { ..params(), fee_address: staked(vesting) })
}

test publish_rejects_missing_ada_threshold() {
  let thresholds = [Pair(usdm, 1_000_000)]
  !registers(BudgetParams { ..params(), settle_thresholds: thresholds })
}
