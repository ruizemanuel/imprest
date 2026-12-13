# Imprest: Protocol Specification

> **Status: Draft.** Imprest's own validators are `budget_policy`,
> `funded_deposit`, `policy_settings` and `script_store`. Custody, settings and
> vesting are the unmodified contracts of
> [contracts-library v0.2.0](https://github.com/input-output-hk/contracts-library/tree/v0.2.0).
> This document defines what the protocol does. The validators and the
> off-chain builders are correct insofar as they match it.

## 1. Overview

Imprest is an on-chain operating account for teams that pay on Cardano. A team
that pays recurring expenses can choose between a multisig, which needs M
signatures for every payment, and a hot wallet, whose single key can empty it.
Imprest separates the two powers:

- a **hot key** pays recurring expenses, vendors and payroll, with one
  signature;
- the team's **quorum**, an M-of-N multisig kept cold, sets the rules, freezes
  or rotates the hot key, and can close the account and take everything.

An account is a library smart wallet whose `Spend` must also pass
`budget_policy`, a withdraw-0 script the wallet delegates to. With the hot key
alone, the account can only:

- pay addresses the quorum listed (`payees`);
- pay payroll as library linear vestings to credentials the quorum listed
  (`employees`), with dates anchored to the present;
- settle the protocol fee to the instance's `fee_address`.

Everything the hot key takes out counts once against a budget per asset and
per fixed period: payments in ADA and in each token, the ADA that travels with
tokens, the network fee, the protocol fee, and the ADA a fee settlement carries
for its min-UTxO. An asset without a budget cannot leave. A leaked hot key can
spend only what is left of the budgets until the quorum freezes it, and only
on the account's own payees, employees and fees (§9.2). The protocol fee,
`fee_bps` basis points of every payment, is a parameter of the account's
`budget_policy` instance, which only its quorum can replace (§8).

### 1.1 Notation

- Times are POSIX milliseconds. `lower` and `upper` are the bounds of the
  transaction's validity range.
- Amounts are integers in an asset's smallest unit; ADA is counted in lovelace.
- `/` and `%` are integer division and remainder; every operand they apply to
  is non-negative.
- For an amount map `m` (§5.1) and an asset `a`, `m_a` is the amount of `a` in
  `m`, or 0 when `a` is absent.
- The **full balance** of a script's reward account is what the ledger requires
  a withdrawal to take. It is 0 unless someone sent rewards there (§9.7).
- `L1`–`L9` are guarantees of the library (§7.1); `I1`–`I14` are Imprest's
  invariants (§7.2–§7.6). §7.7 names the tests that cover each of them.

## 2. Actors

- **Quorum.** The team's M-of-N native multisig (§4.1): the wallet's `admin`,
  the authorizer of both Settings, the `locker` of every payroll vesting, and
  the owner of the account's reference scripts. It is fully trusted: `Close`
  lets it take every asset at any time.
- **Hot key.** One verification key, the only member of the account's
  `WalletConfig` (threshold 1). It signs `Spend` transactions, which
  `budget_policy` restricts (§7.2).
- **Funders.** The keys in `PolicyConfig.funders`. They sign `Deposit`
  transactions, which may add ADA and budgeted tokens and nothing else.
- **Payees.** The addresses in `PolicyConfig.payees`. They receive payments and
  sign nothing.
- **Employees.** The credentials in `PolicyConfig.payroll.employees`. Each
  claims the payroll vestings paid to it through the library vesting contract.
- **Fee recipient.** The protocol operator, owner of `fee_address`. It receives
  fee settlements and has no other role.
- **Anyone.** Can read every account's state, submit a `Sweep` (I14), and submit
  a transaction the required parties signed, with its own collateral (§9.5).

## 3. Assets

- **Wallet NFT.** Policy: the hash of the parameterized `smart_wallet`
  validator, which is also the wallet's payment credential. Name: the
  `wallet_token_name` parameter. Minted once, by spending the wallet's seed
  UTxO; kept in the wallet UTxO by every transition; burned by `Close` (L1).
- **Settings NFTs.** One per Settings instance: the account Settings and the
  policy Settings. Policy: the hash of that Settings validator. Name:
  `"settings"` (hex `73657474696e6773`). Minted once from the instance's seed
  UTxO; never leaves the Settings UTxO; burned by the Settings `Close` (L7).

## 4. Scripts

An account is one instance of each script below, except `linear_vesting` and
`script_store`, which all accounts share.

| Script | Source | Parameters | Purposes | Role |
|---|---|---|---|---|
| `smart_wallet` | library, unchanged | `seed_utxo`; `settings_policy` = the account Settings policy; `settings_token_name` = `"settings"`; `wallet_token_name`; `admin` = quorum | spend, mint | Holds the funds in one NFT-bearing UTxO. Its datum delegates spending to `budget_policy` and deposits to `funded_deposit` (§5.6). |
| Account Settings | library `settings`, unchanged | `seed_utxo`; `propose_auth` = `apply_auth` = quorum; `apply_delay` = 0; `settings_token_name` = `"settings"` | spend, mint | `current` is the `WalletConfig` (§5.3). Its `validate_datum` accepts any value. |
| `policy_settings` | Imprest: the library's `reference_spend` and `reference_mint` with `validate_datum = config_valid` (I12) | the same as the library `settings` | spend, mint | `current` is the `PolicyConfig` (§5.2). |
| `budget_policy` | Imprest | `BudgetParams` (§5.4) | withdraw, publish | The wallet's only spender script. Validates every `Spend` (I1–I10) and keeps the account's `PolicyState` (§5.5). |
| `funded_deposit` | Imprest | `DepositParams` (§5.6) | withdraw, publish | The wallet's only depositor script (I13). |
| `linear_vesting` | library, unchanged | none | spend | Payroll: one vesting UTxO per payroll payment. |
| `script_store` | Imprest | none | fails for every purpose | Holds the `linear_vesting` reference script (§4.2). |
| Quorum | native script | M and the N member keys | — | Authorizes every quorum action (§4.1). |
| Reference address | native script `all [quorum]` | the quorum | — | Holds the account's reference scripts (§4.2). The same credential is the wallet's stake credential (§6.1). |

`budget_policy` and `funded_deposit` are parameterized by the wallet's
credential, so each account has its own instances and reward accounts. Both
fail for any purpose other than `withdraw` and `publish`. Without
`funded_deposit`, anyone could consume the wallet UTxO with deposits of no
value: a wallet without depositor scripts accepts deposits from anyone, and
the library's asset rules ignore ADA.

### 4.1 The quorum

The quorum is a native script `atLeast M [sig k1, …, sig kN]` with distinct
keys and `1 ≤ M ≤ N`. Its hash depends on the order of the keys; Imprest keeps
the order its creator gives, so the hash matches a multisig the team already
uses.

One withdrawal from its reward account, valid only with M of the N
signatures, covers every quorum check in a transaction (L9). That withdrawal
takes the full balance of the quorum's reward account, so if the team's
multisig stakes with the same credential, a quorum transaction signed in one
epoch and submitted in the next fails in phase 1, at no cost, and has to be
signed again. An account adds no rewards there: its wallet stakes with
`all [quorum]` (§6.1). The quorum's stake credential is registered in an
earlier transaction (§9.10).
`off-chain/src/assumptions.integration.test.ts` exercises the quorum on the
devnet (protocol version 11) as wallet `admin`, Settings authorizer and vesting
`locker`, and rejects one member's signature; there the withdrawal needed no
DRep delegation.

### 4.2 Reference scripts

Imprest transactions run every Plutus script from a reference input.

- An account's own scripts (`smart_wallet`, both Settings, `budget_policy` and
  `funded_deposit`) sit at the account's **reference address**, whose payment
  credential is the native script `all [quorum]`. It needs the quorum's
  signatures but has another hash, so the team's multisig wallet does not
  select those outputs as inputs. Spending them gives the quorum no power it
  lacks, and it takes their min-ADA back when it closes the account (§6.9).
- `linear_vesting`, shared by every account, sits in one output per network at
  `script_store`, a validator that fails for every purpose, so no one can spend
  it and stop every account's payroll. Its min-ADA is locked for good.

## 5. Data

All types are Aiken types, encoded as Plutus `Data` in the usual way: a record
is a constructor with index 0, and `Pairs` is a map.

### 5.1 Assets and amount maps

```aiken
pub type AssetClass { policy: PolicyId, name: AssetName }
pub const ada: AssetClass = AssetClass { policy: "", name: "" }
```

An **amount map** is a `Pairs<AssetClass, Int>`. In **canonical form** its keys
are strictly ascending, by `policy` and then by `name`, comparing bytes, so ADA
sorts first, and every value is greater than 0. A canonical map has one
representation, so two of them are equal as `Data` exactly when they hold the
same amounts.

- `value_amounts(v)`: every asset of a ledger value, ADA included, as a
  canonical map.
- `add_amount(m, a, d)`: for a canonical `m`, `m` with `d` added to `m_a`. The
  result is canonical: a new key is inserted in order, an entry that reaches 0
  is dropped, and `d = 0` leaves `m` unchanged. It fails if `m_a + d` would be
  negative.

### 5.2 `PolicyConfig`

The `current` value of the policy Settings. Only the quorum sets it.

