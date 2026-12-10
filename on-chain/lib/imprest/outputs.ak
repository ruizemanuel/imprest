use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{InlineDatum, NoDatum, Output}
use contracts_library/vesting/linear.{bundle_well_formed}
use contracts_library/vesting/types as vesting_types
use imprest/accounting.{amount_of}
use imprest/types.{AssetClass, BudgetParams, PayrollRules, ada}

pub type OutputKind {
  Continuation
  Settlement
  Payroll
  Payment
}

pub fn classify(output: Output, params: BudgetParams) -> OutputKind {
  let credential = output.address.payment_credential
  if credential == params.wallet {
    Continuation
  } else if output.address == params.fee_address {
    Settlement
  } else if credential == Script(params.vesting_hash) {
    Payroll
  } else {
    Payment
  }
}

fn is_member(credential: Credential, members: List<VerificationKeyHash>) -> Bool {
  when credential is {
    VerificationKey(key) -> list.has(members, key)
    Script(_) -> False
  }
}

pub fn payment_valid(
  output: Output,
  payees: List<Address>,
  members: List<VerificationKeyHash>,
) -> Bool {
  and {
    list.has(payees, output.address),
    !is_member(output.address.payment_credential, members),
    output.datum == NoDatum,
    output.reference_script == None,
  }
}

fn bundle_value(bundle: List<vesting_types.VestedAsset>) -> Assets {
  list.foldl(
    bundle,
    assets.zero,
    fn(asset, value) {
      assets.add(value, asset.policy, asset.name, asset.total)
    },
  )
}

pub fn payroll_valid(
  output: Output,
  params: BudgetParams,
  rules: PayrollRules,
  members: List<VerificationKeyHash>,
  lower: Int,
  upper: Int,
) -> Bool {
  when output.datum is {
    InlineDatum(data) -> {
      expect datum: vesting_types.VestingDatum = data
      let duration = datum.end_time - datum.start_time
      and {
        output.address.payment_credential == Script(params.vesting_hash),
        output.address.stake_credential == None,
        output.reference_script == None,
        list.has(rules.employees, datum.beneficiary),
        !is_member(datum.beneficiary, members),
        datum.locker == params.quorum,
        upper - lower <= rules.start_margin,
        lower <= datum.start_time,
        datum.start_time <= upper + rules.start_margin,
        rules.min_duration <= duration,
        duration <= rules.max_duration,
        datum.end_time < datum.recovery_time,
        datum.recovery_time <= datum.end_time + rules.recovery_grace,
        bundle_well_formed(datum.vesting),
        // Anything outside the bundle's totals could be claimed at once.
        output.value == bundle_value(datum.vesting),
      }
    }
    _ -> False
  }
}

fn whole_assets(whole: Pairs<AssetClass, Int>) -> Assets {
  pairs.foldl(
    whole,
    assets.zero,
    fn(asset, quantity, value) {
      assets.add(value, asset.policy, asset.name, quantity)
    },
  )
}

pub fn settlement_valid(
  output: Output,
  whole: Pairs<AssetClass, Int>,
  settle_min_lovelace: Int,
) -> Bool {
  let whole_ada = amount_of(whole, ada)
  let lovelace = assets.lovelace_of(output.value)
  and {
    lovelace >= whole_ada,
    lovelace <= whole_ada + settle_min_lovelace,
    assets.without_lovelace(output.value) == assets.without_lovelace(
      whole_assets(whole),
    ),
    output.datum == NoDatum,
    output.reference_script == None,
  }
}
