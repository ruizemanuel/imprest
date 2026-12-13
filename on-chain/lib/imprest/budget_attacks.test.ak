use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/certificate.{
  Certificate, DelegateBlockProduction, DelegateCredential,
  RegisterAndDelegateCredential, RegisterCredential,
  RegisterDelegateRepresentative, RegisterStakePool, UnregisterCredential,
}
use cardano/governance.{NicePoll, ProposalProcedure}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  placeholder,
}
use contracts_library/smart_wallet/types as wallet_types
use contracts_library/vesting/types as vesting_types
use imprest/budget.{validate_pay, validate_publish, validate_sweep}
use imprest/fixture.{
  budget_hash, config, deposit_hash, hot_key, params, pay_tx, payroll_output,
  settings_inputs, settlement_output, state, usdm, vendor_output, wallet_input,
  wallet_output,
}
use imprest/types.{BudgetParams, PayrollRules, PolicyConfig, PolicyState, ada}

const attacker_key: VerificationKeyHash =
  #"99999999999999999999999999999999999999999999999999999999"

const new_hot_key: VerificationKeyHash =
  #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

const other_account_id: ByteArray =
  #"0404040404040404040404040404040404040404040404040404040404040404"

const attacker_input_id: ByteArray =
  #"0505050505050505050505050505050505050505050505050505050505050505"

const attacker_pool: ByteArray =
  #"08080808080808080808080808080808080808080808080808080808"

const datum_digest: ByteArray =
  #"0606060606060606060606060606060606060606060606060606060606060606"

const period: Int = 259_200_000

fn pays(tx: Transaction) -> Bool {
  validate_pay(tx, params(), budget_hash)
}

fn pays_under(tx: Transaction, instance: BudgetParams) -> Bool {
  validate_pay(tx, instance, budget_hash)
}

fn from_state(tx: Transaction, previous: PolicyState) -> Transaction {
  Transaction { ..tx, inputs: [wallet_input(previous)] }
}

fn under_config(tx: Transaction, policy_config: PolicyConfig) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: settings_inputs([hot_key], policy_config),
  }
}

fn into_continuation(tx: Transaction, delta: Assets) -> Transaction {
  expect [continuation, ..rest] = tx.outputs
  Transaction {
    ..tx,
    outputs: [
      Output { ..continuation, value: assets.merge(continuation.value, delta) },
      ..rest
    ],
  }
}

fn with_funds(
  tx: Transaction,
  funds: Assets,
  remaining: Assets,
  next: PolicyState,
) -> Transaction {
  expect [_, ..rest] = tx.outputs
  Transaction {
    ..tx,
    inputs: [
      Input { ..wallet_input(state()), output: wallet_output(funds, state()) },
    ],
    outputs: [wallet_output(remaining, next), ..rest],
  }
}

fn range(lower: Int, upper: Int, upper_inclusive: Bool) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lower), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: upper_inclusive,
    },
  }
}

fn key_address(key: VerificationKeyHash) -> Address {
  Address { payment_credential: VerificationKey(key), stake_credential: None }
}

fn staked_by_attacker(address: Address) -> Address {
  Address {
    ..address,
    stake_credential: Some(Inline(VerificationKey(attacker_key))),
  }
}

fn key_input(id: ByteArray, value: Assets) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: id, output_index: 0 },
    output: Output {
      address: key_address(attacker_key),
      value,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn usdm_value(lovelace: Int, quantity: Int) -> Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(usdm.policy, usdm.name, quantity)
}

fn token_payment(lovelace: Int, quantity: Int) -> Output {
  Output { ..vendor_output(lovelace), value: usdm_value(lovelace, quantity) }
}

fn other_wallet(lovelace: Int) -> Output {
  expect Script(wallet_hash) = params().wallet
  Output {
    ..wallet_output(assets.from_lovelace(lovelace), state()),
    value: assets.from_lovelace(lovelace)
      |> assets.add(wallet_hash, "other", 1),
  }
}

