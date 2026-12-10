use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Script, VerificationKey}
use imprest/types.{PolicyConfig, ada}

fn all_distinct(items: List<a>) -> Bool {
  list.length(list.unique(items)) == list.length(items)
}

fn ada_cap_covers_fee(config: PolicyConfig) -> Bool {
  when pairs.get_first(config.budgets, ada) is {
    Some(cap) -> cap >= config.max_tx_fee
    None -> False
  }
}

fn is_key_address(address: Address) -> Bool {
  when address.payment_credential is {
    VerificationKey(_) -> True
    Script(_) -> False
  }
}

pub fn config_valid(data: Data) -> Bool {
  expect config: PolicyConfig = data
  let payroll = config.payroll
  and {
    all_distinct(pairs.keys(config.budgets)),
    list.all(pairs.values(config.budgets), fn(cap) { cap >= 0 }),
    ada_cap_covers_fee(config),
    config.max_tx_fee > 0,
    all_distinct(config.payees),
    list.all(config.payees, is_key_address),
    all_distinct(payroll.employees),
    payroll.min_duration > 0,
    payroll.min_duration <= payroll.max_duration,
    payroll.start_margin >= 0,
    payroll.recovery_grace > 0,
    all_distinct(config.funders),
  }
}
