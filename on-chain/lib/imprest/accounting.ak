use aiken/collection/pairs
use aiken/primitive/bytearray
use cardano/assets.{Assets}
use imprest/types.{AssetClass}

pub const fee_scale: Int = 10_000

pub fn period_end(time: Int, interval: Int) -> Int {
  let periods = time / interval + 1
  periods * interval
}

pub fn amount_of(amounts: Pairs<AssetClass, Int>, asset: AssetClass) -> Int {
  when pairs.get_first(amounts, asset) is {
    Some(quantity) -> quantity
    None -> 0
  }
}

fn compare_assets(left: AssetClass, right: AssetClass) -> Ordering {
  when bytearray.compare(left.policy, right.policy) is {
    Equal -> bytearray.compare(left.name, right.name)
    order -> order
  }
}

fn prepend_amount(
  rest: Pairs<AssetClass, Int>,
  asset: AssetClass,
  quantity: Int,
) -> Pairs<AssetClass, Int> {
  expect quantity >= 0
  if quantity > 0 {
    [Pair(asset, quantity), ..rest]
  } else {
    rest
  }
}

pub fn add_amount(
  amounts: Pairs<AssetClass, Int>,
  asset: AssetClass,
  delta: Int,
) -> Pairs<AssetClass, Int> {
  when amounts is {
    [] -> prepend_amount([], asset, delta)
    [head, ..rest] -> {
      let Pair(key, quantity) = head
      when compare_assets(asset, key) is {
        Less -> prepend_amount(amounts, asset, delta)
        Equal -> prepend_amount(rest, asset, quantity + delta)
        Greater -> [head, ..add_amount(rest, asset, delta)]
      }
    }
  }
}

pub fn canonical(amounts: Pairs<AssetClass, Int>) -> Bool {
  when amounts is {
    [] -> True
    [Pair(asset, quantity), ..rest] ->
      quantity > 0 && ascending_after(asset, rest)
  }
}

fn ascending_after(
  previous: AssetClass,
  amounts: Pairs<AssetClass, Int>,
) -> Bool {
  when amounts is {
    [] -> True
    [Pair(asset, quantity), ..rest] -> and {
        quantity > 0,
        compare_assets(previous, asset) == Less,
        ascending_after(asset, rest),
      }
  }
}

pub fn value_amounts(value: Assets) -> Pairs<AssetClass, Int> {
  assets.reduce(
    value,
    [],
    fn(policy, name, quantity, amounts) {
      add_amount(amounts, AssetClass { policy, name }, quantity)
    },
  )
}

pub fn fee_for_cap(paid: Int, fee_bps: Int) -> Int {
  let numerator = paid * fee_bps + fee_scale - 1
  numerator / fee_scale
}

pub fn accrue(
  owed: Pairs<AssetClass, Int>,
  paid: Pairs<AssetClass, Int>,
  fee_bps: Int,
) -> Pairs<AssetClass, Int> {
  pairs.foldl(
    paid,
    owed,
    fn(asset, quantity, accrued) {
      add_amount(accrued, asset, quantity * fee_bps)
    },
  )
}

// Every asset is looked up, so one without a threshold fails even after
// another is already due.
pub fn settlement_due(
  owed: Pairs<AssetClass, Int>,
  thresholds: Pairs<AssetClass, Int>,
) -> Bool {
  pairs.foldl(
    owed,
    False,
    fn(asset, quantity, due) {
      expect Some(threshold) = pairs.get_first(thresholds, asset)
      due || quantity / fee_scale >= threshold
    },
  )
}

pub fn split_owed(
  owed: Pairs<AssetClass, Int>,
) -> (Pairs<AssetClass, Int>, Pairs<AssetClass, Int>) {
  pairs.foldr(
    owed,
    ([], []),
    fn(asset, quantity, split) {
      let (whole, rem) = split
      (
        prepend_amount(whole, asset, quantity / fee_scale),
        prepend_amount(rem, asset, quantity % fee_scale),
      )
    },
  )
}
