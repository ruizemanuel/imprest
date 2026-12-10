use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{DatumHash, InlineDatum, NoDatum, Output}
use contracts_library/vesting/types as vesting_types
use imprest/fixture.{
  config, hot_key, params, payroll_output, settlement_output, usdm,
  vendor_output,
}
use imprest/outputs.{
  Continuation, Payment, Payroll, Settlement, classify, payment_valid,
  payroll_valid, settlement_valid,
}
use imprest/types.{AssetClass, BudgetParams, PayrollRules, ada}

const stranger_key: VerificationKeyHash =
  #"99999999999999999999999999999999999999999999999999999999"

const lower: Int = 1_700_000_000_000

const upper: Int = 1_700_000_060_000

const start: Int = 1_700_000_030_000

const day: Int = 86_400_000

fn paid_to(address: Address) -> Output {
  Output { ..vendor_output(2_000_000), address }
}

fn with_stake(address: Address) -> Address {
  Address {
    ..address,
    stake_credential: Some(Inline(VerificationKey(stranger_key))),
  }
}

fn payees() -> List<Address> {
  config().payees
}

fn rules() -> PayrollRules {
  config().payroll
}

fn bundle() -> List<vesting_types.VestedAsset> {
  [
    vesting_types.VestedAsset {
      policy: ada.policy,
      name: ada.name,
      total: 5_000_000,
    },
    vesting_types.VestedAsset {
      policy: usdm.policy,
      name: usdm.name,
      total: 2_000_000,
    },
  ]
}

fn schedule(start: Int, duration: Int, delay: Int) -> Output {
  payroll_output(start, start + duration, start + duration + delay, bundle())
}

fn valid_payroll() -> Output {
  schedule(start, 7 * day, day)
}

fn payroll_ok(output: Output) -> Bool {
  payroll_valid(output, params(), rules(), [hot_key], lower, upper)
}

fn with_datum(
  output: Output,
  change: fn(vesting_types.VestingDatum) -> vesting_types.VestingDatum,
) -> Output {
  expect InlineDatum(data) = output.datum
  expect datum: vesting_types.VestingDatum = data
  Output { ..output, datum: InlineDatum(change(datum)) }
}

fn whole() -> Pairs<AssetClass, Int> {
  [Pair(ada, 2_000_000), Pair(usdm, 3_000_000)]
}

fn fee_value(lovelace: Int, usdm_amount: Int) -> Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(usdm.policy, usdm.name, usdm_amount)
}

fn settled(output: Output) -> Bool {
  settlement_valid(output, whole(), params().settle_min_lovelace)
}

test classify_continuation() {
  let output = paid_to(
    Address { payment_credential: params().wallet, stake_credential: None },
  )
  classify(output, params()) == Continuation
}

test classify_continuation_ignores_stake_credential() {
  let output = paid_to(
    with_stake(
      Address { payment_credential: params().wallet, stake_credential: None },
    ),
  )
  classify(output, params()) == Continuation
}

test classify_settlement() {
  classify(settlement_output(fee_value(2_000_000, 3_000_000)), params()) == Settlement
}

test classify_payroll() {
  classify(valid_payroll(), params()) == Payroll
}

test classify_payroll_with_stake_credential() {
  let output = valid_payroll()
  classify(Output { ..output, address: with_stake(output.address) }, params()) == Payroll
}

test classify_payment() {
  classify(vendor_output(2_000_000), params()) == Payment
}

test classify_unlisted_address_is_payment() {
  let output = paid_to(
    Address {
      payment_credential: VerificationKey(stranger_key),
      stake_credential: None,
    },
  )
  classify(output, params()) == Payment
}

test classify_fee_key_with_stake_credential_is_payment() {
  classify(paid_to(with_stake(params().fee_address)), params()) == Payment
}

test classify_wallet_before_fee_address() {
  let at_wallet = Address {
    payment_credential: params().wallet,
    stake_credential: None,
  }
  let shared = BudgetParams { ..params(), fee_address: at_wallet }
  classify(paid_to(at_wallet), shared) == Continuation
}

test classify_fee_address_before_vesting() {
  let at_vesting = Address {
    payment_credential: Script(params().vesting_hash),
    stake_credential: None,
  }
  let shared = BudgetParams { ..params(), fee_address: at_vesting }
  classify(paid_to(at_vesting), shared) == Settlement
}

test payment_accepts_payee() {
  payment_valid(vendor_output(2_000_000), payees(), [hot_key])
}

test payment_accepts_payee_with_stake_credential() {
  expect [_, contractor] = payees()
  payment_valid(paid_to(contractor), payees(), [hot_key])
}

test payment_rejects_unknown_address() {
  let output = paid_to(
    Address {
      payment_credential: VerificationKey(stranger_key),
      stake_credential: None,
    },
  )
  !payment_valid(output, payees(), [hot_key])
}

test payment_rejects_same_key_other_stake() {
  let output = vendor_output(2_000_000)
  !payment_valid(paid_to(with_stake(output.address)), payees(), [hot_key])
}