fn one_vendor_next() -> PolicyState {
  PolicyState {
    period,
    spent: [Pair(ada, 10_220_000)],
    owed: [Pair(ada, 200_000_000)],
  }
}

fn one_vendor() -> Transaction {
  pay_tx([vendor_output(10_000_000)], one_vendor_next(), 200_000)
}

fn token_payment_next() -> PolicyState {
  PolicyState {
    period,
    spent: [Pair(ada, 2_204_000), Pair(usdm, 50_100_000)],
    owed: [Pair(ada, 40_000_000), Pair(usdm, 1_000_000_000)],
  }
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
      total: 100_000_000,
    },
  ]
}

fn payroll_next() -> PolicyState {
  PolicyState {
    period,
    spent: [Pair(ada, 5_210_000), Pair(usdm, 100_200_000)],
    owed: [Pair(ada, 100_000_000), Pair(usdm, 2_000_000_000)],
  }
}

fn schedule(
  start_time: Int,
  end_time: Int,
  recovery_time: Int,
) -> vesting_types.VestingDatum {
  expect [employee, ..] = config().payroll.employees
  vesting_types.VestingDatum {
    beneficiary: employee,
    locker: params().quorum,
    vesting: bundle(),
    start_time,
    end_time,
    recovery_time,
  }
}

fn vesting_of(datum: vesting_types.VestingDatum) -> Output {
  Output { ..payroll_output(0, 0, 0, datum.vesting), datum: InlineDatum(datum) }
}

fn payroll_tx(datum: vesting_types.VestingDatum) -> Transaction {
  pay_tx([vesting_of(datum)], payroll_next(), 200_000)
}

