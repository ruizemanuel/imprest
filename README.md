# Imprest

Imprest is an on-chain operating account for teams that pay on Cardano. It
gives a team's smart wallet a budget per asset and per period, pays payroll as
linear vestings, and charges a small protocol fee that the contract enforces.
It is built with [cardano-init](https://github.com/input-output-hk/cardano-init)
on IOG's [contracts-library](https://github.com/input-output-hk/contracts-library)
v0.2.0.

**Status:** the protocol is complete and tested on a local devnet. It is not
deployed yet, and it is not audited (see [Limitations](#limitations)). The
protocol is specified in [`spec/imprest.md`](spec/imprest.md).

## What it is and who it is for

A team that pays vendors, contractors or salaries from funds it holds on
Cardano chooses today between a multisig, which needs M signatures for every
payment, and a hot wallet, whose single key can empty it. Imprest separates
the two powers:

- A **hot key** pays recurring expenses with one signature. It can pay only
  the addresses the team listed, pay payroll only as linear vestings to the
  employees the team listed, and spend only up to a budget per asset and per
  period. The budget counts everything that leaves the account: payments in
  ADA and in each token, the ADA that travels with tokens, network fees and
  the protocol fee.
- The team's **quorum**, an M-of-N native multisig kept cold, sets those
  rules, freezes or rotates the hot key, and can close the account and take
  everything at any time.

If the hot key leaks, the most the account can lose before the quorum freezes
it is what is left of the current period's budgets (and a full budget for
each new period that starts before the freeze lands), paid to the team's own
payees and employees, to network fees and to the protocol fee. Nothing goes to
any other address.

The protocol operator earns `fee_bps` basis points of every payment. Each
deployment sets it, at most 100 (1%); the planned preprod deployment uses 20
(0.2%). The fee accrues exactly in the account's
state and is paid to the operator's address, inside the hot key's own
transaction, once it reaches a threshold. It is a parameter of each account's
`budget_policy` instance, which only that account's quorum can replace.

## Team

Emanuel Ruiz ([ruizemanuel](https://github.com/ruizemanuel) on GitHub), a
team of one.

## Architecture

An account is one UTxO of the library's smart wallet. The wallet's datum
delegates every spend to `budget_policy`, a withdraw-zero script that Imprest
adds, and every deposit to `funded_deposit`. The wallet reads the hot key from
one library Settings instance (the account Settings). A second one, the policy
Settings, validated by `policy_settings`, holds the rules (budgets, payees,
payroll rules, funders, the network fee cap), which `budget_policy` and
`funded_deposit` read. Only the
quorum changes either Settings, through their own UTxOs, so a freeze never
competes with the hot key for the wallet UTxO.

### Scripts

| Script | Source | Authorizes | Parameters | Runs from |
|---|---|---|---|---|
| `budget_policy` | Imprest | Every `Spend` of the wallet (a `Pay`): payments to listed payees, payroll vestings and the fee settlement, within the period's per-asset budgets. Also a `Sweep` of stray rewards, and its own registration as the wallet's spender. | `BudgetParams`: the wallet's credential and NFT name, both Settings policies, the period length, the `linear_vesting` hash, the quorum, and the fee terms (`fee_bps`, `fee_address`, `settle_thresholds`, `settle_min_lovelace`) | a reference input |
| `funded_deposit` | Imprest | A `Deposit` signed by a listed funder that adds only ADA and budgeted tokens, and its own registration as the wallet's depositor. | `DepositParams`: the wallet's credential and NFT name, the policy Settings policy | a reference input |
| `policy_settings` | Imprest, on the library's Settings logic | Launching, proposing, applying and closing the account's policy, by the quorum. It rejects a policy that fails `config_valid`. | the library's Settings parameters: seed UTxO, the quorum as proposer and applier, apply delay 0, token name `"settings"` | a reference input |
| `script_store` | Imprest | Nothing: it fails for every purpose, so the `linear_vesting` reference script kept at its address can never be spent. | none | (an address only) |
| `smart_wallet` | contracts-library | Holds the funds in one NFT-bearing UTxO. A `Spend` needs the hot key and `budget_policy`, a `Deposit` runs `funded_deposit`, and `Mint`, `UpdatePermissions` and `Close` need the quorum. | seed UTxO, the account Settings policy, `"settings"`, the wallet token name, admin = the quorum | a reference input |
| Account Settings | contracts-library (`settings`) | Holds the `WalletConfig`: the hot key, or a key no one holds while frozen. Changes need the quorum. | seed UTxO, the quorum as proposer and applier, apply delay 0, `"settings"` | a reference input |
| `linear_vesting` | contracts-library | Payroll: the employee claims what has vested, and the quorum cancels after `recovery_time`. | none | a reference input at `script_store`, shared by every account |
| Quorum | native script | Every quorum action, with M of its N signatures. | M and the member keys | a native witness |

Every Plutus script runs from a reference input. An account's own scripts sit
at its reference address, whose payment credential is the native script
`all [quorum]`, and the quorum takes their ADA back when it closes the account.
Each account has its own instance of every script except `linear_vesting` and
`script_store`, so most hashes depend on the account; deployed ones will be
listed under [Deployments](#deployments). Details: spec
[§4](spec/imprest.md#4-scripts) and [§5](spec/imprest.md#5-data).

### Transactions

| Transaction | Signed by | Spends the wallet UTxO | Spec |
|---|---|---|---|
| Create an account | the quorum | mints it | [§6.1](spec/imprest.md#61-create-an-account) |
| Deposit | a funder | yes | [§6.2](spec/imprest.md#62-deposit-a-funder) |
| Pay: vendor payments, payroll vestings and the fee settlement | the hot key | yes | [§6.3](spec/imprest.md#63-pay-the-hot-key) |
| Claim or cancel a payroll vesting | the employee, or the quorum after `recovery_time` | no | [§6.4](spec/imprest.md#64-payroll-claim-recovery-and-stopping) |
| Freeze, rotate or unfreeze the hot key | the quorum | no | [§6.5](spec/imprest.md#65-freeze-rotate-or-unfreeze-the-hot-key-the-quorum) |
| Change the policy | the quorum | no | [§6.6](spec/imprest.md#66-change-the-policy-configuration-the-quorum) |
| Change the period or the fee terms (a new `budget_policy` instance) | the quorum | yes | [§6.7](spec/imprest.md#67-change-instance-parameters-the-quorum) |
| Sweep stray staking rewards | anyone | no | [§6.8](spec/imprest.md#68-sweep-stray-rewards-anyone) |
| Close the account | the quorum | yes | [§6.9](spec/imprest.md#69-close-the-quorum) |
| Migrate to a new quorum | both quorums | yes | [§6.10](spec/imprest.md#610-migrate-to-a-new-quorum-both-quorums) |

The off-chain package builds every one of them (`off-chain/src/account.ts`).
Its command-line interface creates an account, deposits, pays, pays payroll,
claims a vesting and reads an account
([below](#operating-an-account)); the quorum's other transactions are built
from code for now.

### Repository layout

```
imprest/
├── Justfile        build, test and clean for every component
├── on-chain/       Aiken: validators/ and lib/imprest/, with their tests
├── off-chain/      TypeScript (MeshJS): transaction builders, CLI, unit and end-to-end tests
├── devnet/         Yaci DevKit: a throwaway local chain for the end-to-end tests
├── blueprint/      plutus.json (CIP-57), written by the on-chain build
├── spec/           the protocol specification and the measurements
├── AGENTS.md       guidance for coding agents (CLAUDE.md imports it)
└── README.md
```

The components depend on each other only through `blueprint/plutus.json` and
the root `.env` (see [AGENTS.md](AGENTS.md)).

## Pre-existing and new work

The hackathon rules ask entrants to identify every pre-existing or open-source
part of the project. This section lists them, and then what was written for
the hackathon.

### Pre-existing or open source

- **The cardano-init 0.6.1 scaffold**, the first commit (`8526a71`): the root
  and component Justfiles; all of `devnet/` (the Yaci DevKit lifecycle script,
  the script that writes the devnet's details into `.env`, the smoke test and
  its README); `on-chain/aiken.toml`; `off-chain/package.json`,
  `off-chain/tsconfig.json`, `off-chain/.env.example` and
  `off-chain/scripts/bundle-blueprint.mjs`; `.env`, `.gitignore`,
  `blueprint/.gitkeep`, `AGENTS.md`, `CLAUDE.md` and `spec/README.md`; and
  this README, since rewritten. Its `off-chain/src/node.ts`, `cli.ts` and
  `index.ts` were since extended or rewritten, and its gift card example (a
  validator, two on-chain modules, two off-chain modules, their tests and a
  spec) was removed.
- **contracts-library v0.2.0**, used unmodified through its packages
  `input-output-hk/contracts-library-aiken` and `@contracts-library/meshjs`:
  - the smart wallet, the Settings and the linear vesting contracts, whose
    compiled scripts ship in `@contracts-library/meshjs`;
  - the Aiken functions and types that Imprest's validators call:
    `settings/reference.reference_spend` and `reference_mint` (all of
    `policy_settings` except `config_valid`),
    `settings/utils.get_settings_datum`,
    `smart_wallet/utils.get_wallet_config`, `smart_wallet/withdrawal`
    (`reference_publish`, `reference_withdraw`, `own_withdrawal_data`,
    `own_withdrawal_data_in`, `stateless_data_valid`),
    `fee_cap_logic.fee_within_cap`, `hidden_outflow_logic.no_hidden_outflows`,
    `asset_list_logic.only_allowed_assets_moved`,
    `vesting/linear.bundle_well_formed`, and the Settings, wallet and vesting
    types;
  - the MeshJS helpers the builders start from: the scripts and their
    addresses, the datum, redeemer and parameter encoders (among them
    `paramsToData`, `addressToData` and `credentialToData`), and the
    transaction parts and checks for the wallet (`walletDepositParts`,
    `walletUpdatePermissionsParts`, `walletCloseParts`), the Settings
    (`proposeParts`, `applyParts`, `closeParts`, `proposalTiming`) and the
    vesting (`claimParts`, `cancelParts`, `vestedQuantity`,
    `requiredRemainder`, `sortVestingBundle`, `assertValidBundle`).
- **Tools and libraries:** Aiken v1.1.24 with `aiken-lang/stdlib` v4.0.0 and
  `aiken-lang/fuzz` v3.0.0, MeshJS (`@meshsdk/core` 2.0.1), Yaci DevKit,
  TypeScript, Vitest, tsx and dotenv.

### New for the hackathon

- The four validators in [`on-chain/validators/`](on-chain/validators/):
  `budget_policy`, `funded_deposit`, `policy_settings` and `script_store`.
- The on-chain library [`on-chain/lib/imprest/`](on-chain/lib/imprest/):
  canonical amount maps, periods and fee arithmetic (`accounting.ak`), output
  classification and rules (`outputs.ak`), the `Pay`, `Sweep` and registration
  logic (`budget.ak`), deposits (`deposit.ak`), policy validation
  (`config.ak`) and the types.
- The off-chain package [`off-chain/src/`](off-chain/src/): builders for every
  transaction above, the Plutus `Data` codecs, the account file, the quorum's
  native multisig, the measured transaction limits, the account status reader
  and the CLI.
- The tests: Aiken unit and property tests, the Aiken attack suite
  [`budget_attacks.test.ak`](on-chain/lib/imprest/budget_attacks.test.ak),
  the off-chain unit tests, and the end-to-end suites against the devnet,
  including the attacks on a node in
  [`attacks.integration.test.ts`](off-chain/src/attacks.integration.test.ts).
- The specification, [`spec/imprest.md`](spec/imprest.md), and the
  measurements, [`spec/measurements.md`](spec/measurements.md).
- The lockfiles, which pin the dependencies and the library version above:
  `on-chain/aiken.lock`, added in `7b96eb6` and changed in `a0726cd`, and
  `off-chain/package-lock.json`, added in `6be1e0c`.
- The changes to scaffold files after `8526a71`, which `git log` shows.

## Running it

### Prerequisites

`cardano-init doctor` checks for `just`, Aiken, Node.js and Yaci DevKit. The
project pins the Aiken compiler v1.1.24 (`on-chain/aiken.toml`) and needs
Node.js 22 or newer (`off-chain/package.json`). Yaci DevKit installs with
`npm install -g @bloxbean/yaci-devkit` and runs on Linux x64 and macOS arm64,
not on Windows; WSL works.

### Build and test

```bash
just build    # compile the validators, write blueprint/plutus.json, build the off-chain package
just test     # Aiken tests, off-chain unit tests, then every end-to-end suite on a throwaway devnet
just clean    # remove build artifacts
```

`just test` builds the blueprint, runs the Aiken tests and the off-chain unit
tests, then starts a throwaway Yaci devnet, runs the devnet's smoke test and
the whole off-chain suite against it, end-to-end tests included, and tears it
down. It takes about ten minutes. Without Yaci DevKit the end-to-end
suites skip themselves; set `CARDANO_INIT_REQUIRE_DEVNET=1` to make `just test`
fail instead. The components also run alone: `just test-on-chain`,
`just test-off-chain` (the end-to-end suites skip without a devnet) and
`just test-integration`.

To run one end-to-end suite against a devnet that stays up, start the devnet
in one terminal. It writes `INDEXER_URL` into `.env`, starts Yaci DevKit and
keeps running until Ctrl-C:

```bash
just -f devnet/Justfile dev
```

Once the devnet is up, from another terminal:

```bash
(cd off-chain && npx vitest run src/attacks.integration.test.ts)
just -f devnet/Justfile clean    # stops the devnet and clears .env
```

### Reading an account

```bash
just -f off-chain/Justfile dev
```

runs the CLI's `status` command. It prints the `script_store` hash from the
bundled blueprint and, given an account file (`account.json` in `off-chain/`
by default, or a path: `npm run start -- status <file>`, run from
`off-chain/`), reads that account
from the chain: its balance, each budget's cap and what was spent in the
current period, the protocol fee owed, and any pending Settings change. It
only reads the chain and never signs.

### Operating an account

The other commands run from `off-chain/` too: `npm start -- help` lists them,
and `--help` after one gives its options. They reach the chain as `status`
does (see [Network](#network)) and sign with wallet files given by path. A
wallet file holds a seed phrase or a cardano-cli payment signing key
(`PaymentSigningKeyShelley_ed25519`). The CLI never prints what a wallet file
holds, nor the provider's key; keep wallet files out of the repository.

```bash
cd off-chain
npm start -- keygen --out ~/keys/hot.skey
npm start -- create --input create.json --out account.json \
  --payer ~/keys/payer.seed --sign ~/keys/q1.seed --sign ~/keys/q2.seed
npm start -- deposit --account account.json --funder ~/keys/funder.seed ada=50
npm start -- pay --account account.json --hot ~/keys/hot.skey --to "addr_test1... ada=5"
npm start -- payroll --account account.json --hot ~/keys/hot.skey \
  --employee <key hash> --duration 30d --grace 30d ada=100
npm start -- claim --vesting <tx hash>#<index> --employee ~/keys/employee.seed \
  --account account.json
```

- `keygen` writes a new key, readable by its owner alone, to use as the hot
  key, and prints its key hash and address. The hot wallet puts up the
  collateral of each `Pay`, so it needs an output of at least 5 ADA and
  nothing else; `--collateral-from` names another wallet for it.
- `create` reads an input file with the quorum, the hot key, the policy, the
  period, the fee terms, the settle thresholds and the first funds. An amount
  in it is `{ "unit": "lovelace", "amount": "5000000" }`, or a token's policy
  id and asset name in hex as the `unit`, with the amount as a string;
  `off-chain/src/inputs.ts` reads it. The payer pays every transaction and
  needs at least four outputs, and the `--sign` wallets are as many members of
  the quorum as its threshold; `create` refuses to start without them. Every
  transaction is signed before the first is sent, each is sent once the
  provider shows the one before it, and `account.json` is written once the
  last one landed. If one fails after others landed, `account.incomplete.json`
  keeps what was published, which the quorum takes back by closing that
  account with its wallet gone ([§6.9](spec/imprest.md#69-close-the-quorum));
  `create` will not start again with that file in place.
- `deposit` checks that the funder is one of the policy's funders and that
  every token has a budget before it builds anything.
- `pay` and `payroll` are signed by the hot key. A payroll vesting starts a
  minute after the last block, and the command prints its output reference
  for the employee's `claim`.
- `claim` takes the `linear_vesting` reference script from the account file,
  or from `--vesting-ref <tx hash>#<index>` for an employee without one.

On the command line an amount is `ada=<ADA>`, `lovelace=<n>` or
`<policy id><asset name>=<n>`, and a duration is a whole number with `ms`,
`s`, `m`, `h` or `d`.

### Network

The off-chain code reads `CARDANO_NETWORK` from the root [`.env`](.env), which
is `preview` as generated. With `INDEXER_URL` set, which `just -f
devnet/Justfile dev` writes, it talks to the local devnet. Without it, it uses
Demeter's Blockfrost-compatible API and needs a `DEMETER_API_KEY` for that
network (see [`off-chain/.env.example`](off-chain/.env.example)).

## Threat model

The full threat model is in spec [§9](spec/imprest.md#9-threat-model), the
invariants are in [§7](spec/imprest.md#7-invariants), and
[§7.7](spec/imprest.md#77-tests) names the tests that cover each invariant.

- **A leaked hot key** can sign only `Pay` transactions, and `budget_policy`
  allows a `Pay` exactly one input, the wallet, no minting, and only these
  outputs: payments to listed payees, payroll vestings to listed employees
  with dates anchored to the present and the quorum as `locker`, and the fee
  settlement. Everything that leaves counts once against the period's budget
  for that asset, and each network fee has a cap. The key cannot pay itself or
  an unlisted address, move an asset that has no budget, spend the fee already
  owed on anything but its settlement (the wallet always keeps it), skip a
  settlement that is due, charge a period that has ended, add its own inputs,
  or touch either Settings. It can spend what is left of the budgets until
  the freeze lands, and a full budget for each period that starts before then
  ([§9.2](spec/imprest.md#92-a-leaked-hot-key)).
- **The quorum** is fully trusted: M of its N keys can close the account and
  take everything. It freezes or rotates the hot key through the account
  Settings, which does not spend the wallet UTxO, so a leaked key cannot race
  or block the freeze; the freeze lands once the `Propose` window has passed,
  ten minutes by default ([§6.5](spec/imprest.md#65-freeze-rotate-or-unfreeze-the-hot-key-the-quorum)).
  Changing a member means migrating the account
  ([§6.10](spec/imprest.md#610-migrate-to-a-new-quorum-both-quorums)).
- **Funders** can only add ADA and budgeted tokens. **Payees and employees**
  receive what the hot key pays and claim vestings on schedule. **The protocol
  operator** holds the fee address and nothing else: no key or setting of
  its acts on an account, and the fee terms are fixed per instance
  ([§9.3–§9.6](spec/imprest.md#93-a-leaked-funder-key)).
- **Griefing by third parties.** Anyone can register a script's stake
  credential before the account does, and a stake pool operator can send
  rewards to it. Neither reaches the account's funds. A pre-registration at
  account creation, or in a migration, makes the wallet's `Mint` fail without
  a fee. The quorum then closes the failed attempt's Settings and takes back
  its reference scripts, in two transactions, and the account is planned
  again with new seeds; the cost is a delay and the network fees of those
  transactions and of redoing the setup. At an instance change, the builder
  unregisters and registers the new credential in the same transaction; if
  rewards also reached that credential, the swap waits for a `Sweep` through
  the new instance. Anyone can sweep stray rewards from `budget_policy`'s
  reward account, and those at `funded_deposit`'s leave with the next deposit
  ([§6.7](spec/imprest.md#67-change-instance-parameters-the-quorum),
  [§9.7](spec/imprest.md#97-rewards-directed-by-a-stake-pool-operator),
  [§9.8](spec/imprest.md#98-credential-pre-registration)).

The attacks are tested at two levels: against the validators' logic in Aiken
([`budget_attacks.test.ak`](on-chain/lib/imprest/budget_attacks.test.ak)), and
against a node, where a hot key treated as public signs forged transactions
that the node must reject in the expected script
([`attacks.integration.test.ts`](off-chain/src/attacks.integration.test.ts)).

## Limitations

- **Draft, unaudited custody.** The funds sit in the smart wallet of
  contracts-library v0.2.0, a pre-release whose specification is a Draft.
  Neither the library nor Imprest's validators are audited, and neither is
  meant for mainnet funds.
- **Nothing is deployed yet.** Everything has run only on a local devnet.
- **The devnet's short horizon.** Yaci DevKit's devnet converts slots to time
  only about 300 slots ahead, so a Plutus transaction whose validity ends past
  that horizon fails in phase 1 (`TimeTranslationPastHorizon`). The end-to-end
  tests start each `Pay`'s validity 400 seconds in the past to stay inside it.
  On preprod the horizon is 36 hours.
- **Reproducing a `budget_policy` hash.** MeshJS writes a map parameter
  (`settle_thresholds`) with an indefinite length, so `aiken blueprint apply`
  gives another hash for the same parameters. Hashes come from the off-chain
  package (`budgetPolicyScript` in `off-chain/src/scripts.ts`).
- **Library helpers attach scripts inline.** Several contracts-library MeshJS
  helpers attach the scripts to the transaction. The builders replace those
  parts with by-reference ones, so a new library version means running the
  end-to-end suites again.
- **Out of scope by design** (spec [§10](spec/imprest.md#10-limitations)):
  - the quorum is fixed, and changing a member means migrating the account;
  - leaving, by closing or migrating, drops the protocol fee still owed;
  - an instance with `fee_bps = 0` avoids the fee, since the fee binds an
    account only through the instance its quorum chose;
  - until a freeze lands, after the `Propose` window, a leaked hot key can
    still spend what is left of the budgets;
  - the period length, the fee terms and the set of payable assets are fixed
    per instance, and changing them takes a new instance while frozen;
  - periods are fixed intervals counted from POSIX time 0, not calendar
    months;
  - payees are key addresses, so a payment cannot go to a script, apart from
    payroll to the vesting script;
  - an employee credential that is a script escapes the checks that keep the
    hot key from paying itself;
  - an account is one UTxO, so its payments and deposits are sequential;
  - the builders accept at most 50 payees, 30 employees, 10 funders, 8
    budgeted assets and 8 settle thresholds, the largest policy measured to
    fit ([measurements](spec/measurements.md)).

## Deployments

Imprest is not deployed yet. The preprod script addresses and policy IDs will
be listed here when the validators are deployed.
