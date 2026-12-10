use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils as settings_utils
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/asset_list_logic.{
  only_allowed_assets_moved,
}
use imprest/types.{
  AssetClass, DepositParams, PolicyConfig, ada, settings_token_name,
}

pub fn validate_publish(
  certificate: Certificate,
  self: Transaction,
  params: DepositParams,
) -> Bool {
  withdrawal.reference_publish(
    certificate,
    self,
    params.wallet,
    params.wallet_token_name,
    withdrawal.Depositor,
    withdrawal.stateless_data_valid,
  )
}

// The library reads an empty name list as every name of the policy and looks
// only at the first entry of a policy, so each policy gets one entry with
// exactly its budgeted names.
fn allowed_tokens(
  budgets: Pairs<AssetClass, Int>,
) -> Pairs<PolicyId, List<AssetName>> {
  pairs.foldl(
    budgets,
    [],
    fn(asset, _cap, grouped) {
      if asset == ada {
        grouped
      } else if pairs.has_key(grouped, asset.policy) {
        pairs.map(
          grouped,
          fn(policy, names) {
            if policy == asset.policy {
              [asset.name, ..names]
            } else {
              names
            }
          },
        )
      } else {
        [Pair(asset.policy, [asset.name]), ..grouped]
      }
    },
  )
}

fn fund_rule(self: Transaction, params: DepositParams) -> Bool {
  expect config: PolicyConfig = settings_utils.get_settings_datum(
    self,
    params.policy_settings_policy,
    settings_token_name,
  ).current
  and {
    list.any(
      config.funders,
      fn(funder) { list.has(self.extra_signatories, funder) },
    ),
    only_allowed_assets_moved(
      self,
      params.wallet,
      params.wallet_token_name,
      allowed_tokens(config.budgets),
    ),
  }
}

pub fn validate_fund(
  self: Transaction,
  params: DepositParams,
  own_hash: ScriptHash,
) -> Bool {
  withdrawal.reference_withdraw(
    self,
    params.wallet,
    params.wallet_token_name,
    own_hash,
    withdrawal.Depositor,
    fn(tx) { fund_rule(tx, params) },
  )
}