fn registers_with(candidate: BudgetParams, initial: PolicyState) -> Bool {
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

fn registers(candidate: BudgetParams) -> Bool {
  registers_with(candidate, PolicyState { period: 0, spent: [], owed: [] })
}

test pay_one_vendor() {
  pays(one_vendor())
}

test pay_upper_exclusive_at_period_end() {
  pays(
    Transaction {
      ..one_vendor(),
      validity_range: range(172_801_000, 259_200_000, False),
    },
  )
}

test attack_upper_inclusive_at_period_end() fail {
  pays(
    Transaction {
      ..one_vendor(),
      validity_range: range(172_801_000, 259_200_000, True),
    },
  )
}

test attack_range_crosses_period() fail {
  pays(
    Transaction {
      ..one_vendor(),
      validity_range: range(172_801_000, 260_000_000, True),
    },
  )
}

test attack_range_crosses_period_exclusive() fail {
  pays(
    Transaction {
      ..one_vendor(),
      validity_range: range(172_801_000, 259_200_001, False),
    },
  )
}

test attack_open_bounds() fail {
  pays(
    Transaction { ..one_vendor(), validity_range: interval.after(172_801_000) },
  )
}

test attack_open_lower_bound() fail {
  pays(
    Transaction { ..one_vendor(), validity_range: interval.before(173_401_000) },
  )
}

test attack_retroactive_period() fail {
  let previous = PolicyState {
    period: 345_600_000,
    spent: [Pair(ada, 99_000_000)],
    owed: [],
  }
  pays(from_state(one_vendor(), previous))
}

test attack_two_wallets_one_payment() fail {
  let tx = one_vendor()
  let other = Input {
    output_reference: OutputReference {
      transaction_id: other_account_id,
      output_index: 0,
    },
    output: other_wallet(500_000_000),
  }
  pays(
    Transaction {
      ..tx,
      inputs: [wallet_input(state()), other],
      outputs: list.concat(tx.outputs, [other_wallet(500_000_000)]),
    },
  )
}

test pay_one_vendor_continuation_5_ada_more() {
  pays(into_continuation(one_vendor(), assets.from_lovelace(5_000_000)))
}

test attack_extra_input() fail {
  let tx = one_vendor()
  let funding = assets.from_lovelace(5_000_000)
  let extra = key_input(attacker_input_id, funding)
  pays(
    into_continuation(
      Transaction { ..tx, inputs: list.concat(tx.inputs, [extra]) },
      funding,
    ),
  )
}

test attack_mint() {
  let minted = assets.from_asset(
    #"b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9",
    "FREE",
    1_000,
  )
  let tx = into_continuation(
    Transaction { ..one_vendor(), mint: minted },
    minted,
  )
  and {
    pays(Transaction { ..tx, mint: assets.zero }),
    !pays(tx),
  }
}

test attack_burn() {
  let burned = assets.from_asset(usdm.policy, usdm.name, -1_000)
  let tx = into_continuation(
    Transaction { ..one_vendor(), mint: burned },
    burned,
  )
  and {
    pays(Transaction { ..tx, mint: assets.zero }),
    !pays(tx),
  }
}

test attack_proposal_procedure() {
  let proposal = ProposalProcedure {
    deposit: 50_000_000,
    return_address: VerificationKey(attacker_key),
    governance_action: NicePoll,
  }
  let deposit = assets.from_lovelace(50_000_000)
  let tx = into_continuation(
    Transaction { ..one_vendor(), proposal_procedures: [proposal] },
    assets.negate(deposit),
  )
  and {
    pays(Transaction { ..tx, proposal_procedures: [] }),
    !pays(tx),
  }
}

test attack_treasury_donation() {
  let donation = assets.from_lovelace(50_000_000)
  let tx = into_continuation(
    Transaction { ..one_vendor(), treasury_donation: Some(50_000_000) },
    assets.negate(donation),
  )
  and {
    pays(Transaction { ..tx, treasury_donation: None }),
    !pays(tx),
  }
}

test attack_register_certificate() {
  let registration = RegisterCredential {
    credential: VerificationKey(attacker_key),
    deposit: Never,
  }
  let deposit = assets.from_lovelace(2_000_000)
  let tx = into_continuation(
    Transaction { ..one_vendor(), certificates: [registration] },
    assets.negate(deposit),
  )
  and {
    pays(Transaction { ..tx, certificates: [] }),
    !pays(tx),
  }
}

test attack_register_and_delegate_certificate() {
  let registration = RegisterAndDelegateCredential {
    credential: VerificationKey(attacker_key),
    delegate: DelegateBlockProduction { stake_pool: attacker_pool },
    deposit: 2_000_000,
  }
  let deposit = assets.from_lovelace(2_000_000)
  let tx = into_continuation(
    Transaction { ..one_vendor(), certificates: [registration] },
    assets.negate(deposit),
  )
  and {
    pays(Transaction { ..tx, certificates: [] }),
    !pays(tx),
  }
}

fn with_deposit_certificate(certificate: Certificate) -> Transaction {
  into_continuation(
    Transaction { ..one_vendor(), certificates: [certificate] },
    assets.negate(assets.from_lovelace(500_000_000)),
  )
}

test attack_register_drep_certificate() {
  let tx = with_deposit_certificate(
    RegisterDelegateRepresentative {
      delegate_representative: VerificationKey(attacker_key),
      deposit: 500_000_000,
    },
  )
  and {
    pays(Transaction { ..tx, certificates: [] }),
    !pays(tx),
  }
}

test attack_register_stake_pool_certificate() {
  let tx = with_deposit_certificate(
    RegisterStakePool { stake_pool: attacker_pool, vrf: attacker_key },
  )
  and {
    pays(Transaction { ..tx, certificates: [] }),
    !pays(tx),
  }
}

test attack_pay_without_wallet_input() fail {
  let funding = usdm_value(1_000_000_000, 1_000_000_000)
  pays(
    Transaction {
      ..one_vendor(),
      inputs: [key_input(attacker_input_id, funding)],
    },
  )
}

test sweep_without_wallet_input() {
  let tx = Transaction {
    ..placeholder,
    inputs: [key_input(attacker_input_id, assets.from_lovelace(10_000_000))],
    outputs: [vendor_output(16_800_000)],
    fee: 200_000,
    withdrawals: [Pair(Script(budget_hash), 7_000_000)],
  }
  validate_sweep(tx, params())
}

test attack_sweep_with_wallet_input() fail {
  let wallet = wallet_input(state())
  let drained = Output {
    ..vendor_output(0),
    value: assets.merge(assets.from_lovelace(16_800_000), wallet.output.value),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      wallet,
      key_input(attacker_input_id, assets.from_lovelace(10_000_000)),
    ],
    outputs: [drained],
    fee: 200_000,
    withdrawals: [Pair(Script(budget_hash), 7_000_000)],
  }
  validate_sweep(tx, params())
}