test payment_rejects_payee_without_its_stake_credential() {
  expect [_, contractor] = payees()
  let output = paid_to(Address { ..contractor, stake_credential: None })
  !payment_valid(output, payees(), [hot_key])
}

test payment_rejects_member() {
  let output = vendor_output(2_000_000)
  expect VerificationKey(vendor) = output.address.payment_credential
  and {
    payment_valid(output, payees(), [hot_key]),
    !payment_valid(output, payees(), [hot_key, vendor]),
  }
}

test payment_rejects_datum() {
  let output = Output { ..vendor_output(2_000_000), datum: InlineDatum(0) }
  !payment_valid(output, payees(), [hot_key])
}

test payment_rejects_datum_hash() {
  let output = Output {
    ..vendor_output(2_000_000),
    datum: DatumHash(
      #"0000000000000000000000000000000000000000000000000000000000000000",
    ),
  }
  !payment_valid(output, payees(), [hot_key])
}

test payment_rejects_reference_script() {
  let output = Output {
    ..vendor_output(2_000_000),
    reference_script: Some(
      #"00000000000000000000000000000000000000000000000000000000",
    ),
  }
  !payment_valid(output, payees(), [hot_key])
}

test payroll_accepts_fixture() {
  payroll_ok(valid_payroll())
}

test payroll_accepts_start_at_lower() {
  payroll_ok(schedule(lower, 7 * day, day))
}

test payroll_accepts_start_at_upper_plus_margin() {
  payroll_ok(schedule(upper + rules().start_margin, 7 * day, day))
}

test payroll_accepts_range_equal_to_margin() {
  payroll_valid(
    valid_payroll(),
    params(),
    rules(),
    [hot_key],
    lower,
    lower + rules().start_margin,
  )
}

test payroll_accepts_min_duration() {
  payroll_ok(schedule(start, rules().min_duration, day))
}

test payroll_accepts_max_duration() {
  payroll_ok(schedule(start, rules().max_duration, day))
}

test payroll_accepts_recovery_one_after_end() {
  payroll_ok(schedule(start, 7 * day, 1))
}

test payroll_accepts_recovery_at_grace() {
  payroll_ok(schedule(start, 7 * day, rules().recovery_grace))
}

test payroll_accepts_literal_value() {
  let value = assets.from_lovelace(5_000_000)
    |> assets.add(usdm.policy, usdm.name, 2_000_000)
  payroll_ok(Output { ..valid_payroll(), value })
}

test payroll_rejects_start_before_lower() {
  !payroll_ok(schedule(lower - 1, 7 * day, day))
}

test payroll_rejects_start_after_margin() {
  !payroll_ok(schedule(upper + rules().start_margin + 1, 7 * day, day))
}

test payroll_rejects_wide_range() {
  !payroll_valid(
    valid_payroll(),
    params(),
    rules(),
    [hot_key],
    lower,
    lower + rules().start_margin + 1,
  )
}

test payroll_rejects_short() {
  !payroll_ok(schedule(start, rules().min_duration - 1, day))
}

test payroll_rejects_long() {
  !payroll_ok(schedule(start, rules().max_duration + 1, day))
}

test payroll_rejects_recovery_at_end() {
  !payroll_ok(schedule(start, 7 * day, 0))
}

test payroll_rejects_recovery_after_grace() {
  !payroll_ok(schedule(start, 7 * day, rules().recovery_grace + 1))
}

test payroll_rejects_other_locker() {
  let output = with_datum(
    valid_payroll(),
    fn(datum) {
      vesting_types.VestingDatum {
        ..datum,
        locker: VerificationKey(stranger_key),
      }
    },
  )
  !payroll_ok(output)
}

test payroll_rejects_unknown_beneficiary() {
  let output = with_datum(
    valid_payroll(),
    fn(datum) {
      vesting_types.VestingDatum {
        ..datum,
        beneficiary: VerificationKey(stranger_key),
      }
    },
  )
  !payroll_ok(output)
}

test payroll_rejects_member() {
  let output = with_datum(
    valid_payroll(),
    fn(datum) {
      vesting_types.VestingDatum {
        ..datum,
        beneficiary: VerificationKey(hot_key),
      }
    },
  )
  let employed = PayrollRules {
    ..rules(),
    employees: [VerificationKey(hot_key)],
  }
  and {
    payroll_valid(output, params(), employed, [], lower, upper),
    !payroll_valid(output, params(), employed, [hot_key], lower, upper),
  }
}

test payroll_rejects_ada_outside_bundle() {
  let output = payroll_output(
    start,
    start + 7 * day,
    start + 8 * day,
    [
      vesting_types.VestedAsset {
        policy: usdm.policy,
        name: usdm.name,
        total: 2_000_000,
      },
    ],
  )
  let lovelace = assets.add(output.value, ada.policy, ada.name, 2_000_000)
  !payroll_ok(Output { ..output, value: lovelace })
}

test payroll_rejects_extra_lovelace() {
  let output = valid_payroll()
  let value = assets.add(output.value, ada.policy, ada.name, 1)
  !payroll_ok(Output { ..output, value })
}

