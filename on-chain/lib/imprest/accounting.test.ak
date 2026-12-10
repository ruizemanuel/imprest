use aiken/collection/list
use aiken/fuzz
use cardano/assets.{PolicyId}
use imprest/accounting.{
  accrue, add_amount, amount_of, canonical, fee_for_cap, fee_scale, period_end,
  settlement_due, split_owed, value_amounts,
}
use imprest/fixture.{usdm}
use imprest/types.{AssetClass, ada}

const low_policy: PolicyId =
  #"01010101010101010101010101010101010101010101010101010101"

const high_policy: PolicyId =
  #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

fn universe() -> List<AssetClass> {
  [
    ada,
    AssetClass { policy: low_policy, name: "" },
    AssetClass { policy: low_policy, name: "a" },
    AssetClass { policy: low_policy, name: "ab" },
    AssetClass { policy: low_policy, name: "b" },
    usdm,
    AssetClass { policy: usdm.policy, name: "a" },
    AssetClass { policy: high_policy, name: "" },
  ]
}

fn amounts_over(
  assets: List<AssetClass>,
  quantity: Fuzzer<Int>,
) -> Fuzzer<Pairs<AssetClass, Int>> {
  when assets is {
    [] -> fuzz.constant([])
    [asset, ..rest] ->
      fuzz.map2(
        quantity,
        amounts_over(rest, quantity),
        fn(amount, tail) {
          if amount > 0 {
            [Pair(asset, amount), ..tail]
          } else {
            tail
          }
        },
      )
  }
}

fn small_amounts() -> Fuzzer<Pairs<AssetClass, Int>> {
  amounts_over(
    universe(),
    fuzz.either(fuzz.constant(0), fuzz.int_between(1, 1_000)),
  )
}

fn multiple_of_scale() -> Fuzzer<Int> {
  fuzz.map(fuzz.int_between(1, 1_000_000), fn(n) { n * fee_scale })
}

fn below_scale() -> Fuzzer<Int> {
  fuzz.int_between(1, fee_scale - 1)
}

fn large_quantity() -> Fuzzer<Int> {
  fuzz.int_between(1, 1_000_000_000_000_000)
}

fn paid_quantity() -> Fuzzer<Int> {
  fuzz.either4(
    fuzz.int_between(0, 10_000),
    fuzz.map(fuzz.int_between(0, 1_000_000), fn(n) { n * 500 }),
    fuzz.map(fuzz.int_between(0, 1_000_000), fn(n) { n * fee_scale }),
    fuzz.int_between(0, 1_000_000_000_000_000),
  )
}

fn wide_amounts() -> Fuzzer<Pairs<AssetClass, Int>> {
  amounts_over(
    universe(),
    fuzz.either4(
      fuzz.constant(0),
      below_scale(),
      multiple_of_scale(),
      large_quantity(),
    ),
  )
}

fn owed_amounts() -> Fuzzer<Pairs<AssetClass, Int>> {
  fuzz.either3(
    wide_amounts(),
    amounts_over(universe(), fuzz.either(fuzz.constant(0), multiple_of_scale())),
    amounts_over(universe(), fuzz.either(fuzz.constant(0), below_scale())),
  )
}

test universe_is_canonical() {
  canonical(list.map(universe(), fn(asset) { Pair(asset, 1) }))
}

test period_end_vectors() {
  and {
    period_end(0, 86_400_000) == 86_400_000,
    period_end(86_399_999, 86_400_000) == 86_400_000,
    period_end(86_400_000, 86_400_000) == 172_800_000,
  }
}