test pay_exact_cap() {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 100_000_000)],
    owed: [Pair(ada, 1_990_019_960)],
  }
  pays(pay_tx([vendor_output(99_500_998)], next, 300_000))
}

test attack_cap_plus_one() fail {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 100_000_001)],
    owed: [Pair(ada, 1_990_019_980)],
  }
  pays(pay_tx([vendor_output(99_500_999)], next, 300_000))
}

test pay_token_with_cap_and_threshold() {
  pays(
    pay_tx(
      [token_payment(2_000_000, 50_000_000)],
      token_payment_next(),
      200_000,
    ),
  )
}

test attack_asset_without_cap() fail {
  let unbudgeted = PolicyConfig {
    ..config(),
    budgets: [Pair(ada, 100_000_000)],
  }
  let tx = pay_tx(
    [token_payment(2_000_000, 50_000_000)],
    token_payment_next(),
    200_000,
  )
  pays(under_config(tx, unbudgeted))
}

test attack_asset_without_threshold() fail {
  let ada_only = BudgetParams {
    ..params(),
    settle_thresholds: [Pair(ada, 1_000_000)],
  }
  let tx = pay_tx(
    [token_payment(2_000_000, 50_000_000)],
    token_payment_next(),
    200_000,
  )
  pays_under(tx, ada_only)
}

test pay_token_with_threshold_at_zero_fee() {
  let free = BudgetParams { ..params(), fee_bps: 0 }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 2_200_000), Pair(usdm, 50_000_000)],
    owed: [],
  }
  let tx = pay_tx([token_payment(2_000_000, 50_000_000)], next, 200_000)
  pays_under(tx, free)
}

test attack_asset_without_threshold_at_zero_fee() fail {
  let free_ada_only = BudgetParams {
    ..params(),
    fee_bps: 0,
    settle_thresholds: [Pair(ada, 1_000_000)],
  }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 2_200_000), Pair(usdm, 50_000_000)],
    owed: [],
  }
  let tx = pay_tx([token_payment(2_000_000, 50_000_000)], next, 200_000)
  pays_under(tx, free_ada_only)
}

test attack_empty_spend() fail {
  let next = PolicyState { period, spent: [Pair(ada, 200_000)], owed: [] }
  pays(pay_tx([], next, 200_000))
}

test pay_network_fee_reaches_cap() {
  let previous = PolicyState {
    period,
    spent: [Pair(ada, 99_000_000)],
    owed: [],
  }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 100_000_000)],
    owed: [Pair(ada, 10_000_000)],
  }
  pays(from_state(pay_tx([vendor_output(500_000)], next, 499_000), previous))
}

test attack_network_fee_over_cap() fail {
  let previous = PolicyState {
    period,
    spent: [Pair(ada, 99_000_000)],
    owed: [],
  }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 100_000_001)],
    owed: [Pair(ada, 10_000_000)],
  }
  pays(from_state(pay_tx([vendor_output(500_000)], next, 499_001), previous))
}