test payroll_rejects_lovelace_below_total() {
  let output = valid_payroll()
  let value = assets.add(output.value, ada.policy, ada.name, -1)
  !payroll_ok(Output { ..output, value })
}

test payroll_rejects_token_outside_bundle() {
  let output = valid_payroll()
  let value = assets.add(output.value, stranger_key, "TOKEN", 1)
  !payroll_ok(Output { ..output, value })
}

test payroll_rejects_token_below_total() {
  let output = valid_payroll()
  let value = assets.add(output.value, usdm.policy, usdm.name, -1)
  !payroll_ok(Output { ..output, value })
}

test payroll_rejects_unsorted_bundle() {
  let output = payroll_output(
    start,
    start + 7 * day,
    start + 8 * day,
    list.reverse(bundle()),
  )
  !payroll_ok(output)
}

test payroll_rejects_duplicate_asset() {
  let entry = vesting_types.VestedAsset {
    policy: usdm.policy,
    name: usdm.name,
    total: 1_000_000,
  }
  let output = payroll_output(
    start,
    start + 7 * day,
    start + 8 * day,
    [entry, entry],
  )
  and {
    assets.quantity_of(output.value, usdm.policy, usdm.name) == 2_000_000,
    !payroll_ok(output),
  }
}

test payroll_rejects_other_script() {
  let output = valid_payroll()
  let elsewhere = Address {
    ..output.address,
    payment_credential: params().quorum,
  }
  !payroll_ok(Output { ..output, address: elsewhere })
}

test payroll_rejects_stake_credential() {
  let output = valid_payroll()
  !payroll_ok(Output { ..output, address: with_stake(output.address) })
}

test payroll_rejects_no_datum() {
  !payroll_ok(Output { ..valid_payroll(), datum: NoDatum })
}

test payroll_rejects_datum_hash() {
  let output = Output {
    ..valid_payroll(),
    datum: DatumHash(
      #"0000000000000000000000000000000000000000000000000000000000000000",
    ),
  }
  !payroll_ok(output)
}

test payroll_rejects_reference_script() {
  let output = Output {
    ..valid_payroll(),
    reference_script: Some(
      #"00000000000000000000000000000000000000000000000000000000",
    ),
  }
  !payroll_ok(output)
}

test payroll_rejects_undecodable_datum() fail {
  payroll_ok(Output { ..valid_payroll(), datum: InlineDatum(42) })
}

test settlement_accepts_exact() {
  settled(settlement_output(fee_value(2_000_000, 3_000_000)))
}

test settlement_accepts_lovelace_within_margin() {
  settled(settlement_output(fee_value(2_000_001, 3_000_000)))
}

test settlement_accepts_lovelace_at_margin() {
  let lovelace = 2_000_000 + params().settle_min_lovelace
  settled(settlement_output(fee_value(lovelace, 3_000_000)))
}

test settlement_accepts_token_only_fee() {
  let min = params().settle_min_lovelace
  settlement_valid(
    settlement_output(fee_value(min, 3_000_000)),
    [Pair(usdm, 3_000_000)],
    min,
  )
}

test settlement_accepts_ada_only_fee() {
  let min = params().settle_min_lovelace
  settlement_valid(
    settlement_output(assets.from_lovelace(2_000_000)),
    [Pair(ada, 2_000_000)],
    min,
  )
}

test settlement_rejects_short_token() {
  !settled(settlement_output(fee_value(2_000_000, 2_999_999)))
}

test settlement_rejects_excess_token() {
  !settled(settlement_output(fee_value(2_000_000, 3_000_001)))
}

test settlement_rejects_missing_token() {
  !settled(settlement_output(assets.from_lovelace(2_000_000)))
}

test settlement_rejects_extra_asset() {
  let value = assets.add(
    fee_value(2_000_000, 3_000_000),
    stranger_key,
    "TOKEN",
    1,
  )
  !settled(settlement_output(value))
}

test settlement_rejects_token_not_owed() {
  let min = params().settle_min_lovelace
  !settlement_valid(
    settlement_output(fee_value(2_000_000, 1)),
    [Pair(ada, 2_000_000)],
    min,
  )
}

test settlement_rejects_lovelace_above_margin() {
  let lovelace = 2_000_000 + params().settle_min_lovelace + 1
  !settled(settlement_output(fee_value(lovelace, 3_000_000)))
}

test settlement_rejects_lovelace_below_whole() {
  !settled(settlement_output(fee_value(1_999_999, 3_000_000)))
}

test settlement_rejects_datum() {
  let output = Output {
    ..settlement_output(fee_value(2_000_000, 3_000_000)),
    datum: InlineDatum(0),
  }
  !settled(output)
}

test settlement_rejects_datum_hash() {
  let output = Output {
    ..settlement_output(fee_value(2_000_000, 3_000_000)),
    datum: DatumHash(
      #"0000000000000000000000000000000000000000000000000000000000000000",
    ),
  }
  !settled(output)
}

test settlement_rejects_reference_script() {
  let output = Output {
    ..settlement_output(fee_value(2_000_000, 3_000_000)),
    reference_script: Some(
      #"00000000000000000000000000000000000000000000000000000000",
    ),
  }
  !settled(output)
}
