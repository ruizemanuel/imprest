use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address, Script}
use cardano/assets.{Assets, PolicyId}
use cardano/certificate.{
  Certificate, DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use contracts_library/smart_wallet/types as wallet_types
use imprest/deposit.{validate_fund, validate_publish}
use imprest/fixture.{
  budget_hash, config, deposit_hash, deposit_params, deposit_tx, funder_key,
  hot_key, settings_inputs, state, usdm, wallet_input, wallet_output,
}
use imprest/types.{
  AssetClass, DepositParams, PolicyConfig, PolicyState, ada, settings_token_name,
}

const stranger_key: VerificationKeyHash =
  #"99999999999999999999999999999999999999999999999999999999"

const gold_policy: ByteArray =
  #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"

const junk_policy: ByteArray =
  #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"

const forged_policy: PolicyId =
  #"d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2"

const stranger_pool: ByteArray =
  #"d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3"

fn funded(tx: Transaction) -> Bool {
  validate_fund(tx, deposit_params(), deposit_hash)
}

fn funded_with(tx: Transaction, params: DepositParams) -> Bool {
  validate_fund(tx, params, deposit_hash)
}

fn usdm_value(lovelace: Int, name: ByteArray, quantity: Int) -> Assets {
  assets.from_lovelace(lovelace)
    |> assets.add(usdm.policy, name, quantity)
}

fn under_config(tx: Transaction, policy_config: PolicyConfig) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: settings_inputs([hot_key], policy_config),
  }
}

fn forged_settings(policy_config: PolicyConfig) -> Input {
  expect [_, genuine] = settings_inputs([hot_key], policy_config)
  Input {
    ..genuine,
    output: Output {
      ..genuine.output,
      address: Address {
        payment_credential: Script(forged_policy),
        stake_credential: None,
      },
      value: assets.from_lovelace(5_000_000)
        |> assets.add(forged_policy, settings_token_name, 1),
    },
  }
}

fn funded_by_forged_settings() -> Transaction {
  let tx = deposit_tx(assets.from_lovelace(2_000_000), [stranger_key])
  expect [account, _] = tx.reference_inputs
  let by_stranger = PolicyConfig { ..config(), funders: [stranger_key] }
  Transaction {
    ..tx,
    reference_inputs: [account, forged_settings(by_stranger)],
  }
}

fn empty_name_config() -> PolicyConfig {
  PolicyConfig {
    ..config(),
    budgets: [
      Pair(ada, 100_000_000),
      Pair(AssetClass { policy: gold_policy, name: "" }, 10),
    ],
  }
}

fn with_depositor_data(output: Output, data: Data) -> Output {
  expect InlineDatum(raw) = output.datum
  expect datum: wallet_types.WalletDatum = raw
  Output {
    ..output,
    datum: InlineDatum(
      wallet_types.WalletDatum {
        ..datum,
        depositors: [Pair(deposit_hash, data)],
      },
    ),
  }
}

fn rewritten_output(tx: Transaction, data: Data) -> Transaction {
  expect [continuation, ..rest] = tx.outputs
  Transaction {
    ..tx,
    outputs: [with_depositor_data(continuation, data), ..rest],
  }
}

fn rewritten_input(tx: Transaction, data: Data) -> Transaction {
  expect [wallet, ..rest] = tx.inputs
  Transaction {
    ..tx,
    inputs: [
      Input { ..wallet, output: with_depositor_data(wallet.output, data) },
      ..rest
    ],
  }
}

fn two_names_config() -> PolicyConfig {
  PolicyConfig {
    ..config(),
    budgets: [
      Pair(ada, 100_000_000),
      Pair(usdm, 500_000_000),
      Pair(AssetClass { policy: gold_policy, name: "GOLD" }, 10),
      Pair(AssetClass { policy: usdm.policy, name: "EURM" }, 500_000_000),
    ],
  }
}

test fund_accepts_funder_signature() {
  funded(deposit_tx(usdm_value(2_000_000, usdm.name, 100), [funder_key]))
}

test fund_accepts_ada_only() {
  funded(deposit_tx(assets.from_lovelace(2_000_000), [funder_key]))
}

test fund_accepts_second_listed_funder() {
  let listed = PolicyConfig { ..config(), funders: [stranger_key, funder_key] }
  funded(
    under_config(
      deposit_tx(assets.from_lovelace(2_000_000), [funder_key]),
      listed,
    ),
  )
}

