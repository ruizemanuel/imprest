// Every account's payroll reads linear_vesting's reference script here, so no one may spend it.
validator script_store {
  else(_) {
    fail
  }
}