| Field | Type | Meaning |
|---|---|---|
| `budgets` | `Pairs<AssetClass, Int>` | The cap per period of each asset. An asset absent from it cannot leave the account in a `Spend`. Must include `ada`. |
| `payees` | `List<Address>` | Full addresses, payment and stake parts, that the hot key may pay. |
| `payroll` | `PayrollRules` | Who may receive payroll vestings, and their shape. |
| `max_tx_fee` | `Int` | The largest network fee of a `Spend`, in lovelace. |
| `funders` | `List<VerificationKeyHash>` | The keys that may sign a `Deposit`. |

`PayrollRules`:

| Field | Type | Meaning |
|---|---|---|
| `employees` | `List<Credential>` | The credentials that may be the `beneficiary` of a payroll vesting. |
| `min_duration` | `Int` | The shortest allowed `end_time − start_time`, ms. |
| `max_duration` | `Int` | The longest allowed `end_time − start_time`, ms. |
| `start_margin` | `Int` | The widest validity range of a `Pay` that carries payroll, and how far past its `upper` bound `start_time` may be, ms. |
| `recovery_grace` | `Int` | The longest allowed `recovery_time − end_time`, ms. |

A configuration is valid when it passes `config_valid` (I12). Changing it does
not reset what was spent in the current period (§6.6).

### 5.3 `WalletConfig`

The `current` value of the account Settings, a library type:
`WalletConfig { members: List<VerificationKeyHash>, threshold: Int }`. A
`Spend` needs `threshold` signatures from `members` (L2). Imprest writes:

- `{ members: [hot_key], threshold: 1 }` while the account is active;
- `{ members: [FROZEN_KEY], threshold: 1 }` to freeze it, where `FROZEN_KEY` is
  28 zero bytes: a key hash for which no key is known.

### 5.4 `BudgetParams` and the `budget_policy` redeemer

The parameters of a `budget_policy` instance. They are part of its hash, so
changing any of them means a new instance (§6.7).

| Field | Type | Meaning |
|---|---|---|
| `wallet` | `Credential` | `Script(wallet_hash)`: the wallet's payment credential, which is also its NFT policy. |
| `wallet_token_name` | `AssetName` | The wallet NFT's name. |
| `account_settings_policy` | `PolicyId` | The policy of the account Settings NFT. It must equal the wallet's `settings_policy`, or I4 would read another `WalletConfig`; nothing on-chain checks this. |
| `policy_settings_policy` | `PolicyId` | The policy of the policy Settings NFT. |
| `interval` | `Int` | Period length, ms. Period *k* is `[k × interval, (k + 1) × interval)`. |
| `vesting_hash` | `ScriptHash` | The hash of `linear_vesting`. |
| `quorum` | `Credential` | The quorum: the required `locker` of every payroll vesting. |
| `fee_bps` | `Int` | The protocol fee, in units of 1/10_000 of each payment. |
| `fee_address` | `Address` | Where settlements go. |
| `settle_thresholds` | `Pairs<AssetClass, Int>` | Per asset, the whole amount owed at which a settlement becomes due (§8.3). An asset without a threshold cannot be paid. |
| `settle_min_lovelace` | `Int` | The most ADA a settlement may carry beyond the ADA fee it settles, for its min-UTxO. That extra counts against the ADA budget (I5), and after every `Pay` the wallet keeps this much in reserve (I9). |

`params_valid(params)`, checked when the instance is registered (I11):

- `interval > 0`;
- `0 ≤ fee_bps ≤ 100`;
- `settle_thresholds` has no repeated asset, every threshold is greater than 0,
  and `ada` has one, since every output carries ADA;
- `0 ≤ settle_min_lovelace ≤ 3_000_000`;
- the payment credential of `fee_address` is neither `wallet` nor
  `Script(vesting_hash)`. I4 tests `fee_address` after the wallet credential
  and before the vesting script: at the wallet's credential no settlement could
  be made, and at the vesting script's a settlement, which carries no datum,
  would be locked for good. Without a stake credential, that address would
  also turn every payroll vesting into a settlement.

The builders check the same conditions before they plan an account or publish
a new instance (§6.7), and name the parameter that fails. They also warn when
`fee_address` is in `payees`, since I4 classifies a payment to it as a
settlement.

The redeemer of the `withdraw` handler:

```aiken
pub type BudgetAction { Pay  Sweep }
```

`Pay` validates a wallet `Spend` (I1–I10); `Sweep` withdraws stray rewards
(I14).

### 5.5 `PolicyState`

`budget_policy`'s state, stored as its entry in the wallet datum's `spenders`
map.

| Field | Type | Meaning |
|---|---|---|
| `period` | `Int` | The end of the period that `spent` belongs to: a multiple of `interval`, or 0 before the first `Spend`. |
| `spent` | canonical amount map | What was charged so far in that period, per asset (I5). |
| `owed` | canonical amount map | The protocol fee accrued and not yet settled, per asset, in units of 1/`fee_scale` (§8). |

The initial state is `PolicyState { period: 0, spent: [], owed: [] }`.

### 5.6 `DepositParams`, the wallet datum and the payroll datum

```aiken
pub type DepositParams {
  wallet: Credential,
  wallet_token_name: AssetName,
  policy_settings_policy: PolicyId,
}
```

`funded_deposit` is stateless: its entry in the wallet's `depositors` map is the
library's canonical marker `0`.

The wallet datum is the library's `WalletDatum`:

```
WalletDatum {
  spenders:   [(budget_policy_hash, PolicyState)],
  depositors: [(funded_deposit_hash, 0)],
}
```