test fund_accepts_two_budgeted_names_same_policy() {
  let added = usdm_value(2_000_000, usdm.name, 100)
    |> assets.add(usdm.policy, "EURM", 100)
    |> assets.add(gold_policy, "GOLD", 1)
  funded(under_config(deposit_tx(added, [funder_key]), two_names_config()))
}

test fund_accepts_empty_name_budget() {
  let added = assets.from_lovelace(2_000_000)
    |> assets.add(gold_policy, "", 1)
  funded(under_config(deposit_tx(added, [funder_key]), empty_name_config()))
}

test fund_accepts_same_settings_under_configured_policy() {
  let params = DepositParams {
    ..deposit_params(),
    policy_settings_policy: forged_policy,
  }
  funded_with(funded_by_forged_settings(), params)
}

test fund_rejects_settings_under_other_policy() fail {
  funded(funded_by_forged_settings())
}

test fund_rejects_empty_funders() {
  let tx = deposit_tx(assets.from_lovelace(2_000_000), [funder_key])
  !funded(under_config(tx, PolicyConfig { ..config(), funders: [] }))
}

test fund_rejects_without_funder() {
  !funded(deposit_tx(assets.from_lovelace(2_000_000), []))
}

test fund_rejects_signer_outside_funders() {
  !funded(deposit_tx(assets.from_lovelace(2_000_000), [stranger_key]))
}

test fund_rejects_hot_key_signature() {
  !funded(deposit_tx(assets.from_lovelace(2_000_000), [hot_key]))
}

test fund_rejects_unbudgeted_token() {
  let added = assets.from_lovelace(2_000_000)
    |> assets.add(junk_policy, "JUNK", 1)
  !funded(deposit_tx(added, [funder_key]))
}

test fund_rejects_unbudgeted_name_same_policy() {
  let added = usdm_value(2_000_000, "OTHER", 100)
  !funded(deposit_tx(added, [funder_key]))
}

test fund_rejects_unbudgeted_name_same_policy_among_several() {
  let added = usdm_value(2_000_000, "OTHER", 100)
  !funded(under_config(deposit_tx(added, [funder_key]), two_names_config()))
}

test fund_rejects_other_name_under_empty_name_budget() {
  let added = assets.from_lovelace(2_000_000)
    |> assets.add(gold_policy, "OTHER", 1)
  !funded(under_config(deposit_tx(added, [funder_key]), empty_name_config()))
}

test fund_rejects_rewritten_data() {
  let tx = rewritten_output(
    deposit_tx(assets.from_lovelace(2_000_000), [funder_key]),
    1,
  )
  !funded(tx)
}

test fund_rejects_rewritten_input_data() {
  let tx = rewritten_input(
    deposit_tx(assets.from_lovelace(2_000_000), [funder_key]),
    1,
  )
  !funded(tx)
}

test fund_fails_when_params_do_not_identify_the_wallet() fail {
  let params = DepositParams { ..deposit_params(), wallet_token_name: "other" }
  funded_with(deposit_tx(assets.from_lovelace(2_000_000), [funder_key]), params)
}

fn registers(data: Data) -> Bool {
  let initial = PolicyState { period: 0, spent: [], owed: [] }
  let tx = Transaction {
    ..placeholder,
    outputs: [
      with_depositor_data(
        wallet_output(assets.from_lovelace(10_000_000), initial),
        data,
      ),
    ],
  }
  validate_publish(
    RegisterCredential { credential: Script(deposit_hash), deposit: Never },
    tx,
    deposit_params(),
  )
}

test publish_accepts_canonical_data() {
  registers(0)
}

test publish_rejects_rewritten_data() {
  !registers(1)
}

fn unregistration() -> Certificate {
  UnregisterCredential { credential: Script(deposit_hash), refund: Never }
}

fn reregistration() -> Certificate {
  RegisterCredential { credential: Script(deposit_hash), deposit: Never }
}

fn kept_output() -> Output {
  wallet_output(assets.from_lovelace(10_000_000), state())
}

fn dropped_output() -> Output {
  let budget_data: Data = state()
  Output {
    ..kept_output(),
    datum: InlineDatum(
      wallet_types.WalletDatum {
        spenders: [Pair(budget_hash, budget_data)],
        depositors: [],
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
  validate_publish(certificate, tx, deposit_params())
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
    credential: Script(deposit_hash),
    delegate: DelegateBlockProduction { stake_pool: stranger_pool },
  }
  publishes(delegation, [wallet_input(state())], kept_output(), [delegation])
}
