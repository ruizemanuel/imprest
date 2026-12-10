use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use imprest/deposit.{validate_fund, validate_publish}
use imprest/types.{DepositParams}

validator funded_deposit(params: DepositParams) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    validate_publish(certificate, self, params)
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    validate_fund(self, params, own_hash)
  }

  else(_) {
    fail
  }
}