A payroll vesting carries the library's `VestingDatum { beneficiary, locker,
vesting, start_time, end_time, recovery_time }`, where `vesting` is a list of
`VestedAsset { policy, name, total }`.

## 6. Transactions

Every withdrawal from a script credential takes that reward account's full
balance. "Quorum" in a row means a withdrawal from the quorum's reward account
plus M of its N signatures.

### 6.1 Create an account

The builder picks three seed UTxOs (for the wallet, the account Settings and
the policy Settings), derives every hash off-chain, and discards seeds whose
`budget_policy` or `funded_deposit` credential is already registered (§9.8).
`linear_vesting` is published at `script_store` once per network. Then, in
this order:

1. **Publish** the reference scripts of `smart_wallet`, both Settings,
   `budget_policy` and `funded_deposit` at the reference address, in one or
   more transactions.
2. **Register the stake credentials** of the quorum, unless it is registered,
   and of `all [quorum]`: stake registrations with the ledger's deposit,
   witnessed by M of the quorum's N keys.
3. **Launch both Settings:**

   | | |
   |---|---|
   | **Inputs** | Both Settings seed UTxOs, and funding UTxOs. |
   | **Mint** | `+1 "settings"` under each Settings policy, redeemer `Mint { out_ix }`. |
   | **Outputs** | The account Settings UTxO: its NFT, inline `SettingsDatum { current: { members: [hot_key], threshold: 1 }, next: None, next_apply: None }`. The policy Settings UTxO: its NFT, `current` = the `PolicyConfig` (I12). Each carries enough ADA for a datum holding both `current` and `next`. |
   | **Authorization** | Quorum. |

   The launch's withdrawal empties the quorum's reward account, and the builder
   pays what it takes to the quorum's address (§6.9) in an output of its own,
   which the payer tops up to the min-UTxO, or adds no output when it takes 0.

4. **Mint the wallet:**

   | | |
   |---|---|
   | **Inputs** | The wallet seed UTxO, and funding UTxOs. |
   | **Mint** | `+1 wallet_token_name` under the wallet policy, redeemer `Mint { out_ix }`. |
   | **Outputs** | The wallet UTxO at `out_ix`: payment credential `Script(wallet_hash)`, the NFT, the initial funds, inline `WalletDatum { spenders: [(budget_policy, PolicyState { period: 0, spent: [], owed: [] })], depositors: [(funded_deposit, 0)] }`, no reference script. Its stake credential is `all [quorum]`, the reference address's payment credential, registered in step 2, and is permanent, since every later transition keeps the wallet's address: the quorum's signatures delegate the account's ADA and collect its staking rewards, and the hot key can do neither. It is not the quorum's own credential because every quorum transaction withdraws that account's full balance (§4.1), and rewards arriving each epoch would break any quorum transaction, a freeze included, signed in one epoch and submitted in the next. |
   | **Certificates** | Stake registration of `budget_policy` (I11) and of `funded_deposit` (I13), each with its `Publish` redeemer. |
   | **Authorization** | Quorum (the wallet's `admin`). |

Later funds arrive by `Deposit`.

### 6.2 Deposit (a funder)

| | |
|---|---|
| **Inputs** | The wallet UTxO, redeemer `Deposit { out_ix }`; the funder's UTxOs. |
| **Reference inputs** | The policy Settings UTxO; the reference scripts. |
| **Outputs** | The continuation at `out_ix`: the same address, a value at least the input's in every asset, `spenders` byte-identical, `depositors` with the same keys (L5) and `funded_deposit` still `0` (I13). |
| **Withdrawals** | `funded_deposit`. |
| **Signers** | A key in `PolicyConfig.funders`. |
| **Scripts run** | `smart_wallet` (L5) and `funded_deposit` (I13). `budget_policy` does not run, and a deposit cannot change its state. |

### 6.3 Pay (the hot key)

The only transaction that takes value out of the account, apart from the
quorum's `Close`. One `Pay` may carry several vendor payments, several payroll
vestings and at most one fee settlement.

| | |
|---|---|
| **Inputs** | Exactly one: the wallet UTxO, redeemer `Spend` (I1). The network fee comes out of it. |
| **Collateral** | The submitter's, with a collateral return. Collateral inputs are not transaction inputs. |
| **Reference inputs** | The account Settings UTxO, the policy Settings UTxO, and the reference scripts of `smart_wallet` and `budget_policy`. |
| **Outputs** | The continuation (L3), whose `spenders` entry for `budget_policy` is the next `PolicyState` (I10); vendor payments (I4a) and payroll vestings (I4b), up to the counts below; at most one settlement (I4c, §8.3). Nothing else. |
| **Mint** | None (I2). |
| **Withdrawals** | `budget_policy`, redeemer `Pay`. |
| **Certificates, proposals, donation** | No certificate that takes a deposit, no proposal procedure, no treasury donation (I8). |
| **Signers** | `threshold` of `WalletConfig.members`: the hot key (L2). |
| **Validity range** | Both bounds finite and inside one period (I3). The builders end the range just before the end of the current period when it would cross it, and within `start_margin` of its start when the `Pay` carries payroll (I4b). |
| **Fee** | At most `max_tx_fee` (I6), and charged to the ADA budget (I5). The new state records the exact fee, so the builders fix the fee before they write the datum. |

The builders refuse to pay while `budget_policy`'s reward account holds
rewards (§9.7).

The range starts at the time of the latest block, not at the local clock: the
node checks a lower bound against the slot of its tip, and a bound taken from a
clock that runs ahead of the tip is rejected as not yet valid. The upper bound
follows the rules above, so an old latest block, or a period about to end,
leaves little time to sign and submit. When the builder reads the time from the
chain, it refuses a `Pay` whose upper bound is less than 60 seconds away by the
local clock (`PayWindowError`, which carries the time left) and the caller
builds it again after the next block. A caller that passes the time itself, as
the devnet tests do, is not checked. For the same reason a `start_margin` under
five minutes draws a warning, since it caps the range of every `Pay` that
carries payroll; ten minutes is the recommended value.

The ledger sets no count of payments; a transaction's size, memory and steps do.
A `Pay` carries up to `MAX_VENDOR_PAYMENTS` vendor payments or
`MAX_PAYROLL_VESTINGS` payroll vestings (a mix takes a share of each). Each is
one less than the most that fit within 80% of the ledger's limits in the worst
case measured, because the cost of a `Pay` moves by about a point between runs.
The cases are payments of at most one token on a policy that budgets ADA and one
token. The builders refuse more than that, and they check the built transaction
against the same 80%, which decides for payments of more tokens, or an account
with more assets, than were measured. The values and the figures behind them
are in [`measurements.md`](./measurements.md) (§11). On-chain, only the
ledger's own limits apply.

### 6.4 Payroll: claim, recovery and stopping

The employee claims what has vested, and the quorum, as `locker`, cancels only
after `recovery_time` and takes what remains, both by the library's rules (L8).
To stop payroll, the quorum removes the employee from `payroll.employees`
(§6.6); a vesting already paid runs its course. A cancel constrains no output,
as in `Close` (§6.9), and the builder sends the recovered bundle and the
quorum's withdrawn rewards to the quorum's address (§6.9) in one output, so the
payer pays only the network fee.

### 6.5 Freeze, rotate or unfreeze the hot key (the quorum)

Two transactions on the account Settings UTxO, both authorized by the quorum;
neither spends the wallet UTxO. `Propose { out_ix }` needs a finite upper bound
and writes `next = Some(config)` and `next_apply = Some(t)`, with
`t ≥ upper + apply_delay = upper`. `Apply { out_ix }`, valid once
`lower ≥ next_apply`, writes `current = config`, `next = None` and
`next_apply = None`.

`config` is `{ members: [FROZEN_KEY], threshold: 1 }` to freeze, or
`{ members: [new_key], threshold: 1 }` to rotate or unfreeze. From the `Apply`
on, every `Spend` needs a signature from the new members (L2), whom the member
checks of I4 also read. `apply_delay` is 0 because a delay would protect
against no one: the quorum that applies can `Close` at once.

The builders give the `Propose` a validity window of ten minutes by default,
counted from when they build it rather than from the last block, and the
quorum signs and submits it within that window. They refuse a proposal equal
to `current`, which the Settings reject. When the proposed value needs more ADA
than the Settings UTxO holds, they add it to the continuation, which may carry
more lovelace than its input, never less. Both transactions pay the quorum's
withdrawn rewards to the quorum's address (§6.9), in an output the payer tops
up to the min-UTxO, and add no output when the withdrawal takes 0.

### 6.6 Change the policy configuration (the quorum)

The same `Propose` and `Apply` on the policy Settings UTxO, with a new
`PolicyConfig`. `config_valid` runs at both (I12). The change takes effect for
every `Spend` after the `Apply`. The wallet's `PolicyState` is untouched: what
was spent in the current period still counts, so a cap lowered below it stops
that asset until the next period. The quorum's withdrawn rewards go to the
quorum's address, as in §6.5.

Before it builds a `Propose`, the builder checks the new `PolicyConfig` with an
off-chain mirror of `config_valid` that names each conjunct it fails, and
builds nothing while any fails. The mirror only saves the quorum a refused
transaction: the validator checks the same conditions at both steps, and the
tests that show it refusing an invalid config build the `Propose` without the
mirror.

### 6.7 Change instance parameters (the quorum)

`interval`, the fee terms (`fee_bps`, `fee_address`, `settle_thresholds`,
`settle_min_lovelace`) and the set of payable assets are parameters of
`budget_policy`. Changing them replaces the instance in one `UpdatePermissions`.

| | |
|---|---|
| **Inputs** | The wallet UTxO, redeemer `UpdatePermissions { out_ix }`; the quorum's funding UTxOs. |
| **Outputs** | The continuation: the same address, the same non-ADA assets, at least the same lovelace (L4); `spenders = [(new_budget_policy, PolicyState { period: 0, spent: [], owed: [] })]`; `depositors` unchanged. |
| **Certificates** | Unregistration of the old `budget_policy` (its `publish` handler approves: the script leaves the wallet, L6); registration of the new one with its `Publish` redeemer (I11). If someone registered the new credential beforehand, the builder puts an unregistration and a registration of it in this same transaction (§9.8). |
| **Authorization** | Quorum. |

The swap takes two transactions. The first publishes the new instance's
reference script at the reference address, and its payer signs it alone; it
needs no quorum, since only the quorum can spend what lands at that address.
An output there that already holds a script under the new instance's hash holds
that very script, whoever paid it in, so the publication is skipped when one
exists, and a retired reference of the account is reused first. The second is
the `UpdatePermissions`, which runs the wallet and both instances from
reference inputs; its builder publishes nothing, and refuses to build until the
new instance's reference script is at the reference address. The builder
refuses the change unless the account is frozen (the account Settings'
`current` is `{ members: [FROZEN_KEY], threshold: 1 }`), since the new instance
starts with an empty `spent`; while the old instance's reward account holds
rewards (§9.7); while the new instance's credential is registered and its
reward account holds rewards, since the ledger refuses to unregister it, until
a `Sweep` through the new instance empties it (§6.8); when the new parameters
give the same instance; for parameters that fail `params_valid` (§5.4); and for
fee terms it would refuse at account creation (§8.3). The fee owed under the
old instance is not paid. The `UpdatePermissions` pays the quorum's withdrawn
rewards to the quorum's address, as in §6.5.

The new instance starts with an empty `spent`, so unfreezing the account in the
period of the swap gives the hot key a fresh cap on top of what it already
spent. The quorum unfreezes it after that period ends.

### 6.8 Sweep stray rewards (anyone)

| | |
|---|---|
| **Inputs** | Any, except a UTxO at the wallet's payment credential (I14). |
| **Withdrawals** | `budget_policy`, redeemer `Sweep`, its full balance. |
| **Outputs** | Anywhere. |

The balance swept is never the account's money (§9.7). The builder spends only
its payer's UTxOs and sends the balance to an address it is given, in one
output, topped up to the output's min-UTxO when the balance is smaller.

`Sweep` checks only the wallet credential, so it empties the reward account of
any `budget_policy` instance of the account, including one not swapped in yet
(§6.7). The builder sweeps the instance that its deployment names, from that
instance's reference script; for an instance not swapped in yet, the caller
first publishes its reference script at the reference address, with the same
publication transaction the swap starts with.

### 6.9 Close (the quorum)

| | |
|---|---|
| **Inputs** | The wallet UTxO and both Settings UTxOs, each with redeemer `Close`; the payer's funding UTxOs. |
| **Reference inputs** | The reference scripts of `smart_wallet`, `budget_policy`, `funded_deposit` and both Settings. |
| **Mint** | `−1` of the wallet NFT and `−1 "settings"` under each Settings policy, each with redeemer `Burn`. |
| **Certificates** | Unregistration of `budget_policy` and `funded_deposit`, which refunds their deposits; both `publish` handlers approve, since no wallet continuation remains (L6). |
| **Withdrawals** | The quorum's reward account, its full balance. |
| **Outputs** | Anywhere. The builder sends the wallet's value, the Settings' ADA, both refunded deposits and the quorum's withdrawn rewards, without the burned NFTs, in one output to the **quorum's address**: payment credential the quorum's script, no stake credential. The payer pays only the network fee. |
| **Authorization** | Quorum. |

None of the three closes reads a Settings UTxO as a reference input, so they
fit in one transaction. A second one, signed by the payer and the quorum, spends
the account's own reference scripts at the reference address (the five of §6.1,
and each `budget_policy` instance that an instance change replaced, §6.7) and
sends their ADA to the quorum's address. It spends an output of the close, so it
cannot land before the close that reads those scripts. Other accounts' scripts
at the same address and `linear_vesting` stay. The builders do not record a
script published by an instance change that then failed; the quorum takes it
back in a transaction of its own.

The builders refuse to close while `budget_policy`'s reward account holds
rewards, which a `Sweep` clears, or `funded_deposit`'s, which only a funder's
`Deposit` withdraws (§9.7). The same builder closes what is left of an account
whose wallet is gone, after a migration (§6.10) or a `Mint` that failed
(§9.8): its Settings and reference scripts, in the same two transactions, with
no certificates. It does so only when its caller asserts that the wallet is
gone, and then consults nothing on-chain, since a credential's registration can
be forged (§9.8). Without the assertion it refuses whenever it sees no wallet:
an indexer that hid a live wallet would otherwise have it close the Settings
that every `Pay` reads. The protocol fee still owed is not paid.

### 6.10 Migrate to a new quorum (both quorums)

Changing a quorum member changes the quorum's hash, a parameter of the wallet,
both Settings and `budget_policy`, so the account moves to new instances. The
new account is planned as in §6.1, with seeds of its own, and the steps of §6.1
before the `Mint` run for it: the new quorum registers its stake credentials,
publishes the new reference scripts and launches its Settings. Then one
transaction:

| | |
|---|---|
| **Inputs** | The old wallet UTxO, redeemer `Close`; the new wallet's seed UTxO; the payer's funding UTxOs. |
| **Reference inputs** | The old and the new reference scripts of `smart_wallet`, `budget_policy` and `funded_deposit`. Neither the old wallet's `Close` nor the new `Mint` reads a Settings UTxO. |
| **Mint** | `−1` of the old wallet NFT (`Burn`); `+1` of the new one (`Mint { out_ix }`). |
| **Certificates** | Unregistration of the old `budget_policy` and `funded_deposit`; registration, with `Publish`, of the new ones. |
| **Withdrawals** | The old and the new quorum's reward accounts, each its full balance. |
| **Outputs** | The new wallet UTxO, staking with `all [new quorum]`, with the old wallet's whole value, both quorums' withdrawn rewards and the initial datum. |
| **Authorization** | The old quorum and the new quorum. |

The builder refuses a new account with the same quorum; while either old
delegated script's reward account holds rewards (§9.7); when a new delegated
credential is already registered (§9.8); and before both of the new account's
Settings UTxOs exist. On-chain the old quorum could send the value anywhere;
the builder moves all of it to the new wallet. The old Settings and reference
scripts remain until the close builder, on its caller's assertion that the old
wallet is gone, takes them back to the old quorum's address (§6.9). Payroll
vestings already paid keep the old quorum as `locker`.

The new wallet starts from the initial datum, with an empty `spent`, so a
migration that keeps the hot key gives it a fresh cap in the same period, on
top of what it already spent. The quorum migrates after that period ends, or
with a new hot key.

### 6.11 Signing in turn (the quorum's members)

The quorum's members rarely sit at one machine, so a quorum transaction travels
between them as an envelope: a JSON file with `version` 1, the `network`, the
wallet `account` address, the `action` it was built for, the transaction `tx`
in CBOR hex with the witnesses it holds so far, and, for a `Propose`, the
`applyAfter` time. It holds nothing secret. The member who builds it pays its
fee and collateral and signs first; each member then adds a witness with their
own key, and anyone sends it once the quorum's native script is satisfied.

Whoever opens an envelope reads what the transaction does from its bytes and the
account file: the action, every input it spends, takes as collateral or reads,
with its address, role and value once the outputs it names are read, every
output with its role (wallet, quorum, fee address, payee, vesting, Settings,
reference address or other), the collateral return and the total collateral,
which the ledger takes instead of applying the transaction when a script
fails, the withdrawals, the certificates with the pool or DRep each delegates
to, the votes, what it mints and burns, the validity window, the required
signers, the network fee and, for a Settings transaction, the value in force and
the value proposed, for each Settings it changes. A transaction that changes
both Settings without minting both Settings tokens, as the launch of a created
or migrated account does, is no builder's, and is described as such, as is one
marked invalid, which would only take its collateral; the tools refuse to sign
or send one marked invalid. A close is said to send everything to the quorum
only when the outputs at the quorum's address hold, asset by asset, what the
spent outputs of the account, of the quorum's address and of vestings held, less
what is burned. The apply time shown for a `Propose` is the `next_apply` of the
Settings datum it creates. An envelope whose action or account differs from what
its bytes say, or whose `applyAfter` differs from that `next_apply`, is
refused; one without `applyAfter` is read from its bytes alone.

A member signs only a transaction that needs their key and that they have not
signed. A member's signature for the quorum must not also authorize a payment
from their wallet, so the tools ask before signing a transaction that spends
an output at any of the wallet's addresses, takes one as collateral (what the
collateral return does not give back to the member's key is at risk),
withdraws from the reward account of a key of the wallet, makes a certificate
for one or casts a vote with one, which a wallet that signs with every key it
holds would authorize, or spends an output they cannot read. That last case
covers the change of a transaction the member built that is still gathering
signatures: another transaction could spend it and be dressed as a quorum
operation. The member who built the transaction says to pay from their wallet. A
later transaction of a chain, which spends what the one before it creates, is
signed with the earlier file given, so its outputs are read. The tools refuse to
sign or send a transaction whose window has passed, which the ledger would
refuse anyway, and say to build it again. A browser wallet does not list the
keys that vote, so the page asks before signing a vote cast with any key.

The tools also ask before signing a transaction that mints or burns under a
policy other than the account's wallet NFT and Settings policies. A native
policy may need a key of the wallet, and since the witness set is not signed, a
redeemer shown for a policy does not prove that a script runs it. Creating and
closing an account mint and burn only under those policies. A migration, which
both quorums sign with the old account file, mints under the new account's
wallet policy, so its signers are asked, and agree once the summary, which
lists the mint, checks out.

## 7. Invariants

### 7.1 What the library guarantees

Imprest relies on these properties of contracts-library v0.2.0 and does not
check them again. References are to the library's
[smart wallet](https://github.com/input-output-hk/contracts-library/blob/v0.2.0/docs/smart-wallet/spec.md),
[settings](https://github.com/input-output-hk/contracts-library/blob/v0.2.0/docs/settings/spec.md)
and
[vesting](https://github.com/input-output-hk/contracts-library/blob/v0.2.0/docs/vesting/spec.md)
specifications.

- **L1 — Wallet identity** (smart wallet I1). The wallet is the UTxO at the
  wallet's payment credential that carries the wallet NFT. The NFT is minted
  once and burned only by `Close`.
- **L2 — Spend authorization** (smart wallet I2). A `Spend` needs `threshold`
  signatures from the `members` of the `WalletConfig` read from the account
  Settings, **and** a withdrawal for every script in `spenders`: `budget_policy`
  runs on every `Spend`. The wallet checks that the withdrawal is present, not
  which redeemer it carries.
- **L3 — Spend continuation** (smart wallet §5.2, I2). A `Spend` recreates the
  wallet at the same address, payment and stake parts, with an inline
  `WalletDatum`, the `depositors` map unchanged, the `spenders` key set
  unchanged, no reference script, and a value contained in the input's. Every
  output at the wallet's payment credential must carry the NFT
  (`validate_spend_continuation`), and only one exists (L1), so there is
  exactly one such output.
- **L4 — Admin-only changes** (smart wallet I3–I5). Only the quorum can `Mint`,
  `UpdatePermissions` or `Close`. `UpdatePermissions` keeps every non-ADA asset
  and may only add ADA. A script enters `spenders` or `depositors` only if the
  same transaction registers it with its `Publish` redeemer; a script that
  leaves both maps is unregistered.
- **L5 — Deposits only add** (smart wallet I6, I9). A `Deposit` runs every
  script in `depositors`, keeps `spenders` byte-identical and the `depositors`
  key set fixed, and only adds value.
- **L6 — Script registration** (smart wallet §6, `withdrawal.reference_publish`).
  On registration, a delegated script's `publish` handler validates its initial
  `Data`, read from the wallet output. On unregistration it approves only if
  the script leaves the wallet, or if the same transaction registers it again;
  both cases need the wallet input. Any other certificate that needs the
  script's witness, such as a delegation, is rejected; a legacy registration
  needs none and never runs the handler (§9.8).
- **L7 — Settings** (settings I1–I4, I7, R7). Only the quorum can launch,
  `Propose`, `Apply` or `Close` a Settings instance. Its NFT is unique and never
  leaves the Settings UTxO. `validate_datum` runs on the value set at launch and
  on the value proposed at `Propose` and `Apply`. `Apply` needs
  `lower ≥ next_apply`, and `Propose` writes `next_apply ≥ upper + apply_delay`.
  For the account Settings `validate_datum` accepts anything, and a `current`
  that does not decode as `WalletConfig` makes every `Spend` fail.
- **L8 — Vesting** (vesting I1, I2, I5). Only the `beneficiary` can `Claim`,
  and at most `vested(now)` of each asset; only the `locker` can `Cancel`, and
  only when `now > recovery_time` and `start_time < end_time < recovery_time`.
- **L9 — Script authorizers** (`authorization.is_authorized`). A `Script`
  credential is satisfied by the presence of a withdrawal from it. For the
  native quorum that withdrawal needs M of the N signatures (§4.1).

### 7.2 `budget_policy` on `Pay`

With redeemer `Pay`, `budget_policy` reads `state`, its entry in the wallet
input's `spenders`, and `next`, its entry in the wallet output's `spenders`. It
reads the `WalletConfig` and the `PolicyConfig` from the two Settings reference
inputs, located by their NFTs under `account_settings_policy` and
`policy_settings_policy`. It approves the transaction only if I1–I10 all hold.

- **I1 — One input.** `tx.inputs` has exactly one element, and it is the wallet
  UTxO: its payment credential is `wallet` and it carries the wallet NFT.
  The wallet pays the network fee and the submitter provides the collateral.
  With one input no one can add funds and take change at an unlisted address,
  and two accounts can never count the same output.
- **I2 — No mint.** `tx.mint` is empty. A burn would remove wallet assets
  without an output that I5 counts.
- **I3 — Period.** Both bounds of the validity range are finite. With
  `period = period_end(lower, interval) = (lower / interval + 1) × interval`:
  - `upper < period` if the upper bound is inclusive, `upper ≤ period` if it is
    exclusive, so the whole range lies in one period;
  - `period ≥ state.period`.

  The ledger includes a transaction only in a slot inside its validity range,
  so a transaction cannot be charged to a period that has ended, and `period`
  never moves back.
- **I4 — Allowed outputs.** Each output is classified in this order:
  1. payment credential `= wallet`: the **continuation** (L3);
  2. address `= fee_address`: a **settlement**;
  3. payment credential `= Script(vesting_hash)`: a **payroll** vesting;
  4. anything else: a **payment**.

  Then:
  - **(a) Payment.** Its address, payment and stake parts, is in
    `PolicyConfig.payees`. Its payment credential is not `VerificationKey(m)`
    for any `m` in the current `WalletConfig.members`, so the hot key cannot pay
    itself even if its address is listed. It carries no datum (`NoDatum`) and no
    reference script.
  - **(b) Payroll.** Its address has no stake credential, so no stake
    credential chosen by the hot key earns rewards on locked payroll. It carries
    no reference script and an inline datum that decodes as `VestingDatum`,
    with:
    - `beneficiary ∈ payroll.employees`, `beneficiary` is not
      `VerificationKey(m)` for any `m` in the current `WalletConfig.members`,
      and `locker = quorum`;
    - `upper − lower ≤ start_margin` and
      `lower ≤ start_time ≤ upper + start_margin`: wherever in its range the
      transaction lands, `start_time` is at most `start_margin` before that
      moment and at most `2 × start_margin` after it, so a vesting can neither
      start long ago, already claimable, nor far in the future;
    - `min_duration ≤ end_time − start_time ≤ max_duration`;
    - `end_time < recovery_time ≤ end_time + recovery_grace`: the schedule is
      one the library can always claim and cancel, and the quorum's recovery is
      never far off;
    - `bundle_well_formed(vesting)` (library);
    - the output's value **equals** the bundle's totals, ADA included, with no
      other asset. Value outside the bundle would be claimable at once.
  - **(c) Settlement.** At most one; exactly one when a settlement is due, and
    none otherwise. Its rules are in §8.3.
- **I5 — Gross budgets.** With

  ```
  paid      = Σ value_amounts(o.value)   over payment and payroll outputs
  extra     = lovelace(s) − whole_ada    if there is a settlement s (§8.3), else 0
  charge_a  = paid_a + fee_for_cap(paid_a, fee_bps) + (tx.fee + extra if a = ada, else 0)
  base      = state.spent   if period = state.period
              []            otherwise
  spent'    = base + charge             (add_amount, asset by asset)
  ```

  - every asset with `charge_a > 0` has a cap in `PolicyConfig.budgets`, and
    `spent'_a ≤ budgets_a`;
  - every asset with `paid_a > 0` has a threshold in `settle_thresholds`.

  `paid_ada` includes the ADA of token payments. A settlement's whole fee is
  not in `charge`: it was charged when it accrued (§8.2). Every unit that
  leaves the account therefore counts once: what a `Pay` sends, network fee and
  settlement extra included, against that `Pay`'s period, and the fee it
  settles against the period in which the fee accrued.
