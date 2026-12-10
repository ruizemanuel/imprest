use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Script}
use cardano/assets.{Assets}
use cardano/certificate.{Certificate}
use cardano/transaction.{Output, Transaction}
use contracts_library/settings/utils as settings_utils
use contracts_library/smart_wallet/utils as wallet_utils
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/fee_cap_logic.{
  fee_within_cap,
}
use contracts_library/smart_wallet/withdrawal_scripts/hidden_outflow_logic.{
  no_hidden_outflows,
}
use imprest/accounting.{
  accrue, add_amount, amount_of, fee_for_cap, fee_scale, period_end,
  settlement_due, split_owed, value_amounts,
}
use imprest/outputs.{
  Continuation, Payment, Payroll, Settlement, classify, payment_valid,
  payroll_valid, settlement_valid,
}
use imprest/types.{
  AssetClass, BudgetParams, PolicyConfig, PolicyState, ada, settings_token_name,
}

pub const max_fee_bps: Int = 100

pub const max_settle_min_lovelace: Int = 3_000_000

pub fn params_valid(params: BudgetParams) -> Bool {
  let thresholded = pairs.keys(params.settle_thresholds)
  let fee_credential = params.fee_address.payment_credential
  and {
    params.interval > 0,
    params.fee_bps >= 0,
    params.fee_bps <= max_fee_bps,
    list.length(list.unique(thresholded)) == list.length(thresholded),
    list.all(pairs.values(params.settle_thresholds), fn(t) { t > 0 }),
    list.has(thresholded, ada),
    params.settle_min_lovelace >= 0,
    params.settle_min_lovelace <= max_settle_min_lovelace,
    fee_credential != params.wallet,
    fee_credential != Script(params.vesting_hash),
  }
}

pub fn initial_state_valid(data: Data) -> Bool {
  let initial: Data = PolicyState { period: 0, spent: [], owed: [] }
  data == initial
}

pub fn validate_publish(
  certificate: Certificate,
  self: Transaction,
  params: BudgetParams,
) -> Bool {
  withdrawal.reference_publish(
    certificate,
    self,
    params.wallet,
    params.wallet_token_name,
    withdrawal.Spender,
    fn(data) { params_valid(params) && initial_state_valid(data) },
  )
}

// The wallet does not check the redeemer of this withdrawal, so a Sweep that
// spent the wallet would skip every check of Pay.
pub fn validate_sweep(self: Transaction, params: BudgetParams) -> Bool {
  !list.any(
    self.inputs,
    fn(input) { input.output.address.payment_credential == params.wallet },
  )
}

type Tally {
  paid: Assets,
  settlement: Option<Output>,
  outflows: Bool,
}

fn tally(
  outputs: List<Output>,
  params: BudgetParams,
  config: PolicyConfig,
  members: List<VerificationKeyHash>,
  lower: Int,
  upper: Int,
) -> Tally {
  list.foldl(
    outputs,
    Tally { paid: assets.zero, settlement: None, outflows: False },
    fn(output, sum) {
      when classify(output, params) is {
        Continuation -> sum
        Settlement -> {
          expect None = sum.settlement
          Tally { ..sum, settlement: Some(output), outflows: True }
        }
        Payroll -> {
          expect
            payroll_valid(output, params, config.payroll, members, lower, upper)
          Tally {
            ..sum,
            paid: assets.merge(sum.paid, output.value),
            outflows: True,
          }
        }
        Payment -> {
          expect payment_valid(output, config.payees, members)
          Tally {
            ..sum,
            paid: assets.merge(sum.paid, output.value),
            outflows: True,
          }
        }
      }
    },
  )
}

fn is_wallet(output: Output, params: BudgetParams) -> Bool {
  expect Script(wallet_hash) = params.wallet
  and {
    output.address.payment_credential == params.wallet,
    assets.has_nft(output.value, wallet_hash, params.wallet_token_name),
  }
}

fn within_budgets(
  charge: Pairs<AssetClass, Int>,
  spent: Pairs<AssetClass, Int>,
  budgets: Pairs<AssetClass, Int>,
) -> Bool {
  list.all(
    pairs.keys(charge),
    fn(asset) {
      when pairs.get_first(budgets, asset) is {
        Some(cap) -> amount_of(spent, asset) <= cap
        None -> False
      }
    },
  )
}

fn reserve_kept(
  output: Output,
  owed: Pairs<AssetClass, Int>,
  settle_min_lovelace: Int,
) -> Bool {
  let whole_ada = amount_of(owed, ada) / fee_scale
  and {
    assets.lovelace_of(output.value) >= whole_ada + settle_min_lovelace,
    list.all(
      owed,
      fn(entry) {
        let asset = entry.1st
        assets.quantity_of(output.value, asset.policy, asset.name) >= entry.2nd / fee_scale
      },
    ),
  }
}

pub fn validate_pay(
  self: Transaction,
  params: BudgetParams,
  own_hash: ScriptHash,
) -> Bool {
  expect [wallet_input] = self.inputs
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  expect state: PolicyState = withdrawal.own_withdrawal_data_in(
    self,
    params.wallet,
    params.wallet_token_name,
    own_hash,
  )
  let next = withdrawal.own_withdrawal_data(
    self,
    params.wallet,
    params.wallet_token_name,
    own_hash,
  )
  let members = wallet_utils.get_wallet_config(
    self,
    params.account_settings_policy,
    settings_token_name,
  ).members
  expect config: PolicyConfig = settings_utils.get_settings_datum(
    self,
    params.policy_settings_policy,
    settings_token_name,
  ).current
  expect Some(continuation) = list.find(
    self.outputs,
    fn(output) { is_wallet(output, params) },
  )

  let period = period_end(lower, params.interval)
  let within_period = if self.validity_range.upper_bound.is_inclusive {
    upper < period
  } else {
    upper <= period
  }

  let sum = tally(self.outputs, params, config, members, lower, upper)
  let paid = value_amounts(sum.paid)
  let accrued = accrue(state.owed, paid, params.fee_bps)
  let (extra, owed) = if settlement_due(accrued, params.settle_thresholds) {
    let (whole, rem) = split_owed(accrued)
    expect Some(settlement) = sum.settlement
    expect settlement_valid(settlement, whole, params.settle_min_lovelace)
    (assets.lovelace_of(settlement.value) - amount_of(whole, ada), rem)
  } else {
    expect None = sum.settlement
    (0, accrued)
  }

  let charge = pairs.map(
    paid,
    fn(_asset, quantity) { quantity + fee_for_cap(quantity, params.fee_bps) },
  )
    |> add_amount(ada, self.fee + extra)
  let base = if period == state.period {
    state.spent
  } else {
    []
  }
  let spent = pairs.foldl(
    charge,
    base,
    fn(asset, quantity, total) { add_amount(total, asset, quantity) },
  )
  let expected: Data = PolicyState { period, spent, owed }

  and {
    is_wallet(wallet_input.output, params),
    assets.is_zero(self.mint),
    within_period,
    period >= state.period,
    within_budgets(charge, spent, config.budgets),
    list.all(
      pairs.keys(paid),
      fn(asset) { pairs.has_key(params.settle_thresholds, asset) },
    ),
    sum.outflows,
    fee_within_cap(self, config.max_tx_fee),
    no_hidden_outflows(self),
    reserve_kept(continuation, owed, params.settle_min_lovelace),
    next == expected,
  }
}