test pay_fee_at_max_tx_fee() {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 11_020_000)],
    owed: [Pair(ada, 200_000_000)],
  }
  pays(pay_tx([vendor_output(10_000_000)], next, 1_000_000))
}

test attack_fee_above_max_tx_fee() fail {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 11_020_001)],
    owed: [Pair(ada, 200_000_000)],
  }
  pays(pay_tx([vendor_output(10_000_000)], next, 1_000_001))
}

fn hot_key_payment(members: List<VerificationKeyHash>) -> Transaction {
  let hot_address = key_address(hot_key)
  let listed = PolicyConfig {
    ..config(),
    payees: [hot_address, ..config().payees],
  }
  let tx = pay_tx(
    [Output { ..vendor_output(10_000_000), address: hot_address }],
    one_vendor_next(),
    200_000,
  )
  Transaction { ..tx, reference_inputs: settings_inputs(members, listed) }
}

test pay_former_hot_key() {
  pays(hot_key_payment([new_hot_key]))
}

test attack_pay_hot_key() fail {
  pays(hot_key_payment([hot_key]))
}

test attack_pay_unlisted_address() fail {
  let output = Output {
    ..vendor_output(10_000_000),
    address: key_address(attacker_key),
  }
  pays(pay_tx([output], one_vendor_next(), 200_000))
}

test attack_payee_with_attacker_stake() fail {
  let vendor = vendor_output(10_000_000)
  let output = Output { ..vendor, address: staked_by_attacker(vendor.address) }
  pays(pay_tx([output], one_vendor_next(), 200_000))
}

test attack_payment_datum_hash() fail {
  let output = Output {
    ..vendor_output(10_000_000),
    datum: DatumHash(datum_digest),
  }
  pays(pay_tx([output], one_vendor_next(), 200_000))
}

test pay_vesting_starts_at_lower_bound() {
  pays(payroll_tx(schedule(172_801_000, 2_764_801_000, 2_851_201_000)))
}

test pay_vesting_starts_at_upper_plus_margin() {
  pays(payroll_tx(schedule(177_001_000, 2_769_001_000, 2_855_401_000)))
}

test pay_vesting_range_at_start_margin() {
  let tx = payroll_tx(schedule(172_800_000, 2_764_800_000, 2_851_200_000))
  pays(
    Transaction {
      ..tx,
      validity_range: interval.between(172_800_000, 176_400_000),
    },
  )
}

test pay_vesting_recovery_at_grace_limit() {
  pays(payroll_tx(schedule(173_000_000, 2_765_000_000, 5_357_000_000)))
}

test attack_vesting_far_future() fail {
  pays(payroll_tx(schedule(177_001_001, 2_769_001_001, 2_855_401_001)))
}

test attack_vesting_in_past() fail {
  pays(payroll_tx(schedule(172_800_999, 2_764_800_999, 2_851_200_999)))
}

test attack_vesting_late_recovery() fail {
  pays(payroll_tx(schedule(173_000_000, 2_765_000_000, 5_357_000_001)))
}

test attack_vesting_backdated() fail {
  let tx = payroll_tx(schedule(172_800_000, 2_764_800_000, 2_851_200_000))
  pays(
    Transaction {
      ..tx,
      validity_range: interval.between(172_800_000, 216_000_000),
    },
  )
}

fn hot_key_vesting(members: List<VerificationKeyHash>) -> Transaction {
  let datum = vesting_types.VestingDatum {
    ..schedule(173_000_000, 2_765_000_000, 2_851_400_000),
    beneficiary: VerificationKey(hot_key),
  }
  let rules = PayrollRules {
    ..config().payroll,
    employees: [VerificationKey(hot_key), ..config().payroll.employees],
  }
  Transaction {
    ..payroll_tx(datum),
    reference_inputs: settings_inputs(
      members,
      PolicyConfig { ..config(), payroll: rules },
    ),
  }
}