- **I6 — Network fee cap.** `tx.fee ≤ PolicyConfig.max_tx_fee` (library
  `fee_within_cap`). I5 bounds the network fees of a period through the ADA
  budget; I6 bounds each transaction's.
- **I7 — No empty spends.** At least one output is a payment, a payroll vesting
  or a settlement.
- **I8 — No hidden outflows.** No proposal procedure, no treasury donation, and
  no certificate that takes a deposit (stake credential, DRep or stake pool
  registration) (library `no_hidden_outflows`). Each would move wallet ADA out
  through the transaction balance, to a refund of someone else's choosing,
  without an output that I4 and I5 see.
- **I9 — Fee reserve.** In the continuation, the quantity of every token `a` is
  at least `owed''_a / fee_scale`, and the lovelace is at least
  `owed''_ada / fee_scale + settle_min_lovelace`. Payments can never spend what
  is needed to settle the fee already owed.
- **I10 — Exact state.** `next = PolicyState { period, spent: spent', owed: owed'' }`,
  compared as `Data`, with `owed''` from §8.3. `spent'` and `owed''` are
  canonical, so exactly one `next` is valid. `spent` has at most one entry per
  asset charged in the current period, each budgeted when it was charged, and
  `owed` at most one per asset in `settle_thresholds`, so the state's size is
  bounded.

