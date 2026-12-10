use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}

pub type AssetClass {
  policy: PolicyId,
  name: AssetName,
}

pub type PayrollRules {
  employees: List<Credential>,
  min_duration: Int,
  max_duration: Int,
  start_margin: Int,
  recovery_grace: Int,
}

pub type PolicyConfig {
  budgets: Pairs<AssetClass, Int>,
  payees: List<Address>,
  payroll: PayrollRules,
  max_tx_fee: Int,
  funders: List<VerificationKeyHash>,
}

pub type PolicyState {
  period: Int,
  spent: Pairs<AssetClass, Int>,
  owed: Pairs<AssetClass, Int>,
}

pub type BudgetParams {
  wallet: Credential,
  wallet_token_name: AssetName,
  account_settings_policy: PolicyId,
  policy_settings_policy: PolicyId,
  interval: Int,
  vesting_hash: ScriptHash,
  quorum: Credential,
  fee_bps: Int,
  fee_address: Address,
  settle_thresholds: Pairs<AssetClass, Int>,
  settle_min_lovelace: Int,
}

pub type BudgetAction {
  Pay
  Sweep
}

pub type DepositParams {
  wallet: Credential,
  wallet_token_name: AssetName,
  policy_settings_policy: PolicyId,
}

pub const ada: AssetClass = AssetClass { policy: "", name: "" }

pub const settings_token_name: AssetName = "settings"