test pay_vesting_to_former_hot_key() {
  pays(hot_key_vesting([new_hot_key]))
}

test attack_vesting_to_hot_key() fail {
  pays(hot_key_vesting([hot_key]))
}

test pay_vesting_to_employee() {
  pays(payroll_tx(schedule(173_000_000, 2_765_000_000, 2_851_400_000)))
}

test attack_vesting_other_locker() fail {
  let datum = vesting_types.VestingDatum {
    ..schedule(173_000_000, 2_765_000_000, 2_851_400_000),
    locker: VerificationKey(hot_key),
  }
  pays(payroll_tx(datum))
}

test attack_vesting_unlisted_beneficiary() fail {
  let datum = vesting_types.VestingDatum {
    ..schedule(173_000_000, 2_765_000_000, 2_851_400_000),
    beneficiary: VerificationKey(attacker_key),
  }
  pays(payroll_tx(datum))
}

test attack_vesting_with_stake_credential() fail {
  let vesting = vesting_of(schedule(173_000_000, 2_765_000_000, 2_851_400_000))
  let staked = Output {
    ..vesting,
    address: staked_by_attacker(vesting.address),
  }
  pays(pay_tx([staked], payroll_next(), 200_000))
}

test attack_vesting_extra_ada() fail {
  let vesting = vesting_of(schedule(173_000_000, 2_765_000_000, 2_851_400_000))
  let inflated = Output { ..vesting, value: usdm_value(6_000_000, 100_000_000) }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 6_212_000), Pair(usdm, 100_200_000)],
    owed: [Pair(ada, 120_000_000), Pair(usdm, 2_000_000_000)],
  }
  pays(pay_tx([inflated], next, 200_000))
}

test pay_settlement_ada_at_whole() {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(ada, 9_980_000_000)],
  }
  let outputs = [
    vendor_output(10_000_000),
    settlement_output(assets.from_lovelace(1_018_000)),
  ]
  let next = PolicyState { period, spent: [Pair(ada, 10_220_000)], owed: [] }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test attack_settlement_ada_short() fail {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(ada, 9_980_000_000)],
  }
  let outputs = [
    vendor_output(10_000_000),
    settlement_output(assets.from_lovelace(1_017_999)),
  ]
  let next = PolicyState { period, spent: [Pair(ada, 10_219_999)], owed: [] }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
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