Consequence of I1, I2, I4 and I8: every unit that a `Pay` takes out of the
wallet is in a payment, a payroll vesting, the settlement or the network fee.
Value can also enter the transaction, through a withdrawal or a certificate
refund, but it cannot end up in the wallet (L3).

### 7.3 `budget_policy` on `publish`

- **I11 — Publish.** `budget_policy`'s `publish` handler is the library's
  `reference_publish` with role `Spender`:
  - on registration, it approves only if `params_valid(params)` (§5.4) holds
    and its initial `Data` in the wallet output is
    `PolicyState { period: 0, spent: [], owed: [] }`;
  - on unregistration, it approves only if the script leaves the wallet, or if
    the same transaction registers it again (L6).

### 7.4 `policy_settings`

- **I12 — Configuration validity.** `config_valid` decodes the value as
  `PolicyConfig` and requires:
  - `budgets`: no repeated asset, every cap `≥ 0`, and `ada` present with a cap
    `≥ max_tx_fee`, since every `Spend` charges its network fee to ADA;
  - `max_tx_fee > 0`;
  - `payees`: no repeated address, and every payment credential is a
    `VerificationKey`. A script address applies its own rules to whoever spends
    what it receives, so a payment there could end up spendable by the hot key
    or by no one;
  - `payroll.employees`: no repeated credential;
  - `0 < min_duration ≤ max_duration`, `start_margin ≥ 0` and
    `recovery_grace > 0`. A validity range spans at least one slot (1_000 ms
    on mainnet and preprod), so a smaller `start_margin` makes every payroll
    vesting fail I4b, which fails closed; the builders warn when there are
    employees and `start_margin < 60_000`;
  - `funders`: no repeated key.

  It runs at launch, `Propose` and `Apply` (L7), so an invalid configuration
  never becomes `current`.

### 7.5 `funded_deposit`

- **I13 — Funded deposits.** The `withdraw` handler is the library's
  `reference_withdraw` with role `Depositor`. It approves only if:
  - `funded_deposit`'s `Data` is `0` in both the wallet input's and the wallet
    output's `depositors` map;
  - some key in `PolicyConfig.funders`, read from the policy Settings reference
    input, is in `extra_signatories`;
  - `only_allowed_assets_moved(tx, wallet, wallet_token_name, allowed)`, where
    `allowed` is the non-ADA assets of `PolicyConfig.budgets` grouped by policy,
    one entry per policy with exactly its budgeted names (the library reads an
    empty name list as every name of the policy): every token whose quantity in
    the wallet changes is budgeted. ADA is not checked (library rule).

  The `publish` handler is `reference_publish` with role `Depositor` and
  `stateless_data_valid`: it registers only with `Data` `0`, and unregisters as
  in L6. With L5, a deposit adds ADA and budgeted tokens, signed by a funder,
  and changes nothing else.

### 7.6 `budget_policy` on `Sweep`

