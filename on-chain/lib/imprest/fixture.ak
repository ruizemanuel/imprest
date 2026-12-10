use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address, Inline, VerificationKey}
use imprest/types.{AssetClass, PayrollRules, PolicyConfig, ada}

pub const hot_key: VerificationKeyHash =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

pub const usdm: AssetClass =
  AssetClass {
    policy: #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0",
    name: "USDM",
  }

const vendor_key: VerificationKeyHash =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const contractor_key: VerificationKeyHash =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const contractor_stake_key: VerificationKeyHash =
  #"b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3"

const employee_key: VerificationKeyHash =
  #"d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1"

const funder_key: VerificationKeyHash =
  #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

pub fn config() -> PolicyConfig {
  PolicyConfig {
    budgets: [Pair(ada, 100_000_000), Pair(usdm, 500_000_000)],
    payees: [
      Address {
        payment_credential: VerificationKey(vendor_key),
        stake_credential: None,
      },
      Address {
        payment_credential: VerificationKey(contractor_key),
        stake_credential: Some(Inline(VerificationKey(contractor_stake_key))),
      },
    ],
    payroll: PayrollRules {
      employees: [VerificationKey(employee_key)],
      min_duration: 86_400_000,
      max_duration: 2_678_400_000,
      start_margin: 3_600_000,
      recovery_grace: 2_592_000_000,
    },
    max_tx_fee: 1_000_000,
    funders: [funder_key],
  }
}
