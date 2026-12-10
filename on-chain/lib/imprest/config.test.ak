use aiken/collection/list
use cardano/address.{Address, Script}
use imprest/config.{config_valid}
use imprest/fixture
use imprest/types.{PolicyConfig, PolicyState, ada}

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