- **I14 — Sweep.** With redeemer `Sweep`, `budget_policy` approves only if no
  transaction input has `wallet` as its payment credential. Since the wallet
  does not check the redeemer of `budget_policy`'s withdrawal (L2), `Sweep` has
  to reject every transaction that spends the wallet. `Pay`, conversely, fails
  without the wallet input (I1).

### 7.7 Tests

Each invariant is listed with the tests that cover it. `accounting`, `budget`,
`budget_attacks`, `config`, `deposit`, `encoding` and `outputs` are the Aiken
tests in [`on-chain/lib/imprest/`](../on-chain/lib/imprest/)
(`<name>.test.ak`). Those in `budget`, `budget_attacks` and `deposit`, and the
`mint_*` test in `config`, run a validator's logic on a transaction that the
test builds; the rest call the functions it uses directly. A test named
`attack_*`, `*_rejects_*` or `*_fails_*` passes only if the code refuses its
input. A `test … fail` passes on any error, a broken fixture included, so each
refusal test in `budget_attacks` has a twin in that file that passes: the same
transaction without the mutation. The twin keeps what the mutation adds to or
takes from the continuation, and works the state out again where the mutation
changes it; where no transaction with the mutation's certificate can pass, it
is the nearest accepted transaction. The twin shows that its attack fails on
the mutation and not on the rest of the transaction. It is a `pay_*`, `sweep_*`
or `publish_accepts_*` test (`pay_one_vendor` for an attack on `one_vendor`'s
transaction that leaves the continuation as it is), or, where the code returns
False rather than failing, the first half of the test's own `and`. `attacks`,
`account` and `assumptions` are the end-to-end tests in
[`off-chain/src/`](../off-chain/src/) (`<name>.integration.test.ts`), which
submit transactions to a Yaci devnet. In `attacks` the hot key is treated as
public: each test forges a transaction with it, checks that an honest twin of
the forgery passes the node's evaluation, and requires the node to reject the
forgery in the script that the test names. The forgeries come from
[`off-chain/src/attacks.ts`](../off-chain/src/attacks.ts), which the frontend's
Break it page runs too. `just test` runs all of them.

