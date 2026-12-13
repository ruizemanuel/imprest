# Imprest

Imprest is an on-chain operating account for teams that pay on Cardano. It
gives a team's smart wallet a budget per asset and per period, pays payroll as
linear vestings, and charges a small protocol fee that the contract enforces.
It is built with [cardano-init](https://github.com/input-output-hk/cardano-init)
on IOG's [contracts-library](https://github.com/input-output-hk/contracts-library)
v0.2.0.

**Status:** the protocol is complete, tested on a local devnet, and deployed on
preprod as two accounts ([Deployments](#deployments)). A web frontend, hosted
at <https://imprest-one.vercel.app>, shows their status, makes payments and
deposits from a browser wallet, builds the quorum's operations and passes them
between its members to sign (**Sign and pass**), and has a
[Break it](#break-it) page where anyone can attack the `open` account
([Running the frontend](#running-the-frontend)). It is not audited (see
[Limitations](#limitations)). The protocol is specified in
[`spec/imprest.md`](spec/imprest.md), and the business case is in the pitch
deck, [`pitch/imprest-pitch.pdf`](pitch/imprest-pitch.pdf).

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
deployment sets it, at most 100 (1%); the preprod deployments use 20 (0.2%).
The fee accrues exactly in the account's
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
`script_store`, so most hashes depend on the account; the deployed ones are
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

The off-chain package builds every one of them: `off-chain/src/account.ts`
creates the account and builds deposits, payments, payroll and the sweep, and
`off-chain/src/governance.ts` builds the quorum's hot-key and policy changes,
the instance swap, the close and the migration. Its command-line interface
runs each one
([below](#operating-an-account)). The frontend runs a payment, a deposit,
the quorum's hot-key and policy changes, the cancel of a payroll vesting and
the close ([Running the frontend](#running-the-frontend)). Creating an
account, claiming a vesting, sweeping, swapping the `budget_policy` instance
and migrating are left to the CLI.

### Repository layout

```
imprest/
├── Justfile        build, test and clean for every component
├── on-chain/       Aiken: validators/ and lib/imprest/, with their tests
├── off-chain/      TypeScript (MeshJS): transaction builders, CLI, unit and end-to-end tests
├── frontend/       Next.js: the account pages and the restricted chain proxy, with their tests
├── devnet/         Yaci DevKit: a throwaway local chain for the end-to-end tests
├── deployments/    the accounts deployed on preprod: account files and their create inputs
├── blueprint/      plutus.json (CIP-57), written by the on-chain build
├── spec/           the protocol specification and the measurements
├── pitch/          the pitch deck (PDF)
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
  `index.ts` were since extended or rewritten, `bundle-blueprint.mjs` was
  changed to rewrite its output only when the blueprint changes, and its gift
  card example (a validator, two on-chain modules, two off-chain modules,
  their tests and a spec) was removed.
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
  TypeScript, Vitest, tsx and dotenv; in the frontend, Next.js 16.5.1 and
  React 19.3.1.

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
  native multisig, the measured transaction limits, the account status reader,
  the description of a transaction read from its bytes, the transaction file
  that carries it between the quorum's members, and the CLI.
- The tests: Aiken unit and property tests, the Aiken attack suite
  [`budget_attacks.test.ak`](on-chain/lib/imprest/budget_attacks.test.ak),
  the off-chain unit tests, and the end-to-end suites against the devnet,
  including the attacks on a node in
  [`attacks.integration.test.ts`](off-chain/src/attacks.integration.test.ts).
- The specification, [`spec/imprest.md`](spec/imprest.md), and the
  measurements, [`spec/measurements.md`](spec/measurements.md).
- The two accounts deployed on preprod, in
  [`deployments/preprod/`](deployments/preprod/), and the TestUSD test token
  that they budget (see [Deployments](#deployments)).
- The frontend, [`frontend/`](frontend/): the account pages, the pay,
  deposit, quorum and sign-and-pass screens with their browser-wallet
  connection, their view models, and the chain proxy with its request list
  and rate limit.
- The lockfiles, which pin the dependencies and the library version above:
  `on-chain/aiken.lock`, added in `7b96eb6` and changed in `a0726cd`,
  `off-chain/package-lock.json`, added in `6be1e0c`, and
  `frontend/package-lock.json`.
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
just build    # compile the validators, write blueprint/plutus.json, build the off-chain package and the frontend
just test     # Aiken tests, off-chain and frontend unit tests, then every end-to-end suite on a throwaway devnet
just clean    # remove build artifacts
```

`just test` builds the blueprint, runs the Aiken tests and the off-chain unit
tests, builds the off-chain package and runs the frontend's tests, then starts
a throwaway Yaci devnet, runs the devnet's smoke test and
the whole off-chain suite against it, end-to-end tests included, and tears it
down. It takes about ten minutes. Without Yaci DevKit the end-to-end
suites skip themselves; set `CARDANO_INIT_REQUIRE_DEVNET=1` to make `just test`
fail instead. The components also run alone: `just test-on-chain`,
`just test-off-chain` (the end-to-end suites skip without a devnet),
`just test-frontend` and `just test-integration`.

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
  last one landed. If one fails after others were sent, `account.incomplete.json`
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

The quorum's commands take the account file, a `--payer` wallet that pays the
fee and puts up the collateral, and either `--sign` with as many members'
wallets as the threshold, to sign and send at once, or `--export <tx.json>`, to
write the transaction for the members to sign in turn:

```bash
npm start -- freeze --account account.json --payer ~/keys/q1.seed --export freeze.json
npm start -- tx show freeze.json --account account.json
npm start -- tx sign freeze.json --wallet ~/keys/q2.seed --account account.json
npm start -- tx submit freeze.json --account account.json
npm start -- apply-account --account account.json --payer ~/keys/q1.seed \
  --sign ~/keys/q2.seed
```

- `freeze`, `rotate --hot-key <hash>` and `unfreeze --hot-key <hash>` propose
  a change to the hot key, and `apply-account` applies it once the proposal's
  window has passed. `propose-policy --policy <file>` proposes a new policy,
  written as the `config` of a create input; it lists every problem the
  validator would refuse it for, and every warning, and builds nothing while
  there is a problem. `apply-policy` applies it. A proposal's window is ten
  minutes, or `--window <duration>`, and it applies once the window closes.
- `cancel --vesting <tx hash>#<index>` takes back what is left of a payroll
  vesting once its recovery time has passed. `sweep --to <address>` sweeps
  stray staking rewards, and anyone may send it.
- Changing the period or the fee terms takes two steps:
  `publish-instance --changes <file>` publishes the new `budget_policy`
  instance, signed by the payer alone, and `swap --changes <file> --out
  <account.json>` swaps it in on a frozen account and writes the account file
  for the new instance. The changes file holds any of `interval`, `feeBps`,
  `feeAddress`, `settleThresholds` and `settleMinLovelace`.
- `close` sends everything the account holds to the quorum's address, in two
  transactions; with `--export` the second goes to `<tx>-2.json`, to send once
  the first has landed. `--wallet-gone` closes what is left of an account
  whose wallet is already gone, such as a create that stopped midway.
- `migrate --input <create.json> --out <account.json>` moves the account to
  the quorum and policy of a create input: it launches the new account, signed
  by the new quorum's members, and then moves the funds, which both quorums
  sign.
- Every quorum command prints what the transaction does before it is signed.
  `tx show` prints it for a transaction file, with the outputs it spends and
  where each one sits, where its collateral goes if a script fails, who signed
  it and how long it can land; `tx sign` adds a wallet's signature to the file
  if the transaction needs it; `tx submit` sends it once it holds every
  signature it needs. `tx sign` and `tx submit` refuse a transaction whose
  window has passed, or one marked invalid, which would only take its
  collateral. `tx sign` also refuses one that spends or takes as collateral
  the wallet's own outputs unless `--spend-my-utxos` says to pay from them, as
  the member who built it does, one that spends an output it cannot read,
  which may be the wallet's change from a transaction still gathering
  signatures, and one that mints or burns under a policy that is not the
  account's. A migration mints the new account's wallet NFT, so each member
  of both quorums signs it with `--spend-my-utxos` once the summary, which
  lists the mint, checks out. The second file of a close spends what the
  first creates, so it is signed with the first beside it:
  `tx sign close-2.json --wallet q1.seed --account account.json --after close.json`.
  The file holds the transaction and its signatures, nothing secret
  ([§6.11](spec/imprest.md#611-signing-in-turn-the-quorums-members)).

### Network

The off-chain code reads `CARDANO_NETWORK` from the root [`.env`](.env), which
is `preprod`, where the accounts under [Deployments](#deployments) are. With
`INDEXER_URL` set, which `just -f devnet/Justfile dev` writes and `just -f
devnet/Justfile clean` clears, it talks to the local devnet. Without it, it
uses Demeter's Blockfrost-compatible API and needs a `DEMETER_API_KEY` for
preprod, which you create at [demeter.run](https://demeter.run) and put in
`off-chain/.env.local` (see [`off-chain/.env.example`](off-chain/.env.example)).

### Running the frontend

A hosted copy runs at <https://imprest-one.vercel.app>, on Vercel, against the
same preprod deployments; its chain proxy counts the limits below in each of
Vercel's instances. To run it yourself, the frontend needs Node.js 22 and a
Demeter API key for Cardano preprod, the
same kind of key the CLI uses ([Network](#network)). Put it in
`frontend/.env.local`, then start it:

```bash
cp frontend/.env.example frontend/.env.local   # then set DEMETER_API_KEY in it
just frontend
```

`just frontend` builds the validators and the off-chain package, installs the
frontend and serves it at http://localhost:3000 until Ctrl-C. Its pages:

- `/` shows the two accounts under [Deployments](#deployments): what each can
  still spend in the current period, when the period resets, and its balance.
- `/accounts/demo` and `/accounts/open` show an account in five tabs.
  **Status** is its full status, read again every 20 seconds: each budget's
  cap, what the period spent and what is left, the balance without the wallet
  NFT, the protocol fee owed, the hot key and whether the quorum froze it,
  pending Settings changes and when they apply, and the payees, employees and
  funders. **Pay**, **Deposit**, **Quorum** and **Sign and pass** sign with a
  browser wallet (below).
- `/open` shows the same for an account file of your own, read in the browser.
  A file whose account was closed or migrated gets a message that says so.
- `/break-it` lets anyone try, with the `open` account's hot key, the
  attacks the validators must refuse ([Break it](#break-it)).

Paying and depositing take a [CIP-30](https://cips.cardano.org/cip/CIP-30)
wallet extension, such as Lace or Eternl, set to preprod. The page asks the
wallet for its UTxOs, its change address and a signature, and builds the
transaction in the browser with the same off-chain package as the CLI
(`off-chain/src/cip30.ts`). The page never sees the wallet's keys.

- **Pay** is for the wallet that holds the account's hot key. It checks that
  key against the account's current WalletConfig first, and says so when the
  wallet holds another key or the quorum froze the account. Each payment goes
  to one of the policy's payees, or to an employee as a vesting that starts
  about a minute after the payment and lasts as long as you set, with the
  grace after which the quorum can take back what is unclaimed. Before you
  sign, the page shows what is paid, the operator's fee, a settlement when one
  is due, the network fee and what is left of each cap; after, the
  transaction on Cardanoscan and the account read again. The collateral, an
  output of at least 5 ADA and nothing else, comes from the same wallet.
- **Deposit** is for the wallet of one of the policy's funders. It checks
  that the wallet's key is a funder's and that every token has a budget before
  it builds anything, and the deposit, its fee and its collateral come from
  that wallet. The page never shows the account's address as a place to send
  funds: anything sent there outside a deposit is locked for good.
- **Quorum** is for the wallet of one of the quorum's members, which pays the
  fee and the collateral of what it builds and signs it first. It proposes
  freezing the hot key, a new hot key (typed in, or the connected wallet's
  own), or a new policy, and applies a proposal once its time has come, with a
  countdown until then. The policy form starts from the policy in force, with
  the budgets, payees, employees and funders as lists, and shows as you type
  every problem the validator would refuse it for and every warning. It also
  finds the payroll vestings of the policy's employees that the quorum can
  take back, and closes the account after a confirmation that everything goes
  to the quorum's address. Swapping the `budget_policy` instance and migrating
  are left to the command line, since both write a new account file and the
  migration needs the new quorum's wallets too.
- **Sign and pass** takes what Quorum builds, or a transaction file pasted or
  opened from another member or from the CLI's `--export`. It shows what the
  transaction does, read from its bytes, what it spends, where its collateral
  goes if a script fails, which members signed it, how many signatures it
  still needs and how long it can land. **Sign** is enabled for a member who
  has not signed yet, and **Submit** once it holds enough. A transaction that
  spends the connected wallet's outputs, puts them up as collateral, or spends
  an output the page could not read is signed only after a confirmation that
  shows what leaves the wallet and what its collateral risks. One marked
  invalid is never signed. The file can be downloaded to pass on; it holds
  the transaction and its signatures, nothing secret. A file whose window has
  passed says to build the proposal again.

After a transaction is sent, the page reads the account again. When the
chain proxy cannot confirm the outcome, it never offers the same transaction
again: it shows the transaction's hash and offers to look for it on preprod.
When a wallet switches accounts while it signs, the page asks to connect it
again rather than keep the old key.

The browser never sees the key. It reads the chain through the app's own
`/api/chain` route, which runs on the server and:

- forwards only the requests the pages make: the latest block, the protocol
  parameters, an address's UTxOs, a transaction's outputs, a script, a
  reward account, a transaction to evaluate and a transaction to submit (the
  list is in
  [`frontend/src/lib/proxy-policy.ts`](frontend/src/lib/proxy-policy.ts),
  with its test), and only to Cardano preprod, whatever `CARDANO_NETWORK`
  says; while a local devnet has `INDEXER_URL` set in `.env`, it forwards
  to the devnet instead;
- adds the key as a `project_id` header, never in a URL, and refuses to
  follow redirects;
- takes request bodies of at most 64 KiB;
- allows each visitor 120 reads and 10 transactions to evaluate or submit a
  minute, and all visitors together 1,200 requests a minute. The counts live
  in the memory of each server process, so on a host that runs several
  instances, such as Vercel, each instance counts on its own. A visitor is
  told apart by the `x-forwarded-for` header, which Vercel sets and a client
  elsewhere can forge; the overall cap holds either way;
- says which limit a refused request ran into, the visitor's or everyone's;
- removes the key and the provider's host from every error it returns or
  logs, passes a rejected transaction's error on whole, and keeps the details
  of a failed connection in the server's log: the browser only learns that the
  provider did not answer, and, for a transaction, that its outcome is
  unknown, so the page watches the chain for it instead of sending it again.

Since those counts are per instance, the hosted copy adds a rate-limit rule
in its Vercel project's firewall: each IP address may send 150 requests a
minute to `/api/chain/*`, counted across all instances, and Vercel answers
the rest with a 429 of its own before they reach the proxy. The page reads
that answer as a request limit and asks to wait a minute; a transaction it
stops was not sent. The rule lives in the Vercel project, not in this
repository, so a copy deployed to another Vercel project needs the same rule
set there.

`just build` builds the frontend too, and `just test` runs its tests (Vitest,
then a type check) after the off-chain ones. The component also runs on its
own once the off-chain package is built (`just build-off-chain`):
`just -f frontend/Justfile build`, `test`, `dev` and `clean`.

### Break it

`/break-it` treats the hot key of the [`open`](#open) account as public, the
way a leaked key would be. Each card on the page is one attack from the threat
model: a payment to an address outside the payees, a payment one lovelace past
the cap, a second input next to the wallet's, a spend that pays nothing, a
payroll vesting that starts in 2100 or names the hot key as its `locker`, a
payment that skips the settlement it makes due, a forged `Sweep`, and a
deposit signed by someone who is not a funder. **Try it** builds the attack in
the browser with the off-chain package
([`off-chain/src/attacks.ts`](off-chain/src/attacks.ts)), has the hot key and
your wallet sign it, sends it to preprod and shows the validator that refused
it, what it was checking (the spend of the account's UTxO, or a zero
withdrawal), the script's hash and the node's answer. The last card, **Pay
honestly**, sends 1 ADA from the account to its payee with the same key, which
the validators allow, and which counts against the day's budget.

- Before an attack goes out, the page builds the honest transaction it is a
  copy of and has the node evaluate it, so that the refusal comes from the one
  rule the attack breaks. The attack carries twice the honest twin's execution
  units and is sent without an evaluation of its own: the provider's
  evaluation of a failing transaction does not name the script, while the
  node's refusal of a submission does.
- The hot key's address holds nothing, so your wallet puts up the collateral:
  its smallest output of 5 ADA or more that holds ADA alone. The node runs the
  scripts before it accepts a transaction and refuses one whose script fails,
  so the collateral is not taken. After each refusal the page reads the
  account's UTxO and your collateral again to show that both are where they
  were. This is preprod: its ADA has no value.
- The second-input attack adds one of your wallet's outputs, and the deposit
  attack has the hot key sign where a funder should.
- An attack the account's state does not allow says so instead of offering a
  try. Skipping a settlement needs a payment that brings the fee owed to its
  threshold, 1 ADA on `open`, which takes about 500 ADA of payments, ten days
  of its budget.
- Each try takes 2 of a visitor's 10 evaluations and submissions a minute
  through the chain proxy, and the forged `Sweep` takes 3, since its honest
  twin is two transactions.

The hot key is in
[`deployments/preprod/open-hot-key.json`](deployments/preprod/open-hot-key.json),
and the page offers it for download in the format of cardano-cli. The page
reads that file when it is built, so a new key takes a new build. The
end-to-end tests also send every attack to a devnet
([Threat model](#threat-model)).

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
The forgeries come from [`attacks.ts`](off-chain/src/attacks.ts), which the
[Break it](#break-it) page runs against the `open` account on preprod; one
of the end-to-end tests runs every attack with a browser wallet's interface
putting up the collateral.

## Limitations

- **Draft, unaudited custody.** The funds sit in the smart wallet of
  contracts-library v0.2.0, a pre-release whose specification is a Draft.
  Neither the library nor Imprest's validators are audited, and neither is
  meant for mainnet funds.
- **The devnet's short horizon.** Yaci DevKit's devnet converts slots to time
  only about 300 slots ahead, so a Plutus transaction whose validity ends past
  that horizon fails in phase 1 (`TimeTranslationPastHorizon`). The end-to-end
  tests start each `Pay`'s validity 400 seconds in the past to stay inside it.
  On preprod the horizon is 36 hours.
- **Reproducing a `budget_policy` hash.** MeshJS writes a map parameter
  (`settle_thresholds`) with an indefinite length, so `aiken blueprint apply`
  gives another hash for the same parameters. Hashes come from the off-chain
  package (`budgetPolicyScript` in `off-chain/src/scripts.ts`).
- **Browser wallets and the quorum's script.** A member's key appears in a
  quorum transaction only inside the quorum's native script, and a CIP-30
  wallet may decline to sign for a key it does not see in `required_signers`.
  The page checks after each signature that the wallet's key signed, and says
  so when it did not; the tests sign with a wallet that does. The CLI's `tx
  sign` signs with any wallet file.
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

Two accounts run on the Cardano preprod testnet. They share one quorum, one
`linear_vesting` reference script and one test token, and differ in their hot
key, their budgets and their payroll rules. The links go to the
[preprod Cardanoscan](https://preprod.cardanoscan.io) explorer.

Each account has an account file in [`deployments/preprod/`](deployments/preprod/),
which `status` and the other commands read, and next to it the input file that
`create` took (`demo.input.json`, `open.input.json`). From `off-chain/`, with a
preprod `DEMETER_API_KEY` (see [Network](#network)):

```bash
npm run start -- status ../deployments/preprod/demo.json
npm run start -- status ../deployments/preprod/open.json
```

Everything below is public testnet data. The funds are test ADA that belong to
the author's own wallets, and every payee, employee and fee address is one of
them.

### Shared

| | |
|---|---|
| `script_store` | hash `22c9a103ed3f2fa97c982d76d6e2af50c5d54ac306983b196c8fcdab`, address [`addr_test1wq3vnggra5ljl2tunqkhd4hz4agvt422cvrfswcedj8um2cwsu3l3`](https://preprod.cardanoscan.io/address/addr_test1wq3vnggra5ljl2tunqkhd4hz4agvt422cvrfswcedj8um2cwsu3l3) |
| `linear_vesting` | hash `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1`, address [`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`](https://preprod.cardanoscan.io/address/addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq) |
| `linear_vesting` reference script | output [`9a948a9f810a7a48888c664a33ef18aca648102a63f0d5c3e4aa678de4402bb8#0`](https://preprod.cardanoscan.io/transaction/9a948a9f810a7a48888c664a33ef18aca648102a63f0d5c3e4aa678de4402bb8), at the `script_store` address; both accounts use it |
| TestUSD | policy ID [`4cc66b8013dcbe41d30feb1326b9e2a39b746488a8b4cb10a97edf7f`](https://preprod.cardanoscan.io/tokenPolicy/4cc66b8013dcbe41d30feb1326b9e2a39b746488a8b4cb10a97edf7f), asset name `TestUSD` (`54657374555344`), no decimals, 1,000,000 minted in [`330022db…06f1`](https://preprod.cardanoscan.io/transaction/330022db5c7981f2b90901fc6d43f28a862e87cb5acf98e644b73b20bbf006f1); the same policy also has the seven assets `TestUSD0000000000000000000000001` to `…7`, 10^12 of each minted in [`9dc43f98…3dd1`](https://preprod.cardanoscan.io/transaction/9dc43f981ef56c583b6a997865b84fc089e19272cd82a8aa20a23fbf2a883dd1) for the [measurement on preprod](spec/measurements.md#on-preprod), now at the quorum's address |
| Quorum | native script `bd6f26cecf160471515d35723d6c48eef17a7472a88c11b834fa159e`, 2 of the 3 keys `49ffeda5d63ed0cfbd81ff984bc551d4decaeed8e8543db1d5c39273`, `7fc7604815fefcb468b8f8a2a660b25e09761bbde4eda0dd65c061d0` and `67093e8ccef007c12d9e8f547bdf18b3949e66a7de6cd616e3e8fb6f` |
| Reference address | [`addr_test1wp5cn678d9ahp8zm9tza2jmfx6v6pnvaqqlftgg7c9hw2fgcjuz8c`](https://preprod.cardanoscan.io/address/addr_test1wp5cn678d9ahp8zm9tza2jmfx6v6pnvaqqlftgg7c9hw2fgcjuz8c), the native script `all [quorum]`, where each account keeps its own scripts as reference inputs |
| Fee address | [`addr_test1qr53zekzfp5kslr76d0ec8z69u9swr6m0rld7v7ktnucfm36h45p2mxjwqh2qu9cgqgemy79u5q5k2hj2qkql3c846gqsjslae`](https://preprod.cardanoscan.io/address/addr_test1qr53zekzfp5kslr76d0ec8z69u9swr6m0rld7v7ktnucfm36h45p2mxjwqh2qu9cgqgemy79u5q5k2hj2qkql3c846gqsjslae); `fee_bps` 20 (0.2%); a settlement is due once the fee owed reaches 1 ADA or 5 TestUSD, and it may carry up to 2 ADA beyond the ADA fee, for its min-UTxO |

TestUSD is a test token made for this deployment, so that budgets per asset
can be shown with a second asset. It has no value and is not a stablecoin. Its
policy is a native script that needs one key, so the holder of that key can
mint more.

### `demo`

The account for trying every feature. Its hot key is private.

| | |
|---|---|
| Wallet address | [`addr_test1xqxjhkv822k3cw0ufzslzh34rkyhp07n6y5ce55jezvn6xmf384uw6tmwzw9k2k9649kjd5e5rxe6qp7jks3astwu5jsaftsqy`](https://preprod.cardanoscan.io/address/addr_test1xqxjhkv822k3cw0ufzslzh34rkyhp07n6y5ce55jezvn6xmf384uw6tmwzw9k2k9649kjd5e5rxe6qp7jks3astwu5jsaftsqy) |
| Wallet NFT | policy ID [`0d2bd98752ad1c39fc48a1f15e351d8970bfd3d1298cd292c8993d1b`](https://preprod.cardanoscan.io/tokenPolicy/0d2bd98752ad1c39fc48a1f15e351d8970bfd3d1298cd292c8993d1b), which is the hash of the wallet script; asset name `wallet` (`77616c6c6574`) |
| `budget_policy` | hash `861593905139eb70ca20747be574c738b60edc4dc940c0a4dad3716f`, reward address `stake_test17zrptyus2yu7kux2yp68het5cuutvrkufhy5ps9ymtfhzmc3ks38n` |
| `funded_deposit` | hash `db76e23dd784d983b07a350484bdf23ccdcbc345cecacd800b9c6143`, reward address `stake_test17rdhdc3a67zdnqas0g6sfp9a7g7vmj7rgh8v4nvqpwwxzsclc25n7` |
| Account Settings | policy ID [`ade78af13b94a57b2d2844f34685fd1630fc1dfd8a771e091fc96a80`](https://preprod.cardanoscan.io/tokenPolicy/ade78af13b94a57b2d2844f34685fd1630fc1dfd8a771e091fc96a80) |
| Policy Settings | policy ID [`7b8ae354ca277520af458e3ae43f2cd4a7ee4d1d3c1744e41773a3e4`](https://preprod.cardanoscan.io/tokenPolicy/7b8ae354ca277520af458e3ae43f2cd4a7ee4d1d3c1744e41773a3e4) |
| Hot key | key hash `bdd9ed7181ad0a8e8c36c2ba1df5737f30f7a14460b61da09125a5d7` |
| Budgets per day | 500 ADA and 2,000 TestUSD; a day is a fixed period counted from POSIX time 0, so it ends at 00:00 UTC |
| Payees | `addr_test1qryem3e0dqm98yn0macgt084mypdkdvuk7j46pm8xupzhdntcahqva96t6rlwvhy0k5nu34n9lusw7l2gaafau4x7x0s2rhlz7` and `addr_test1qqcusul9cpa85jaylr2wphan4zk4k6s8xxqtpajyrqnhjl7v7fay35clh2794q7dgcu3jmfd8edslst5cy59uzr2zrkqyed3pz` |
| Payroll | employee key hash `04ab9c3c3a5800466cbcd71ba55a5022551ec48848c837ad0771cbb8`; a vesting lasts from 10 minutes to 31 days, starts within 10 minutes of the transaction's validity range, and has its recovery time at most 31 days after it ends |
| Network fee cap | 2 ADA per `Pay` |
| Funder | key hash `31ad8aac013f6ce72461759a9f5f18e4058b64e7f770779f9984d278` |
| Funds | 1,500 ADA when created, and a deposit of 10,000 TestUSD |
| Account file | [`deployments/preprod/demo.json`](deployments/preprod/demo.json) |

Created by six transactions, the last of which minted the wallet NFT:
[`c166a75b…07cc`](https://preprod.cardanoscan.io/transaction/c166a75b6c9463c69c721d1308e9a1ab6abe9467d62d36fd0d666063a06b07cc).
Used since: a deposit of TestUSD
([`f8cc3542…a939`](https://preprod.cardanoscan.io/transaction/f8cc35427b0f32fa47c3d09cae22f6a9aac4b16e9caebd8677002ada931aa939)),
a `Pay` of 5 ADA and 10 TestUSD to the first payee
([`00cf91f4…b36b`](https://preprod.cardanoscan.io/transaction/00cf91f483dab7f68ab3ac63823593bd32ceccd8c9637f6d38cb39319fb4b36b)),
a payroll of 10 ADA over 10 minutes to the employee
([`bef0f12f…2cce`](https://preprod.cardanoscan.io/transaction/bef0f12fd57a408a2ca2e3bf4d2c0c496c0d36719d76f0fa6c6ceeecd5572cce))
and the employee's claim of it
([`b9be7cc0…1f9f`](https://preprod.cardanoscan.io/transaction/b9be7cc047cf5892114dcfa5829a859f5948a26e366db3f7f61c22a599dc1f9f)).

### `open`

An account with small budgets, so that its hot key can be made public: with
it, anyone can spend at most the budget of each day until the quorum freezes
the key, and only to the payee and the employee the policy lists, and to the
fee address for the protocol fee, all of them the team's own wallets. The key
is public, in
[`deployments/preprod/open-hot-key.json`](deployments/preprod/open-hot-key.json).
[Break it](#break-it) lists what anyone holding it can try, and which
validator refuses each attempt.

| | |
|---|---|
| Wallet address | [`addr_test1xrk6cz0c3p0p3qdrwpzyc0sefvec4mcwdxnx375e4jh94fnf384uw6tmwzw9k2k9649kjd5e5rxe6qp7jks3astwu5jsygfyx3`](https://preprod.cardanoscan.io/address/addr_test1xrk6cz0c3p0p3qdrwpzyc0sefvec4mcwdxnx375e4jh94fnf384uw6tmwzw9k2k9649kjd5e5rxe6qp7jks3astwu5jsygfyx3) |
| Wallet NFT | policy ID [`edac09f8885e1881a370444c3e194b338aef0e69a668fa99acae5aa6`](https://preprod.cardanoscan.io/tokenPolicy/edac09f8885e1881a370444c3e194b338aef0e69a668fa99acae5aa6), which is the hash of the wallet script; asset name `wallet` (`77616c6c6574`) |
| `budget_policy` | hash `7deffcb73a0aec0733cd5bdb59929b8245376a1ad72fc288bb9a0d49`, reward address `stake_test17p77ll9h8g9wcpene4dakkvjnwpy2dm2rttjls5ghwdq6jgwux09v` |
| `funded_deposit` | hash `58210a25beb8fdfd8a055881776d8253866eb12ee040240e927b48e7`, reward address `stake_test17pvzzz39h6u0mlv2q4vgzamdsffcvm439msyqfqwjfa53ecjdrwzn` |
| Account Settings | policy ID [`da7514d5ffc9ff8f0c0ccdb9cb7a3023cf5a3d648866be6f89040523`](https://preprod.cardanoscan.io/tokenPolicy/da7514d5ffc9ff8f0c0ccdb9cb7a3023cf5a3d648866be6f89040523) |
| Policy Settings | policy ID [`657dfbce4c5356552e57c85064c1731f5bb38569fbbc6a2eb7cefefb`](https://preprod.cardanoscan.io/tokenPolicy/657dfbce4c5356552e57c85064c1731f5bb38569fbbc6a2eb7cefefb) |
| Hot key | key hash `50a91f48d4fe225dda4d938a3fc78d1f766b47a89ee8140d45aeb24a`, address [`addr_test1vpg2j86g6nlzyhw6fkfc5078350hv6684z0ws9qdgkhtyjs3ynxjc`](https://preprod.cardanoscan.io/address/addr_test1vpg2j86g6nlzyhw6fkfc5078350hv6684z0ws9qdgkhtyjs3ynxjc), which holds no funds |
| Budgets per day | 50 ADA and 100 TestUSD |
| Payees | `addr_test1qryem3e0dqm98yn0macgt084mypdkdvuk7j46pm8xupzhdntcahqva96t6rlwvhy0k5nu34n9lusw7l2gaafau4x7x0s2rhlz7` |
| Payroll | employee key hash `04ab9c3c3a5800466cbcd71ba55a5022551ec48848c837ad0771cbb8`; a vesting lasts from 10 minutes to 1 day, starts within 10 minutes of the transaction's validity range, and has its recovery time at most 1 hour after it ends |
| Network fee cap | 2 ADA per `Pay` |
| Funder | key hash `31ad8aac013f6ce72461759a9f5f18e4058b64e7f770779f9984d278` |
| Funds | 300 ADA when created, and a deposit of 500 TestUSD |
| Account file | [`deployments/preprod/open.json`](deployments/preprod/open.json) |

Created by four transactions, the last of which minted the wallet NFT:
[`3b26b68f…59b0`](https://preprod.cardanoscan.io/transaction/3b26b68f654f3d3951bbb6f2a7624873d87bb855436564c4aa201161ff9959b0).
Its first uses, before the key was published: a deposit of TestUSD
([`08f2d661…c6e5`](https://preprod.cardanoscan.io/transaction/08f2d661a5f678ed91771604d35cb696a6b1052f3541d12407629eca4ac7c6e5))
and two `Pay`s of 1 ADA to the payee, the second sent by the code behind Break
it's **Pay honestly**
([`89fe6600…926a`](https://preprod.cardanoscan.io/transaction/89fe6600154e8521ad1c26295a42f3af7ba357dfce519bb19c734e146f9f926a),
[`8cba38c7…cc34`](https://preprod.cardanoscan.io/transaction/8cba38c7d907622dafbceaddfbab2de3c8c1765035041b614fea00a5ae75cc34)).

To add funds to an account, use `deposit` (a funder's transaction that runs
`funded_deposit`); do not send to the wallet address with an ordinary transfer.
