use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use imprest/budget.{validate_pay, validate_publish, validate_sweep}
use imprest/types.{BudgetAction, BudgetParams, Pay, Sweep}

validator budget_policy(params: BudgetParams) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    validate_publish(certificate, self, params)
  }

  withdraw(action: BudgetAction, account: Credential, self: Transaction) {
    when action is {
      Pay -> {
        expect Script(own_hash) = account
        validate_pay(self, params, own_hash)
      }
      Sweep -> validate_sweep(self, params)
    }
  }

  else(_) {
    fail
  }
}