Two kinds of gap remain. No test here submits a transaction that L3, L4, L5 or
L8 must reject, nor one against L1's rule that only `Close` burns the wallet
NFT, L7's rules that a Settings NFT is unique and never leaves its UTxO, or
L7's rule that an `Apply` waits for `next_apply`: these library guarantees are
exercised only with transactions the library accepts. The quorum action signed
by one member, under L4, fails at the quorum's native script before the wallet
runs, and the builders refuse an early `Apply` before the library would
("applies only a pending proposal, from next_apply on, as the new current
value", in `off-chain/src/account.test.ts`). And no `Sweep` of a balance above
0 reaches the devnet, which has no stake pool to send rewards to an account.
I14's attack does not need one: a forged `Sweep` that spends the wallet
withdraws a balance of 0.

For L1–L9, the tests run the library contracts the way Imprest uses them: a
native quorum as admin, authorizer and locker, and scripts run by reference.

- **L1** — `assumptions`: "mints, updates and closes a smart wallet whose admin
  is the quorum". `account`: "closes the account and returns every asset to the
  quorum", "migrates the account to a new quorum in one transaction".
- **L2** — `attacks`: "the smart wallet rejects a payment signed with the hot
  key the quorum rotated out", and each test there that `budget_policy`
  rejects, which shows the wallet running it on a `Spend`. `account`: "rotates
  the hot key: the old key is rejected, the new one pays".
- **L3** — `account`: "creates an account and pays two vendors with the hot key
  alone"; `assumptions`: "spends the wallet as the only input, with the fee
  taken from it and collateral from another wallet".
- **L4** — `assumptions`: "mints, updates and closes a smart wallet whose admin
  is the quorum", "rejects a quorum action signed by one member". `account`:
  "changes the interval by swapping policy instances while frozen".
- **L5** — `account`: "accepts a deposit signed by a funder", which checks that
  the datum stays byte-identical and that the value only grows.
- **L6** — `budget`: `publish_accepts_valid_params_and_initial_state`;
  `budget_attacks`: `publish_rejects_nonzero_initial_period`,
  `publish_rejects_zero_entry_in_initial_state`; `deposit`:
  `publish_accepts_canonical_data`, `publish_rejects_rewritten_data`. In both
  `budget_attacks` and `deposit`:
  `publish_accepts_unregistration_as_the_wallet_drops_it`,
  `publish_fails_unregistration_without_wallet_input`,
  `publish_accepts_reregistration_with_wallet_input`,
  `publish_fails_reregistration_without_wallet_input` (the case of a `Mint`
  after a pre-registration, §9.8) and `publish_fails_delegation`.
  `account`: "changes the interval by swapping policy instances while frozen"
  (the old instance leaves), "recovers when someone pre-registers the new
  policy credential" (unregistered and registered again in one transaction),
  "closes the account and returns every asset to the quorum".
- **L7** — `assumptions`: "proposes and applies a Settings change authorized by
  the quorum". `account`: "freezes the account through account settings while
  the hot key keeps the wallet UTxO busy", which checks that `next_apply` is
  the `Propose`'s upper bound; "rejects an invalid policy config at propose
  time".
- **L8** — `account`: "pays payroll as a vesting the employee claims linearly",
  "lets the quorum recover an unclaimed vesting after recovery_time";
  `assumptions`: "cancels a vesting whose locker is the quorum after recovery".
- **L9** — `assumptions`: "rejects a quorum action signed by one member", and
  every quorum transaction in `account`.
- **I1** — `budget_attacks`: `pay_one_vendor_continuation_5_ada_more`,
  `attack_extra_input`, `attack_two_wallets_one_payment`,
  `attack_pay_without_wallet_input`.
  `attacks`: "budget_policy rejects a second input next to the wallet's, even
  when every output is an allowed payment".
- **I2** — `budget_attacks`: `attack_mint`, `attack_burn`.
- **I3** — `budget_attacks`: `pay_upper_exclusive_at_period_end`,
  `attack_upper_inclusive_at_period_end`, `attack_range_crosses_period`,
  `attack_range_crosses_period_exclusive`, `attack_open_bounds`,
  `attack_open_lower_bound`, `attack_retroactive_period`; `budget`:
  `pay_accumulates_in_same_period`, `pay_resets_in_new_period`; `accounting`:
  `period_end_vectors`, `prop_period_end_is_next_multiple`.
- **I4** — The classification: `outputs`, the `classify_*` tests.
  - (a) `outputs`: the `payment_*` tests; `budget_attacks`:
    `pay_former_hot_key`, `attack_pay_hot_key`, `attack_pay_unlisted_address`,
    `attack_payee_with_attacker_stake`, `attack_payment_datum_hash`. `attacks`:
    "budget_policy rejects a payment to an address outside the payees".
  - (b) `outputs`: the `payroll_*` tests; `budget`: `pay_payroll_vesting`;
    `budget_attacks`: the `pay_vesting_*` and `attack_vesting_*` tests.
    `attacks`: "budget_policy rejects a payroll vesting that starts in the year
    2100", "budget_policy rejects a payroll vesting whose locker is the hot
    key, not the quorum".
  - (c) `outputs`: the `settlement_*` tests; `budget`:
    `pay_keeps_remainder_after_settlement`; `budget_attacks`:
    `pay_settlement_ada_at_whole`, `attack_settlement_ada_short`,
    `pay_settles_when_due`, `attack_settlement_short`,
    `attack_settlement_foreign_token`, `pay_settlement_extra_at_min`,
    `attack_settlement_extra_above_min`, `attack_settlement_when_not_due`,
    `pay_settles_when_due_continuation_2_ada_less`, `attack_two_settlements`,
    `attack_due_without_settlement`. `attacks`:
    "budget_policy rejects a payment that leaves out the settlement it makes
    due".
- **I5** — `budget`: `pay_accumulates_in_same_period`,
  `pay_resets_in_new_period`; `budget_attacks`:
  `pay_exact_cap`, `attack_cap_plus_one`, `pay_token_with_cap_and_threshold`,
  `attack_asset_without_cap`, `attack_asset_without_threshold`,
  `pay_token_with_threshold_at_zero_fee`,
  `attack_asset_without_threshold_at_zero_fee`, `pay_network_fee_reaches_cap`,
  `attack_network_fee_over_cap`, `pay_settlement_extra_reaches_cap`,
  `attack_settlement_extra_over_cap`;
  `accounting`: `fee_for_cap_vectors`, `prop_fee_for_cap_bounds`. `attacks`:
  "budget_policy rejects a payment that takes the period's ADA one lovelace
  past its cap". `account`: "creates an account and pays two vendors with the
  hot key alone", "keeps the fee above the minimum when the state's integers
  grow", "applies a new policy config: a removed payee is rejected, spent is
  kept".
- **I6** — `budget_attacks`: `pay_fee_at_max_tx_fee`,
  `attack_fee_above_max_tx_fee`.
- **I7** — `budget_attacks`: `attack_empty_spend`. `attacks`: "budget_policy
  rejects a spend that pays nothing and only burns a fee".
- **I8** — `budget_attacks`: `attack_proposal_procedure`,
  `attack_treasury_donation`, `attack_register_certificate`,
  `attack_register_and_delegate_certificate`,
  `attack_register_drep_certificate`, `attack_register_stake_pool_certificate`.
- **I9** — `budget_attacks`: `pay_continuation_at_reserve`,
  `attack_reserve_violated`, `pay_token_continuation_at_reserve`,
  `attack_reserve_violated_token`.
- **I10** — `budget_attacks`: `attack_state_spent_understated`,
  `attack_state_owed_understated`, `attack_state_period_wrong`,
  `attack_state_not_canonical`; `accounting`: `canonical_vectors` and the
  `add_amount_*` and `prop_add_amount_*` tests; `encoding`:
  `serialises_state_as_the_off_chain_package_pins_it`,
  `serialises_busy_state_as_the_off_chain_package_pins_it` and
  `serialises_initial_state_as_the_off_chain_package_pins_it`, which pin the
  state's encoding to the one the off-chain builders write.
- **I11** — Registration: the `publish_accepts_valid_*` and `publish_rejects_*`
  tests of `budget` and `budget_attacks`. Unregistration and other
  certificates: the `publish_*_unregistration_*`, `publish_*_reregistration_*`
  and `publish_fails_delegation` tests of `budget_attacks`; `account`, "changes
  the interval by swapping policy instances while frozen", "recovers when
  someone pre-registers the new policy credential", "closes the account and
  returns every asset to the quorum".
- **I12** — `config`: every test, among them
  `mint_rejects_invalid_initial_config`, which runs the policy Settings' `Mint`
  logic (`reference_mint` with `config_valid`) and refuses to launch an invalid
  policy. `account`: "rejects an invalid policy config at propose time".
- **I13** — `deposit`: the `fund_*` and `publish_*` tests. `account`: "accepts a
  deposit signed by a funder", "rejects a zero-value deposit from a third
  party", "rejects depositing an unbudgeted token". `attacks`: "funded_deposit
  rejects a deposit signed by someone who is not a funder".
- **I14** — `budget`: `sweep_without_wallet_input`; `budget_attacks`:
  `sweep_without_wallet_input`, `attack_sweep_with_wallet_input`. `attacks`:
  "budget_policy rejects a Sweep forged by the hot key that also spends the
  wallet, through a zero-balance withdrawal", whose honest twins are a `Sweep`
  that leaves the wallet alone and a `Pay`, for the wallet's execution units.
  The unit tests "buildPay refuses while rewards are pending and buildSweep
  clears them" and "buildSwapPolicy proceeds once a sweep through the published
  new instance empties its pre-registered credential", in
  `off-chain/src/account.test.ts`, cover the builders' side, the second for an
  instance not swapped in yet (§6.7, §6.8).

The fee arithmetic of §8 is tested in `accounting`: the `accrue_*`,
`fee_for_cap_*`, `settlement_due_*` and `split_owed_*` tests and the properties
`prop_accrue_adds_paid_times_fee`, `prop_fee_for_cap_bounds` and
`prop_split_owed_roundtrip`.

## 8. Protocol fee

The fee terms are `fee_bps`, `fee_address`, `settle_thresholds` and
`settle_min_lovelace`, parameters of the `budget_policy` instance (§5.4).
`fee_bps` is in units of 1/`fee_scale`, with `fee_scale = 10_000`; it is at
most 100 (1 %). Each deployment chooses it, with no default in the builders;
the preprod deployments use 20 (0.2 %).

### 8.1 Accrual

```
owed'  = accrue(state.owed, paid, fee_bps)
owed'_a = state.owed_a + paid_a × fee_bps        for every asset a in paid
```

`owed` is kept in units of 1/`fee_scale`, so accrual is exact: nothing is
rounded, and every fraction carries over to the next payment.

### 8.2 Budget counting

For the budget, the fee is rounded up once per asset and per transaction, on
the sum of that asset's payments in the transaction rather than on each
payment:

```
fee_for_cap(p, bps) = ⌈p × bps / fee_scale⌉ = (p × bps + fee_scale − 1) / fee_scale
```

It enters `charge` when the fee accrues (I5) and is never charged again when
it is settled. For example, with `fee_bps = 20`, an ADA cap of `100_000_000`,
nothing spent yet in the period, a network fee of `300_000` and no settlement,
paying `99_500_998` charges
`99_500_998 + 199_002 + 300_000 = 100_000_000` and is accepted; paying one
lovelace more is rejected.

### 8.3 Settlement

```
due ⟺ settlement_due(owed', settle_thresholds)
    ⟺ for some asset a in owed':  owed'_a / fee_scale ≥ settle_thresholds_a
```

Every asset in `owed'` has a threshold, because I5 rejects paying an asset
without one; `settlement_due` fails on an asset without a threshold.

- **If due:** `(whole, rem) = split_owed(owed')`, with
  `whole_a = owed'_a / fee_scale` and `rem_a = owed'_a % fee_scale`, both
  canonical. Exactly one settlement output `o` exists and
  `settlement_valid(o, whole, settle_min_lovelace)` holds:
  - for every token `a`, the quantity in `o` is exactly `whole_a`;
  - `whole_ada ≤ lovelace(o) ≤ whole_ada + settle_min_lovelace`;
  - `o` carries no other asset, no datum and no reference script.

  Then `owed'' = rem`: everything whole is paid in every asset at once, and the
  fractions stay.
- **If not due:** there is no settlement output, and `owed'' = owed'`.

A settlement is required in the `Pay` whose accrual brings the whole fee owed
in some asset to its threshold or above, and allowed in no other, so the stored
`owed` is never due and the thresholds set how often settlements happen. Its
ADA above `whole_ada` covers its min-UTxO and counts against the ADA budget
(I5). When the budget has no room for it, a payment that would make a
settlement due waits for a period whose ADA budget has room; if the cap is too
small for any, the quorum raises it (§6.6). The account does not lock: I9 keeps
the fee owed in the wallet. The builders refuse to create an account, or to
swap in an instance (§6.7), whose `settle_min_lovelace` is below the min-UTxO
of a settlement carrying every token that has a threshold.

## 9. Threat model

For each actor: what it can do, what stops it, and the most the account can
lose because of it. "Loss" means value leaving the account against the
quorum's intent.

### 9.1 The quorum

Fully trusted. M compromised quorum keys can take everything with `Close`, as
the account's owner can. Out of scope.

### 9.2 A leaked hot key

**Can:** sign `Pay` transactions that pass I1–I10: pay listed payees and
employees other than the members, within the payroll rules; pay network fees up
to `max_tx_fee` each; and accrue and settle the protocol fee. It can also keep
the wallet UTxO busy (§9.9).

**Cannot:** pay any other address (I4); exceed any asset's budget in a period
(I5); move an asset without a budget (I5); charge a period that has ended
(I3); mint or burn (I2); move value through the transaction balance (I8); add
its own inputs (I1); deposit, unless it is also a funder; touch either Settings
(L7); change `spenders` or `depositors` (L3); or `Close` (L4).

**Response:** the quorum freezes it through the account Settings (§6.5), which
does not spend the wallet UTxO, so the leaked key cannot race the freeze or
block it.

**Maximum loss:** for each asset, what is left of the current period's budget,
plus one full budget for every period boundary passed before the freeze is
applied. It goes to the account's own payees and employees, to the network as
fees, and to `fee_address` as protocol fee and settlement ADA. Settlements can
also pay to `fee_address` the fee owed when the key leaked, which was counted
against the budget when it accrued and is below each asset's threshold (§8.3).
Nothing reaches an address the quorum did not list. Getting back an amount
paid to a listed payee is outside the protocol.

The member checks (I4a, I4b) catch only the hot key's own key. An employee
credential that is a script the hot key's holder controls passes them, and lets
a leaked key pay itself within the budget and the payroll rules; listing one is
a configuration risk of the quorum's. The builders warn when the hot key is in
`payees`, `funders` or `payroll.employees`.

### 9.3 A leaked funder key

**Can:** deposit ADA and budgeted tokens (I13), and keep the wallet UTxO busy
with deposits, paying a network fee each time.

**Cannot:** take anything out, change the wallet datum (L5), or deposit a token
without a budget (I13).

**Maximum loss:** none. Wallet transactions may be delayed until the quorum
removes the key from `funders` (§6.6), which does not spend the wallet UTxO.

### 9.4 A malicious employee or payee

**Can:** claim its own vestings on schedule (L8), or receive what the hot key
pays it.

**Cannot:** claim ahead of schedule, change a vesting (L8), or make the account
pay it.

**Maximum loss:** none beyond what the hot key paid it. What an employee leaves
unclaimed after `recovery_time` returns to the quorum by `Cancel`.

### 9.5 A third party

**Can:** submit a `Sweep` (I14), which moves only stray rewards; register a
credential in advance (§9.8); send its own funds to the wallet address without
the NFT, where every reader ignores them and they stay locked for good. No
Imprest builder creates such an output.

**Cannot:** spend the wallet (L2), deposit (I13), touch the Settings (L7),
unregister a delegated script (L6), forge the wallet or Settings NFTs (L1, L7),
or make one output count for two accounts (I1).

**Maximum loss:** none.

### 9.6 The protocol operator

**Holds:** `fee_address` and the code it publishes; no key in any account and
no setting that acts on one. The fee terms are fixed per instance (§6.7), and
no Imprest server is needed to build, sign or submit a payment.

**Cannot:** move, freeze or lock an account's funds, spend its reference
scripts (§4.2), change its fee terms, or stop it from leaving (§6.9).

**Maximum loss:** none beyond the fee the account accepted: `fee_bps` of its
payments, and each settlement's min-UTxO ADA, at most `settle_min_lovelace`,
which counts against the ADA budget (I5). A stolen operator key reaches only
the fees already settled at `fee_address`.

### 9.7 Rewards directed by a stake pool operator

A pool operator can name any stake credential as its pool's reward account,
without that credential's witness, so rewards can appear in `budget_policy`'s,
`funded_deposit`'s or the quorum's reward account. They are not the account's
money. The ledger requires every withdrawal to take the full balance, and
refuses to unregister an account with a balance.

- `budget_policy`: in a `Pay` the balance could only leave through outputs that
  I5 charges. Anyone can `Sweep` it (I14).
- `funded_deposit`: only a transaction that spends and recreates the wallet
  with a funder's signature can withdraw it (I13), in practice a `Deposit`.
- The quorum: its own transactions withdraw the balance, and the builders pay
  it to the quorum's address (§6.9), or into the new wallet at a migration
  (§6.10).

While a balance is pending, the builders stop with `RewardsPendingError`: for
`budget_policy`'s account before a `Pay`, an instance change, a `Close` or a
migration; for `funded_deposit`'s before a `Close` or a migration; and, before
an instance change, for the new instance's account when someone registered that
credential beforehand (§9.8), which a `Sweep` through the new instance empties
(§6.8).

**Maximum loss:** none. Each reward distribution, at most once per epoch, costs
one extra transaction.

### 9.8 Credential pre-registration

Anyone can register a stake credential without its witness, with a legacy
registration certificate and its deposit, and the ledger rejects registering a
credential twice. `budget_policy` and `funded_deposit` must be registered with
their `Publish` redeemer (L4), so a pre-registered credential has to be
unregistered first, which needs the script's own approval (L6).

- **At `Mint`.** The library requires the `Mint` to register both delegated
  scripts (L4), and with no wallet input yet the `publish` handler cannot
  approve unregistering one, so a pre-registration makes the `Mint` fail with
  that wallet seed. Both hashes are public before the `Mint`: step 1 of §6.1
  publishes the scripts, and every parameter of `funded_deposit` can be read
  from the wallet's and the policy Settings' reference scripts. A third party
  can therefore pre-register one, at the cost of a deposit it cannot get back.
  Recovery plans the account again, which picks all three seeds anew, so every
  hash that depends on one changes: the wallet, both Settings, `budget_policy`
  and `funded_deposit`. The failed attempt leaves its Settings, launched before
  the `Mint` (§6.1), and its reference scripts, which the quorum takes back as
  the bullet *After the wallet is gone* says. A `Mint` that fails this way
  breaks a ledger rule, not a script, so it is rejected without charging a fee
  or the collateral. A migration (§6.10) mints its new wallet the same way, and
  recovers the same way.
- **At an instance change** (§6.7). The builder puts an unregistration and a
  registration of the new credential in the same `UpdatePermissions`. The
  `publish` handler approves the unregistration because the same transaction
  registers it again (L6), and the attacker's deposit is refunded to that
  transaction. If rewards also reached that credential (§9.7), the ledger
  refuses the unregistration, and the swap waits for a `Sweep` through the new
  instance (§6.8).
- **After the wallet is gone.** Once no wallet holds `funded_deposit`, its
  `publish` handler approves no unregistration that leaves it unregistered, so
  a stranger's legacy registration of it stays for good, and its registration
  cannot tell whether a wallet is live. The close builder therefore does not
  consult it: it closes a wallet-less account's Settings and reference scripts
  on its caller's assertion that the wallet is gone (§6.9). The same call
  recovers from a `Mint` that failed this way, at creation or in a migration:
  on that assertion, it closes whatever Settings the failed attempt launched and
  takes back the account's reference scripts, and the account is planned again.
  The trade-off: a caller who asserts it while an indexer hides a live wallet
  closes the Settings that every `Pay` reads. The funds stay safe, since the
  wallet's `Close` reads no Settings, but closing it then needs its reference
  scripts published again.
- **The quorum and `all [quorum]`.** A pre-registration only saves the quorum
  a registration in step 2 of §6.1.

**Maximum loss:** no account funds. A `Mint` that fails this way, at account
creation or in a migration, costs a delay and network fees: those of the two
transactions that close the failed attempt's Settings and take back its
reference scripts, and those of publishing the reference scripts and launching
the Settings again. The ADA the failed attempt locked in its Settings and
reference scripts returns to the quorum.

### 9.9 Contention for the wallet UTxO

The account is one UTxO. `Pay`, `Deposit`, `UpdatePermissions` and `Close`
consume it, so concurrent ones conflict and only one wins. Only the hot key,
the funders and the quorum can build a valid transaction on it (L2, L4, I13).
Freezing, rotating and changing the policy go through the Settings UTxOs, so
contention for the wallet cannot block them.

**Maximum loss:** none; a leaked key causes delays only (§9.2, §9.3). The
builders check that the wallet UTxO is unspent when they return a
transaction, and the submit helper checks every input of the signed
transaction again just before it submits, counting one it cannot find as
spent, so a transaction built on a spent wallet UTxO stops with
`StaleAccountError` instead of reaching the node.

### 9.10 Assumptions

- The library contracts behave as their specifications state (L1–L9).
- Ledger rules: a transaction lands only in a slot inside its validity range;
  a withdrawal takes its reward account's full balance, and cannot come from
  an account that the same transaction registers; a credential cannot be
  registered twice, nor unregistered with a balance; collateral inputs are not
  transaction inputs.
- The bounds above hold on-chain alone, without the builders' refusals and
  warnings.

## 10. Limitations

- **Draft, unaudited custody.** The wallet, Settings and vesting are
  contracts-library v0.2.0, a pre-release whose smart wallet specification is a
  Draft. Neither it nor Imprest's validators are audited or meant for mainnet
  funds.
- **Fixed quorum.** Changing a member means migrating the account (§6.10).
- **Leaving drops the owed fee** (§6.7, §6.9).
- **The fee can be avoided** by deploying an instance with `fee_bps = 0`; it
  binds an account only through the instance its quorum chose.
- **Freezing waits for the `Propose` window** (§6.5). The quorum signs the
  `Propose` within it (ten minutes by default with the builders, adjustable),
  the `Apply` is valid only once it has closed, and signing the `Apply` adds to
  that wait. Until the `Apply` lands, a leaked hot key can still spend what is
  left of the budget.
- **Instance parameters are fixed.** Changing `interval` or the fee terms, or
  making a new token payable, takes a new instance (§6.7).
- **Fixed periods** count from POSIX time 0, not by calendar month.
- **Payees are key addresses** (I12): no smart wallet or DEX, apart from
  payroll to the vesting script.
- **Script employees** escape the member checks (§9.2).
- **One UTxO per account**: its payments and deposits are sequential (§9.9).
- **Bounded policy.** The account builder (`planAccount`) refuses a policy of
  more than 50 payees, 30 employees, 10 funders or 8 budgeted assets, and an
  instance of more than 8 settle thresholds; the builder that proposes a policy
  change applies the same bounds, and the one that swaps an instance (§6.7) the
  bound on settle thresholds.
  `config_valid` compares every entry with all the others, so
  creating or changing a policy costs more than linearly in its lists; `Propose`
  carries two copies of the policy; and every `Pay` reads all of it. With the
  five lists full at once, the launch, `Propose` and `Apply` stay within 80% of
  the ledger's limits (§11). On-chain nothing enforces the bounds: a larger
  policy only fails when it does not fit in a transaction.

## 11. Measurements

The size and execution units of the heaviest transactions (a `Pay` with the
most payments, a `Pay` with payroll vestings for several employees, a `Pay`
with a settlement, a `Pay` of payments with several tokens, and the account
creation and policy change transactions) are recorded in
[`measurements.md`](./measurements.md), with the number of payments and payroll
vestings that fit in one transaction and the size of a policy that can be
created and changed. The ledger's limits per transaction are 16_384 bytes,
16_500_000 memory units and 10_000_000_000 CPU steps. The builders keep a `Pay`
within 80% of the three, and the bounds on a policy (§10) keep its launch and
its changes within the same 80%. The two publication transactions are over it
in size, up to 90% of the limit: it is the size of their scripts. These limits
are the Yaci devnet's, where the measurements were taken. Preprod allows
17_500_000 memory units, and the builders hold to the devnet's limits there
too. On preprod, with the full policy and an account whose state was empty,
the payments of one token or less and the payroll vestings stay within 80% at
the pinned counts, the heaviest, W1, at 79.0% of the memory limit, as evaluated
by a preprod node. On the devnet, payments of three tokens fit 26 to a
transaction; on preprod, 26 of them stay within 80% and 35 are refused, as on
the devnet. A state that holds every asset costs more: 26 payments of three
tokens took 78.6% of the memory limit on the devnet, with such a state, and
73.6% on preprod's empty one. The other scenarios were not measured at their
pinned counts with such a state on the full policy; where it takes a `Pay` past
80%, the check of the built transaction refuses it. Evaluated with the devnet's
cost models, the same transactions take the same memory and less than 0.002%
more steps.