test prop_period_end_is_next_multiple(
  case via fuzz.both(
    fuzz.int_between(0, 10_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
  ),
) {
  let (time, interval) = case
  let end = period_end(time, interval)
  and {
    end > time,
    end - interval <= time,
    end % interval == 0,
  }
}

test fee_for_cap_vectors() {
  and {
    fee_for_cap(1_000_000, 20) == 2_000,
    fee_for_cap(1, 20) == 1,
    fee_for_cap(0, 20) == 0,
    fee_for_cap(4_999, 20) == 10,
    fee_for_cap(99_500_998, 20) == 199_002,
    fee_for_cap(1_000_000, 0) == 0,
    fee_for_cap(1_000_000, 100) == 10_000,
    fee_for_cap(1, 100) == 1,
  }
}

test prop_fee_for_cap_bounds(
  case via fuzz.both(paid_quantity(), fuzz.int_between(0, 100)),
) {
  let (paid, bps) = case
  let fee = fee_for_cap(paid, bps)
  and {
    fee * fee_scale >= paid * bps,
    fee * fee_scale < paid * bps + fee_scale,
  }
}

test amount_of_vectors() {
  let amounts = [Pair(ada, 5), Pair(usdm, 7)]
  and {
    amount_of(amounts, ada) == 5,
    amount_of(amounts, usdm) == 7,
    amount_of(amounts, AssetClass { policy: low_policy, name: "" }) == 0,
    amount_of([], ada) == 0,
  }
}

test canonical_vectors() {
  and {
    canonical([]),
    canonical([Pair(ada, 1)]),
    canonical([Pair(ada, 1), Pair(usdm, 2)]),
    !canonical([Pair(usdm, 2), Pair(ada, 1)]),
    !canonical([Pair(ada, 1), Pair(ada, 2)]),
    !canonical([Pair(ada, 0)]),
    !canonical([Pair(ada, 1), Pair(usdm, -1)]),
    !canonical([Pair(ada, 1), Pair(usdm, 0)]),
  }
}

test add_amount_drops_zero() {
  add_amount([Pair(ada, 5)], ada, -5) == []
}

test add_amount_orders_keys() {
  let amounts = []
    |> add_amount(usdm, 7)
    |> add_amount(ada, 3)
  amounts == [Pair(ada, 3), Pair(usdm, 7)]
}

test add_amount_orders_by_policy_then_name() {
  let inserted_in_reverse = list.foldl(
    list.reverse(universe()),
    [],
    fn(asset, amounts) { add_amount(amounts, asset, 1) },
  )
  inserted_in_reverse == list.map(universe(), fn(asset) { Pair(asset, 1) })
}

test add_amount_adds_to_existing_entry() {
  let amounts = [Pair(ada, 5), Pair(usdm, 7)]
  add_amount(amounts, usdm, 3) == [Pair(ada, 5), Pair(usdm, 10)]
}

test add_amount_zero_delta_is_identity() {
  let amounts = [Pair(ada, 5), Pair(usdm, 7)]
  let missing = AssetClass { policy: low_policy, name: "" }
  and {
    add_amount(amounts, ada, 0) == amounts,
    add_amount(amounts, missing, 0) == amounts,
    add_amount([], ada, 0) == [],
  }
}

test add_amount_rejects_negative() fail {
  add_amount([Pair(ada, 5)], ada, -6) == []
}

test add_amount_rejects_negative_on_empty() fail {
  add_amount([], ada, -1) == []
}

test add_amount_rejects_negative_for_missing_asset() fail {
  add_amount([Pair(usdm, 5)], ada, -1) == [Pair(usdm, 5)]
}

test add_amount_rejects_negative_after_last_entry() fail {
  add_amount([Pair(ada, 5)], usdm, -1) == [Pair(ada, 5)]
}

test prop_add_amount_canonical(
  case via fuzz.tuple3(
    small_amounts(),
    fuzz.one_of(universe()),
    fuzz.int_between(1, 1_000),
  ),
) {
  let (amounts, asset, delta) = case
  and {
    canonical(amounts),
    canonical(add_amount(amounts, asset, delta)),
  }
}

test prop_add_amount_adds_delta(
  case via fuzz.tuple3(
    small_amounts(),
    fuzz.one_of(universe()),
    fuzz.int_between(1, 1_000),
  ),
) {
  let (amounts, asset, delta) = case
  let result = add_amount(amounts, asset, delta)
  list.all(
    universe(),
    fn(other) {
      let change = if other == asset {
        delta
      } else {
        0
      }
      amount_of(result, other) == amount_of(amounts, other) + change
    },
  )
}

test prop_add_amount_inverse(
  case via fuzz.tuple3(
    small_amounts(),
    fuzz.one_of(universe()),
    fuzz.int_between(1, 1_000),
  ),
) {
  let (amounts, asset, delta) = case
  add_amount(add_amount(amounts, asset, delta), asset, 0 - delta) == amounts
}

test value_amounts_includes_ada_and_orders_keys() {
  let value = assets.from_lovelace(5_000_000)
    |> assets.add(usdm.policy, usdm.name, 7)
    |> assets.add(low_policy, "b", 3)
  value_amounts(value) == [
    Pair(ada, 5_000_000),
    Pair(AssetClass { policy: low_policy, name: "b" }, 3),
    Pair(usdm, 7),
  ]
}

test value_amounts_orders_names_within_policy() {
  let value = assets.from_lovelace(5_000_000)
    |> assets.add(low_policy, "b", 3)
    |> assets.add(low_policy, "a", 1)
    |> assets.add(low_policy, "ab", 2)
  value_amounts(value) == [
    Pair(ada, 5_000_000),
    Pair(AssetClass { policy: low_policy, name: "a" }, 1),
    Pair(AssetClass { policy: low_policy, name: "ab" }, 2),
    Pair(AssetClass { policy: low_policy, name: "b" }, 3),
  ]
}

test value_amounts_without_ada() {
  let value = assets.from_asset(usdm.policy, usdm.name, 7)
  value_amounts(value) == [Pair(usdm, 7)]
}

test value_amounts_of_zero_is_empty() {
  value_amounts(assets.zero) == []
}

test accrue_vector() {
  accrue([], [Pair(ada, 1_000_000)], 20) == [Pair(ada, 20_000_000)]
}

test accrue_adds_to_existing_owed() {
  let owed = [Pair(ada, 5), Pair(usdm, 9)]
  let paid = [
    Pair(ada, 100),
    Pair(AssetClass { policy: low_policy, name: "" }, 3),
  ]
  accrue(owed, paid, 20) == [
    Pair(ada, 2_005),
    Pair(AssetClass { policy: low_policy, name: "" }, 60),
    Pair(usdm, 9),
  ]
}

test accrue_with_zero_fee_changes_nothing() {
  let owed = [Pair(ada, 5)]
  accrue(owed, [Pair(ada, 100), Pair(usdm, 3)], 0) == owed
}

test prop_accrue_adds_paid_times_fee(
  case via fuzz.tuple3(wide_amounts(), wide_amounts(), fuzz.int_between(0, 100)),
) {
  let (owed, paid, bps) = case
  let result = accrue(owed, paid, bps)
  and {
    canonical(owed),
    canonical(paid),
    canonical(result),
    list.all(
      universe(),
      fn(asset) {
        let accrued = amount_of(paid, asset) * bps
        amount_of(result, asset) == amount_of(owed, asset) + accrued
      },
    ),
  }
}

test settlement_due_vectors() {
  let thresholds = [Pair(ada, 1_000_000)]
  and {
    !settlement_due([Pair(ada, 9_999_990_000)], thresholds),
    settlement_due([Pair(ada, 10_000_000_000)], thresholds),
  }
}

test settlement_due_is_false_when_nothing_is_owed() {
  !settlement_due([], [Pair(ada, 1_000_000)])
}

test settlement_due_when_any_asset_reaches_its_threshold() {
  let thresholds = [Pair(ada, 1_000_000), Pair(usdm, 500)]
  and {
    settlement_due([Pair(ada, 1), Pair(usdm, 5_000_000)], thresholds),
    !settlement_due([Pair(ada, 1), Pair(usdm, 4_999_999)], thresholds),
  }
}

test settlement_due_rejects_asset_without_threshold_after_due_one() fail {
  settlement_due([Pair(ada, 10_000_000_000), Pair(usdm, 1)], [Pair(ada, 1)])
}

test settlement_due_rejects_first_asset_without_threshold_when_second_is_due() fail {
  settlement_due(
    [Pair(ada, 10_000_000_000), Pair(usdm, 10_000_000_000)],
    [Pair(usdm, 1)],
  )
}

test split_owed_vector() {
  split_owed([Pair(ada, 20_000_123)]) == ([Pair(ada, 2_000)], [Pair(ada, 123)])
}

test split_owed_drops_zero_entries() {
  split_owed([Pair(ada, 20_000_000), Pair(usdm, 5)]) == (
    [Pair(ada, 2_000)],
    [Pair(usdm, 5)],
  )
}

test split_owed_of_nothing_is_nothing() {
  split_owed([]) == ([], [])
}

test prop_split_owed_roundtrip(owed via owed_amounts()) {
  let (whole, rem) = split_owed(owed)
  and {
    canonical(owed),
    canonical(whole),
    canonical(rem),
    list.all(
      universe(),
      fn(asset) {
        let remainder = amount_of(rem, asset)
        let rebuilt = amount_of(whole, asset) * fee_scale + remainder
        and {
          rebuilt == amount_of(owed, asset),
          remainder >= 0,
          remainder < fee_scale,
        }
      },
    ),
  }
}
