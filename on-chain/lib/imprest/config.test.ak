use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/reference
use contracts_library/settings/types as settings_types
use imprest/config.{config_valid}
use imprest/fixture
use imprest/types.{PolicyConfig, PolicyState, ada, settings_token_name}

fn first_payee() -> Address {
  expect Some(payee) = list.head(fixture.config().payees)
  payee
}

test config_valid_accepts_fixture() {
  config_valid(fixture.config())
}

test config_accepts_ada_cap_equal_to_max_tx_fee() {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      budgets: [Pair(ada, config.max_tx_fee), Pair(fixture.usdm, 500_000_000)],
    },
  )
}

test config_accepts_zero_cap() {
  config_valid(
    PolicyConfig {
      ..fixture.config(),
      budgets: [Pair(ada, 100_000_000), Pair(fixture.usdm, 0)],
    },
  )
}

test config_accepts_equal_min_and_max_duration() {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payroll: types.PayrollRules {
        ..config.payroll,
        min_duration: config.payroll.max_duration,
      },
    },
  )
}

test config_accepts_zero_start_margin() {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payroll: types.PayrollRules { ..config.payroll, start_margin: 0 },
    },
  )
}

test config_rejects_duplicate_budget_asset() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      budgets: list.concat(config.budgets, [Pair(fixture.usdm, 1)]),
    },
  )
}

test config_rejects_negative_cap() fail {
  config_valid(
    PolicyConfig {
      ..fixture.config(),
      budgets: [Pair(ada, 100_000_000), Pair(fixture.usdm, -1)],
    },
  )
}

test config_rejects_missing_ada_budget() fail {
  config_valid(
    PolicyConfig {
      ..fixture.config(),
      budgets: [Pair(fixture.usdm, 500_000_000)],
    },
  )
}

test config_rejects_ada_cap_below_max_tx_fee() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      budgets: [
        Pair(ada, config.max_tx_fee - 1),
        Pair(fixture.usdm, 500_000_000),
      ],
    },
  )
}

test config_rejects_script_payee() fail {
  let config = fixture.config()
  let script_payee = Address {
    payment_credential: Script(
      #"f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1",
    ),
    stake_credential: None,
  }
  config_valid(
    PolicyConfig {
      ..config,
      payees: list.concat(config.payees, [script_payee]),
    },
  )
}

test config_rejects_duplicate_payee() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payees: list.concat(config.payees, [first_payee()]),
    },
  )
}

test config_rejects_duplicate_employee() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payroll: types.PayrollRules {
        ..config.payroll,
        employees: list.concat(
          config.payroll.employees,
          config.payroll.employees,
        ),
      },
    },
  )
}

test config_rejects_zero_min_duration() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payroll: types.PayrollRules { ..config.payroll, min_duration: 0 },
    },
  )
}

test config_rejects_min_above_max_duration() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payroll: types.PayrollRules {
        ..config.payroll,
        min_duration: config.payroll.max_duration + 1,
      },
    },
  )
}

test config_rejects_negative_start_margin() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payroll: types.PayrollRules { ..config.payroll, start_margin: -1 },
    },
  )
}

test config_rejects_zero_recovery_grace() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      payroll: types.PayrollRules { ..config.payroll, recovery_grace: 0 },
    },
  )
}

test config_rejects_zero_max_tx_fee() fail {
  config_valid(PolicyConfig { ..fixture.config(), max_tx_fee: 0 })
}

test config_rejects_duplicate_funder() fail {
  let config = fixture.config()
  config_valid(
    PolicyConfig {
      ..config,
      funders: list.concat(config.funders, config.funders),
    },
  )
}

test config_fails_on_wrong_shape() fail {
  config_valid(PolicyState { period: 0, spent: [], owed: [] })
}

const settings_policy: PolicyId =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const quorum: ScriptHash =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

fn launches(current: PolicyConfig) -> Bool {
  let seed = OutputReference {
    transaction_id: #"0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b",
    output_index: 0,
  }
  let seed_input = Input {
    output_reference: seed,
    output: Output {
      address: Address {
        payment_credential: Script(quorum),
        stake_credential: None,
      },
      value: assets.from_lovelace(10_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
  let launched = Output {
    address: Address {
      payment_credential: Script(settings_policy),
      stake_credential: None,
    },
    value: assets.from_lovelace(5_000_000)
      |> assets.add(settings_policy, settings_token_name, 1),
    datum: InlineDatum(
      settings_types.SettingsDatum { current, next: None, next_apply: None },
    ),
    reference_script: None,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [seed_input],
    outputs: [launched],
    mint: assets.from_asset(settings_policy, settings_token_name, 1),
    withdrawals: [Pair(Script(quorum), 0)],
  }
  reference.reference_mint(
    seed,
    Script(quorum),
    settings_token_name,
    settings_types.Mint { out_ix: 0 },
    settings_policy,
    tx,
    config_valid,
  )
}

test mint_rejects_invalid_initial_config() {
  and {
    launches(fixture.config()),
    !launches(
      PolicyConfig {
        ..fixture.config(),
        budgets: [Pair(ada, 100_000_000), Pair(fixture.usdm, -1)],
      },
    ),
  }
}