test attack_settlement_short() fail {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(usdm_value(1_200_000, 999_999)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 3_400_000), Pair(usdm, 50_100_000)],
    owed: [],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test attack_settlement_foreign_token() fail {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(ada, 9_980_000_000)],
  }
  let outputs = [
    vendor_output(10_000_000),
    settlement_output(usdm_value(1_018_000, 1)),
  ]
  let next = PolicyState { period, spent: [Pair(ada, 10_220_000)], owed: [] }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test pay_settlement_extra_reaches_cap() {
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

test attack_settlement_extra_over_cap() fail {
  let previous = PolicyState {
    period,
    spent: [Pair(ada, 96_296_001)],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(usdm_value(1_504_000, 1_000_000)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 100_000_001), Pair(usdm, 50_100_000)],
    owed: [],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test pay_settlement_extra_at_min() {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(usdm_value(1_504_000, 1_000_000)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 3_704_000), Pair(usdm, 50_100_000)],
    owed: [],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test attack_settlement_extra_above_min() fail {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(usdm_value(1_504_001, 1_000_000)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 3_704_001), Pair(usdm, 50_100_000)],
    owed: [],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test attack_settlement_when_not_due() fail {
  let outputs = [
    vendor_output(10_000_000),
    settlement_output(assets.from_lovelace(1_500_000)),
  ]
  pays(pay_tx(outputs, one_vendor_next(), 200_000))
}

test pay_settles_when_due_continuation_2_ada_less() {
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
  pays(
    into_continuation(
      from_state(pay_tx(outputs, next, 200_000), previous),
      assets.negate(assets.from_lovelace(2_000_000)),
    ),
  )
}

test attack_two_settlements() fail {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let outputs = [
    token_payment(2_000_000, 50_000_000),
    settlement_output(assets.from_lovelace(2_000_000)),
    settlement_output(usdm_value(1_200_000, 1_000_000)),
  ]
  let next = PolicyState {
    period,
    spent: [Pair(ada, 3_400_000), Pair(usdm, 50_100_000)],
    owed: [],
  }
  pays(from_state(pay_tx(outputs, next, 200_000), previous))
}

test attack_due_without_settlement() fail {
  let previous = PolicyState {
    period,
    spent: [],
    owed: [Pair(usdm, 9_000_000_000)],
  }
  let next = PolicyState {
    period,
    spent: [Pair(ada, 2_204_000), Pair(usdm, 50_100_000)],
    owed: [Pair(ada, 40_000_000), Pair(usdm, 10_000_000_000)],
  }
  pays(
    from_state(
      pay_tx([token_payment(2_000_000, 50_000_000)], next, 200_000),
      previous,
    ),
  )
}

test pay_continuation_at_reserve() {
  let tx = pay_tx([vendor_output(10_000_000)], one_vendor_next(), 200_000)
  pays(
    with_funds(
      tx,
      assets.from_lovelace(11_720_000),
      assets.from_lovelace(1_520_000),
      one_vendor_next(),
    ),
  )
}

test attack_reserve_violated() fail {
  let tx = pay_tx([vendor_output(10_000_000)], one_vendor_next(), 200_000)
  pays(
    with_funds(
      tx,
      assets.from_lovelace(11_719_999),
      assets.from_lovelace(1_519_999),
      one_vendor_next(),
    ),
  )
}

test pay_token_continuation_at_reserve() {
  let tx = pay_tx(
    [token_payment(2_000_000, 50_000_000)],
    token_payment_next(),
    200_000,
  )
  pays(
    with_funds(
      tx,
      usdm_value(1_000_000_000, 50_100_000),
      usdm_value(997_800_000, 100_000),
      token_payment_next(),
    ),
  )
}

test attack_reserve_violated_token() fail {
  let tx = pay_tx(
    [token_payment(2_000_000, 50_000_000)],
    token_payment_next(),
    200_000,
  )
  pays(
    with_funds(
      tx,
      usdm_value(1_000_000_000, 50_099_999),
      usdm_value(997_800_000, 99_999),
      token_payment_next(),
    ),
  )
}

test attack_state_spent_understated() fail {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 10_219_999)],
    owed: [Pair(ada, 200_000_000)],
  }
  pays(pay_tx([vendor_output(10_000_000)], next, 200_000))
}

test attack_state_owed_understated() fail {
  let next = PolicyState {
    period,
    spent: [Pair(ada, 10_220_000)],
    owed: [Pair(ada, 199_999_999)],
  }
  pays(pay_tx([vendor_output(10_000_000)], next, 200_000))
}

test attack_state_period_wrong() fail {
  let next = PolicyState {
    period: 172_800_000,
    spent: [Pair(ada, 10_220_000)],
    owed: [Pair(ada, 200_000_000)],
  }
  pays(pay_tx([vendor_output(10_000_000)], next, 200_000))
}

test attack_state_not_canonical() fail {
  let next = PolicyState {
    period,
    spent: [Pair(usdm, 100_200_000), Pair(ada, 5_210_000)],
    owed: [Pair(ada, 100_000_000), Pair(usdm, 2_000_000_000)],
  }
  let vesting = vesting_of(schedule(173_000_000, 2_765_000_000, 2_851_400_000))
  pays(pay_tx([vesting], next, 200_000))
}

test publish_rejects_zero_interval() {
  and {
    registers(BudgetParams { ..params(), interval: 1 }),
    !registers(BudgetParams { ..params(), interval: 0 }),
  }
}

