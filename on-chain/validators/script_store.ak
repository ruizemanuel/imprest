// Reference scripts live at this address. Every spend fails, so nobody can consume them.
validator script_store {
  else(_) {
    fail
  }
}