test publish_rejects_negative_fee_bps() {
  and {
    registers(BudgetParams { ..params(), fee_bps: 0 }),
    !registers(BudgetParams { ..params(), fee_bps: -1 }),
  }
}

test publish_rejects_duplicate_threshold() {
  let repeated = [
    Pair(ada, 1_000_000), Pair(usdm, 1_000_000), Pair(usdm, 2_000_000),
  ]
  and {
    registers(params()),
    !registers(BudgetParams { ..params(), settle_thresholds: repeated }),
  }
}

test publish_rejects_zero_threshold() {
  and {
    registers(
      BudgetParams {
        ..params(),
        settle_thresholds: [Pair(ada, 1_000_000), Pair(usdm, 1)],
      },
    ),
    !registers(
      BudgetParams {
        ..params(),
        settle_thresholds: [Pair(ada, 1_000_000), Pair(usdm, 0)],
      },
    ),
  }
}

test publish_rejects_negative_settle_min() {
  and {
    registers(BudgetParams { ..params(), settle_min_lovelace: 0 }),
    !registers(BudgetParams { ..params(), settle_min_lovelace: -1 }),
  }
}

test publish_rejects_settle_min_above_max() {
  and {
    registers(BudgetParams { ..params(), settle_min_lovelace: 3_000_000 }),
    !registers(BudgetParams { ..params(), settle_min_lovelace: 3_000_001 }),
  }
}

test publish_rejects_nonzero_initial_period() {
  and {
    registers_with(params(), PolicyState { period: 0, spent: [], owed: [] }),
    !registers_with(
      params(),
      PolicyState { period: 86_400_000, spent: [], owed: [] },
    ),
  }
}

test publish_rejects_zero_entry_in_initial_state() {
  and {
    registers_with(params(), PolicyState { period: 0, spent: [], owed: [] }),
    !registers_with(
      params(),
      PolicyState { period: 0, spent: [Pair(ada, 0)], owed: [] },
    ),
  }
}

fn unregistration() -> Certificate {
  UnregisterCredential { credential: Script(budget_hash), refund: Never }
}

fn reregistration() -> Certificate {
  RegisterCredential { credential: Script(budget_hash), deposit: Never }
}

fn kept_output() -> Output {
  wallet_output(assets.from_lovelace(10_000_000), state())
}

fn dropped_output() -> Output {
  let stateless: Data = 0
  Output {
    ..kept_output(),
    datum: InlineDatum(
      wallet_types.WalletDatum {
        spenders: [],
        depositors: [Pair(deposit_hash, stateless)],
      },
    ),
  }
}

fn publishes(
  certificate: Certificate,
  inputs: List<Input>,
  output: Output,
  certificates: List<Certificate>,
) -> Bool {
  let tx = Transaction {
    ..placeholder,
    inputs,
    outputs: [output],
    certificates,
  }
  validate_publish(certificate, tx, params())
}

test publish_accepts_unregistration_as_the_wallet_drops_it() {
  publishes(
    unregistration(),
    [wallet_input(state())],
    dropped_output(),
    [unregistration()],
  )
}

test publish_fails_unregistration_without_wallet_input() fail {
  publishes(unregistration(), [], dropped_output(), [unregistration()])
}

test publish_accepts_reregistration_with_wallet_input() {
  publishes(
    unregistration(),
    [wallet_input(state())],
    kept_output(),
    [unregistration(), reregistration()],
  )
}

test publish_fails_reregistration_without_wallet_input() fail {
  publishes(
    unregistration(),
    [],
    kept_output(),
    [unregistration(), reregistration()],
  )
}

test publish_fails_delegation() fail {
  let delegation = DelegateCredential {
    credential: Script(budget_hash),
    delegate: DelegateBlockProduction { stake_pool: attacker_pool },
  }
  publishes(delegation, [wallet_input(state())], kept_output(), [delegation])
}
