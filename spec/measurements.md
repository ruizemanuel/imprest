# Imprest measurements

Size and execution units of the heaviest transactions Imprest builds, measured
on a local Yaci devnet by
[`off-chain/src/measure.integration.test.ts`](../off-chain/src/measure.integration.test.ts).
The test prints every figure below on a line that starts with `MEASURE`. The
`Pay` of every scenario was also built on preprod and evaluated by a preprod
node ("On preprod" below), at the pinned counts and, for W3, at the count the
devnet found for it.

The ledger limits per transaction are 16_384 bytes, 16_500_000 memory units and
10_000_000_000 CPU steps (`NETWORK_LIMITS` in
[`limits.ts`](../off-chain/src/limits.ts); the test checks them against the
devnet's protocol parameters). The builders keep a `Pay` within 80% of each
(`HEADROOM`). A `Pay` has one input, the wallet UTxO, so what moves its cost
from one `Pay` to the next is the account's state: its counters and the assets
it holds. The count found for each scenario is measured on an account whose
state is empty, or what the earlier measurements left, and it fits in 80%. A
state that costs more can take the same count past 80%: `buildPay` then refuses
the `Pay` and asks for it to be split, as it does for any `Pay` over the line.
The 20% above the line is the margin to the ledger's limits, not a reserve that
absorbs the state.

## What the pinned counts assume

The pinned counts `MAX_VENDOR_PAYMENTS` and `MAX_PAYROLL_VESTINGS` assume
payments that carry at most one token, on a policy that budgets ADA and one
token. Outside that, what decides is the check of the built transaction: after
it builds a `Pay`, `buildPay` compares the transaction's size, memory and steps
with 80% of the ledger's limits and throws a `PayLimitError` that names the
limit that binds and its share, and suggests splitting the payments. Scenario
W3 below is a payment of three tokens: it fits fewer payments than the pinned
count, and the check refuses it.

A `Pay` over the ledger's own limits does not reach the check: Mesh stops it with
its own error, and `buildPay` turns that into the same `PayLimitError`, with a
share above 100%. On the full policy, 35 payments of seven tokens each need about
132% of the memory (Mesh's `EXUNITS_EXCEEDED`), and 50 of them about 122% of the
size (`TX_TOO_LARGE`). The error carries what a caller needs to offer a split
without parsing the message: for the count of payments, what the `Pay` carries
and what one transaction fits (`carries` and `fits`); for size, memory and steps,
the `share` of the limit the `Pay` takes and the `allowed` one.

## How the numbers were taken

- Every figure is the heaviest case of its kind. A payment goes to the last
  payee, or the last employee, in the list, which makes the membership check
  scan the whole list. Payees are base addresses (payment and stake keys).
  The Settings output carries the whole policy, so each `Pay` reads all of it.
- The number of payments is found by search: the largest N whose transaction
  has a size, memory and CPU steps all within 80% of the limits. The figures are
  Mesh's own evaluation, from the builder. The test then submits the transaction
  at the largest N of every scenario to the node, and asks the node to evaluate
  it through Ogmios. The node accepted all eight, and its memory and steps were
  equal to Mesh's, to the unit.
- N and N+1 are shown for each scenario; N+1 is the first count over 80%
  of a limit. No transaction at N+1 was submitted.
- Each fixture is a fresh account. The same account takes several `Pay`
  transactions in a run (the confirmations), so a `Pay` built later sees a state
  that earlier ones changed. That cost up to 0.9 points of the memory limit more
  than the search found (M4: 80.0% at N, 80.9% at the confirmation).
- The result varies between runs, which use new wallets. In three runs N moved
  by one for M1 (72, 72, 73), M2 (58, 58, 59), M4 (72, 72, 73) and M5 (40, 39,
  40), and stayed the same for M3, W1, W2 and W3. The memory at the same N moved
  by up to 1.0 point of the limit (W1 at 36: 13_011_929 to 13_175_819, 78.9% to
  79.9%), and in one run the confirmations of W1 at 36 and of W2 at 27 came to
  80.2% and 80.0% of the memory limit.
- The tables of the search and of the node are from one run, the one with
  `MEASURE_SCALING=1`; the table of the pinned counts is from the run after
  they were set.
- The test also builds a `Pay` of the pinned count of every scenario, with the
  state the account has by then, and requires that it fits in 80%.
- A `Pay` that takes a settlement pays 600 ADA first, which crosses the ADA
  threshold; tokens accrue and join the settlement output.
- Percentages are of the ledger limit, not of the 80% headroom.

## Pay: payments in one transaction

In every table the last column names the limit that binds.

### M1: ADA payments, 20 payees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 72 (N) | 5_520 (33.7%) | 13_078_081 (79.3%) | 7_536_963_030 (75.4%) | memory |
| 73 | 5_585 (34.1%) | 13_233_867 (80.2%) | 7_632_933_455 (76.3%) | memory |

Another run found N = 73 (13_069_977 memory, 79.2%): the 73rd payment sits at
the line, so N can vary by one.

### M2: token payments with their minimum ADA, 20 payees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 58 (N) | 7_074 (43.2%) | 13_152_565 (79.7%) | 6_887_765_549 (68.9%) | memory |
| 59 | 7_180 (43.8%) | 13_345_077 (80.9%) | 6_994_828_907 (69.9%) | memory |

### M3: payroll vestings of ADA and a token, 20 payees and 20 employees

| Vestings | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 32 (N) | 8_638 (52.7%) | 12_898_571 (78.2%) | 5_391_635_113 (53.9%) | memory |
| 33 | 8_879 (54.2%) | 13_240_212 (80.2%) | 5_539_499_424 (55.4%) | memory |

### M4: ADA payments with a settlement, 20 payees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 72 (N) | 5_574 (34.0%) | 13_199_359 (80.0%) | 7_584_746_080 (75.8%) | memory |
| 73 | 5_639 (34.4%) | 13_355_145 (80.9%) | 7_680_716_505 (76.8%) | memory |

### M5: ADA payments, 50 payees and 30 employees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 40 (N) | 3_440 (21.0%) | 12_384_159 (75.1%) | 7_959_419_826 (79.6%) | steps |
| 41 | 3_505 (21.4%) | 12_626_885 (76.5%) | 8_136_451_691 (81.4%) | steps |

A policy with 100 payees and 50 employees cannot be created: its launch needs
32_225_627 memory units and 19_847_864_986 steps, almost twice the limits, and
the builder stops with `EXUNITS_EXCEEDED`. M5 uses the largest policy the
builders accept instead (the bounds are explained under "Policy size").

### W1: token payments with a settlement, 50 payees and 30 employees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 36 (N) | 4_801 (29.3%) | 13_011_929 (78.9%) | 7_759_901_671 (77.6%) | memory |
| 37 | 4_907 (30.0%) | 13_291_381 (80.6%) | 7_948_026_469 (79.5%) | memory |

### W2: payroll vestings with a settlement, 50 payees and 30 employees

| Vestings | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 27 (N) | 7_483 (45.7%) | 12_932_303 (78.4%) | 5_522_534_942 (55.2%) | memory |
| 28 | 7_724 (47.1%) | 13_302_924 (80.6%) | 5_690_872_773 (56.9%) | memory |

### W3: three tokens in every payment, on the full policy

The policy lists 50 payees, 30 employees, 10 funders, 8 budgets (ADA and seven
tokens with 32-byte names) and 8 settle thresholds. Every token was paid once
before, so the wallet's state holds an entry for each asset in `spent` and in
`owed`. Each payment carries ADA at its min-UTxO and three tokens, and the first
payment, of 600 ADA, takes a settlement.

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 26 (N) | 7_403 (45.2%) | 12_971_839 (78.6%) | 6_791_314_309 (67.9%) | memory |
| 27 | 7_612 (46.5%) | 13_295_545 (80.6%) | 6_991_945_796 (69.9%) | memory |

Ten fewer payments than in W1 fit, with two more tokens each. A `Pay` of 35
payments like these, the pinned count, takes 93.3% of the memory limit, and the
check of the built transaction refuses it with a `PayLimitError` that names
memory.

### The pinned counts

| Constant | Value | From |
|---|---|---|
| `MAX_VENDOR_PAYMENTS` | 35 | W1, 36, lowered by one: see below |
| `MAX_PAYROLL_VESTINGS` | 26 | W2, 27, lowered by one: see below |
| `MAX_PAYEES` | 50 | "Policy size" below |
| `MAX_EMPLOYEES` | 30 | "Policy size" below |
| `MAX_FUNDERS` | 10 | "Policy size" below |
| `MAX_BUDGETS` | 8 | "Policy size" below |
| `MAX_SETTLE_THRESHOLDS` | 8 | "Policy size" below |

`MAX_VENDOR_PAYMENTS` is the smallest N of the scenarios of one token or less
(M1, M2, M4, M5 and W1), and `MAX_PAYROLL_VESTINGS` is the smaller N of M3 and
W2. At 36 and 27 a `Pay` built with the state the account had after the earlier
confirmations came to 79.4% and 79.0% of the memory limit, less than a point
from the 80% line, so each value was lowered by one. A `Pay` of the pinned count
built the same way:

| Scenario | Payments | Bytes | Memory | Steps |
|---|---|---|---|---|
| M1 | 35 | 3_112 (19.0%) | 7_344_739 (44.5%) | 3_996_650_927 (40.0%) |
| M2 | 35 | 4_639 (28.3%) | 8_812_543 (53.4%) | 4_454_144_753 (44.5%) |
| M3 | 26 | 7_193 (43.9%) | 11_100_369 (67.3%) | 4_594_703_329 (45.9%) |
| M4 | 35 | 3_217 (19.6%) | 7_501_584 (45.5%) | 4_058_020_340 (40.6%) |
| M5 | 35 | 3_116 (19.0%) | 11_388_931 (69.0%) | 7_153_310_895 (71.5%) |
| W1 | 35 | 4_698 (28.7%) | 12_977_405 (78.7%) | 7_659_362_081 (76.6%) |
| W2 | 26 | 7_254 (44.3%) | 12_832_731 (77.8%) | 5_451_777_757 (54.5%) |

`buildPay` refuses a `Pay` that carries more vendor payments than
`MAX_VENDOR_PAYMENTS`, or more payroll vestings than `MAX_PAYROLL_VESTINGS`,
with a `PayLimitError`, before it reads the chain. A `Pay` that mixes the two
kinds must satisfy
`vendors / MAX_VENDOR_PAYMENTS + vestings / MAX_PAYROLL_VESTINGS <= 1`. A mix
near the line, 23 vendor payments with a token and a settlement plus 8 vestings
(23/35 + 8/26 = 0.97), measures 5_354 bytes, 12_588_949 memory (76.3%) and
6_748_567_153 steps (67.5%).

### The node's evaluation of the largest `Pay` of each scenario

All eight were submitted and confirmed. Bytes are those of the signed
transaction.

| Scenario | Payments | Bytes | Memory (node = Mesh) | Steps (node = Mesh) | Fee (lovelace) |
|---|---|---|---|---|---|
| M1 | 72 | 5_521 | 13_078_081 (79.3%) | 7_536_963_030 (75.4%) | 1_911_552 |
| M2 | 58 | 7_076 | 13_207_077 (80.0%) | 6_905_398_299 (69.1%) | 1_941_879 |
| M3 | 32 | 8_639 | 12_898_571 (78.2%) | 5_391_635_113 (53.9%) | 1_883_708 |
| M4 | 72 | 5_667 | 13_343_453 (80.9%) | 7_635_418_501 (76.4%) | 1_940_386 |
| M5 | 40 | 3_441 | 12_384_159 (75.1%) | 7_959_419_826 (79.6%) | 1_810_452 |
| W1 | 36 | 4_803 | 13_066_441 (79.2%) | 7_777_534_421 (77.8%) | 1_896_633 |
| W2 | 27 | 7_494 | 13_039_462 (79.0%) | 5_558_697_944 (55.6%) | 1_853_503 |
| W3 | 26 | 7_404 | 12_971_839 (78.6%) | 6_791_314_309 (67.9%) | 1_941_547 |

### The network fee of a large `Pay`

A `Pay` at the headroom pays about 1.9 ADA of network fee: 1_896_633 lovelace
for 36 token payments with a settlement (W1), 1_941_547 for W3. The builders
refuse a `Pay` whose fee is over the policy's `max_tx_fee`, so a policy that
expects `Pay` transactions near the pinned counts needs a `max_tx_fee` of at
least 2 ADA (the measurements use 5 ADA). The refusal is a `MaxTxFeeError` that
holds the fee the `Pay` needs, with the 2_000 lovelace margin that `buildPay` adds,
and the `max_tx_fee`. 35 vendor payments with a token and a settlement, on a
policy of 20 payees whose `max_tx_fee` is 1 ADA, have a minimum fee of
1_394_893 lovelace, and the error asks for that plus the margin.

## Account creation

Five transactions create an account: two that publish the reference scripts,
one that registers the quorum's stake credentials (only when they are not
registered yet), the launch of the two Settings, and the mint of the wallet.
The first account on a network also publishes `linear_vesting` at
`script_store`, in one more transaction that is not measured here.
Bytes are those of the signed transactions; memory and steps are the node's
evaluation. A dash is a transaction without scripts to run. "Full" is the
policy of 50 payees, 30 employees, 10 funders and 8 budgeted assets, with 8
settle thresholds and settlement tokens of 32-byte names.

| Policy | Transaction | Bytes | Memory | Steps | Fee (lovelace) |
|---|---|---|---|---|---|
| 20 payees | publication A: `budget_policy` and the wallet | 14_662 (89.5%) | - | - | 800_509 |
| 20 payees | publication B: `funded_deposit` and the two Settings | 11_270 (68.8%) | - | - | 651_261 |
| full | publication A | 13_693 (83.6%) | - | - | 757_873 |
| full | publication B | 13_282 (81.1%) | - | - | 739_789 |
| any | registration of the quorum | 765 (4.7%) | - | - | 193_485 |
| 20 payees, 0 employees | launch | 2_890 (17.6%) | 1_975_392 (12.0%) | 967_305_131 (9.7%) | 570_608 |
| 20 payees, 20 employees | launch | 3_654 (22.3%) | 3_126_096 (18.9%) | 1_523_639_458 (15.2%) | 710_732 |
| 50 payees, 30 employees, 10 funders | launch | 6_699 (40.9%) | 10_398_501 (63.0%) | 5_816_543_423 (58.2%) | 1_573_848 |
| full | launch | 7_477 (45.6%) | 10_665_972 (64.6%) | 5_932_667_819 (59.3%) | 1_631_885 |
| one token | mint of the wallet | 1_279 (7.8%) | 579_435 (3.5%) | 192_151_029 (1.9%) | 539_854 |
| full | mint of the wallet | 1_566 (9.6%) | 794_724 (4.8%) | 293_012_898 (2.9%) | 579_211 |

The smallest account, one payee and no employees, measured in the account's
end-to-end test: publication A 14_503 bytes (88.5%), publication B 11_227,
registration 722, launch 1_397, mint 1_238, and a `Pay` of two vendor payments
921 bytes, 1_555_135 memory (9.4%) and 554_189_261 steps (5.5%).

The two publications are the transactions over 80% of a limit, up to 89.5% of
the size limit. Their size is their scripts' (each settle threshold adds about
73 bytes to `budget_policy`, and the packing of the scripts into the two
transactions changes with it); it does not depend on the payees, so it has room
below the limit.

## Policy size

A policy's payees and employees are checked against each other (no repeats)
whenever the policy is created or changed, so the cost of the launch, of
`Propose` and of `Apply` grows with the square of their number, and every `Pay`
reads the whole policy. The funders and the budgeted assets are checked the same
way, and each of them adds to the datum. The bounds keep the launch, `Propose`
and `Apply` of the policy with every list full within 80% of the limits.

The launch, measured by the execution units its redeemers declare, with ADA and
one extra asset budgeted (budgets and thresholds as in the columns). The last
column is the size of the `Propose` that would follow, estimated as twice the
launch size less 1_616 bytes. The constant comes from one measured pair, a
launch of 6_398 bytes followed by a `Propose` of 11_180; for the full policy the
estimate is 12_678 and the `Propose` measured 12_764, so it is 86 bytes short.
The sizes of the launch below are signed with the payer and two quorum members.
For the last row the creation table further down shows 7_477 bytes for the same
policy, 330 more. The gap is within 4 bytes of the 334 that a launch built offline
for this policy gains when the payer's UTxO holds the seven tokens and the change
carries them; the payer of that account holds them, and the payer of the grid
does not.

| Payees | Employees | Funders | Budgets | Thresholds | Launch bytes | Launch memory | Launch steps | `Propose` bytes |
|---|---|---|---|---|---|---|---|---|
| 40 | 30 | 0 | 2 | 1 | 5_580 (34.1%) | 7_720_541 (46.8%) | 4_228_943_303 (42.3%) | 9_544 (58.3%) |
| 50 | 30 | 0 | 2 | 1 | 6_384 (39.0%) | 10_063_386 (61.0%) | 5_724_042_638 (57.2%) | 11_152 (68.1%) |
| 60 | 30 | 0 | 2 | 1 | 7_184 (43.8%) | 12_849_331 (77.9%) | 7_528_187_873 (75.3%) | 12_752 (77.8%) |
| 70 | 30 | 0 | 2 | 1 | 7_984 (48.7%) | 16_078_376 (97.4%) | 9_641_379_008 (96.4%) | 14_352 (87.6%) |
| 50 | 40 | 0 | 2 | 1 | 6_724 (41.0%) | 11_744_541 (71.2%) | 6_609_861_813 (66.1%) | 11_832 (72.2%) |
| 50 | 50 | 0 | 2 | 1 | 7_064 (43.1%) | 13_868_796 (84.1%) | 7_739_257_288 (77.4%) | 12_512 (76.4%) |
| 50 | 30 | 20 | 2 | 1 | 6_985 (42.6%) | 11_223_116 (68.0%) | 6_042_508_908 (60.4%) | 12_354 (75.4%) |
| 50 | 30 | 40 | 2 | 1 | 7_585 (46.3%) | 14_340_846 (86.9%) | 6_894_833_978 (68.9%) | 13_554 (82.7%) |
| 50 | 30 | 0 | 20 | 1 | 7_770 (47.4%) | 11_356_029 (68.8%) | 6_366_779_717 (63.7%) | 13_924 (85.0%) |
| 50 | 30 | 10 | 8 | 8 | 7_147 (43.6%) | 10_665_972 (64.6%) | 5_932_667_819 (59.3%) | 12_678 (77.4%) |

The table is the output of the test with `MEASURE_SCALING=1`; it takes about a
minute, so the default run leaves it out. Outside the grid, 80 payees alone
(17.3 million memory units), 100 employees alone (23.9 million) and 100 payees
with 50 employees (32.2 million) do not fit in a transaction, from exploratory
runs that the test does not repeat. A policy of 20 funders, 20 budgeted assets
and 12 thresholds cannot be created for another reason: `params_valid` caps
`settle_min_lovelace` at 3 ADA, and the builder refuses the instance because
the min-UTxO of a settlement that carries every token with a threshold is
3_150_610 lovelace.

The bound that binds first is the size of `Propose`, which writes the current
and the proposed policy into the Settings datum: each payee adds about 160 bytes
to it, each funder 60 and each budgeted asset 154 at worst. With 50 payees and
30 employees, 10 funders, 8 budgeted assets and 8 thresholds (an asset that can
be paid needs a budget and a threshold), the corner, every list full at once,
takes 77.9% of the size limit in `Propose`. By the per-entry costs above, 10
budgeted assets would leave 0.2 points below 80%, and 20 funders would pass it.

With every list full, and the 8 assets paid once:

| Transaction | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| launch | 7_477 (45.6%) | 10_665_972 (64.6%) | 5_932_667_819 (59.3%) | memory |
| `Propose` (a new `max_tx_fee`) | 12_764 (77.9%) | 10_557_051 (64.0%) | 6_028_791_282 (60.3%) | size |
| `Apply` | 6_835 (41.7%) | 10_535_926 (63.9%) | 5_952_102_451 (59.5%) | memory |

The node's evaluation of `Propose` and `Apply` equals Mesh's.

These figures are for a quorum of 2 of 3, whose two signers and the payer sign.
Each signer the threshold requires beyond two adds about 100 bytes to `Propose`
and to `Apply`: a verification key of 32 bytes and a signature of 64, with their
encoding (101 bytes). With three signers `Propose` is about 12_865 bytes
(78.5%), and each member the quorum lists adds a key hash to its script.

### Capital locked in the policy Settings

The Settings output is funded at launch with the min-UTxO of a datum that holds
the policy as both current and next, because `Propose` and `Apply` carry that
value forward and cannot lower it. For the full policy this is 52_146_690
lovelace (52.1 ADA); for 50 payees and 30 employees with no funders and two
budgeted assets, 45_319_650 (45.3 ADA). It is not spent: the quorum recovers it
when it closes the account.

### Growing a policy

A `Propose` whose new policy is larger than the current one needs more ADA in
that output than it has. `proposeParts` copies the value of the Settings input,
so with its output the build stops with `OUTPUT_BELOW_MIN_COIN` (45_319_650
held, 45_664_450 needed, for one payee more at 50 payees and 30 employees). The
Settings validator accepts an output that carries more than the input, so the
builder of a policy change adds the lovelace the new datum needs. That ADA
stays in the Settings output, since neither `Propose` nor `Apply` can lower its
value, until the quorum closes the account.

## On preprod

[`off-chain/scripts/measure-preprod.ts`](../off-chain/scripts/measure-preprod.ts)
builds the `Pay` of each scenario above on an account on preprod, without
sending it, and asks the provider's node to evaluate it: the scenarios of one
token or less and the payroll vestings at the pinned counts, and W3, which has
no count of its own, at the 26 payments the devnet found for it. Given the
genesis directory of a Yaci devnet, it also evaluates each `Pay` offline with
the devnet's cost models. It exits with an error when a `Pay` takes more than
80% of a limit, or when the check does not refuse 35 payments of three tokens.

```
cd off-chain
npx tsx scripts/measure-preprod.ts --account <account file> --collateral-from <address> \
  --devnet-genesis ~/.yaci-cli/local-clusters/default/node/genesis
```

The account was created for the measurement from
[`measure.input.json`](../deployments/preprod/measure.input.json) and closed
after it. Its policy is the full one: 50 payees, 30 employees, 10 funders, 8
budgeted assets (ADA and seven tokens with 32-byte names, minted under the
policy of TestUSD) and 8 settle thresholds. The payees and employees are
generated keys, as on the devnet; the quorum and the hot key are those of
`demo`. No `Pay` landed on it, so its state was empty when it was measured.

To measure again on an account of your own, mint seven tokens with 32-byte
names under a policy you hold, 10^12 of each, since the input file funds the
account with that much. This account's, `TestUSD0000000000000000000000001` to
`TestUSD0000000000000000000000007`, were minted in the first transaction of the
[table below](#the-accounts-creation-and-close), under TestUSD's policy, whose
key is the team's. Put your quorum, hot key and token units in a copy of
`measure.input.json`, create the account with the CLI, and run the script on
the account file it writes; `close` takes the account back afterwards.

```
cd off-chain
npm start -- create --input <copy of measure.input.json> --out <account file> \
  --payer <wallet> --sign <wallet> --sign <wallet>
```

Preprod's limits per transaction are 16_384 bytes, 17_500_000 memory units and
10_000_000_000 CPU steps, a million memory units more than the devnet. The
builders hold a `Pay` to 80% of the devnet's limits (`NETWORK_LIMITS`) on every
network, so on preprod it keeps a wider margin. The percentages below are of
`NETWORK_LIMITS`, as in the rest of this file; of preprod's own memory limit,
the heaviest `Pay`, W1, takes 74.5%. Bytes are the size of the signed
transaction, as the builder computes it.

| Scenario | Payments | Bytes | Memory | Steps | Fee (lovelace) | Binds |
|---|---|---|---|---|---|---|
| M1 and M5 | 35 | 3_406 (20.8%) | 11_477_159 (69.6%) | 7_165_713_710 (71.7%) | 1_706_431 | steps |
| M2 | 35 | 6_000 (36.6%) | 12_887_949 (78.1%) | 7_605_471_387 (76.1%) | 1_933_676 | memory |
| M3 | 26 | 9_049 (55.2%) | 12_743_275 (77.2%) | 5_400_010_802 (54.0%) | 1_900_470 | memory |
| M4 | 35 | 3_460 (21.1%) | 11_598_437 (70.3%) | 7_213_496_760 (72.1%) | 1_719_249 | steps |
| W1 | 35 | 6_059 (37.0%) | 13_039_107 (79.0%) | 7_663_736_302 (76.6%) | 1_949_194 | memory |
| W2 | 26 | 9_099 (55.5%) | 12_868_312 (78.0%) | 5_448_280_279 (54.5%) | 1_913_365 | memory |
| W3 | 26 | 6_983 (42.6%) | 12_147_845 (73.6%) | 6_484_428_819 (64.8%) | 1_853_396 | memory |

On this policy M1 and M5 are the same `Pay`: ADA payments to the last of 50
payees. On this empty state every scenario fits in 80% at the count in the
table, and the node's memory and steps equal Mesh's, to the unit, for all
seven. As on the devnet, the check refuses W3 at `MAX_VENDOR_PAYMENTS`: 35
payments of three tokens take 91.3% of the memory limit, 93.3% on the devnet's
fuller state.

Preprod's cost models are not the devnet's. PlutusV3 has 350 parameters on
preprod and 251 in the devnet's genesis, and 7 of the 251 they share differ;
PlutusV1 and PlutusV2 also have more on preprod, with 3 shared ones that differ.
Evaluated offline with the devnet's cost models, each of the seven transactions
takes the same memory and 95_751 to 126_748 more steps, under 0.002%. The gap
between this table and the devnet's table of the pinned counts comes from the
accounts instead. The devnet measured M1 to M4 on a policy of 20 payees, M5, W1
and W2 on one of 50 payees, 30 employees and 10 funders that budgets one token,
and W3 on a state that held every asset. Where the policies are closest,
preprod's W1 and W2 take 61_702 and 35_581 memory units more than the devnet's
(0.4 and 0.2 points): seven budgeted tokens with long names instead of one with
a short name, on an empty state where the devnet's held what its earlier
payments left. W3 takes 823_994 fewer (5.0 points), with the same policy: its
state had no entry in `spent` or `owed`.

### The account's creation and close

The quorum's stake credentials were already registered, so four transactions
created the account; two closed it, and sent its 922.21068 ADA and the seven
tokens to the quorum's address. Bytes are those of the signed transactions, and
memory and steps those their redeemers declare. The launch's memory and steps
equal the devnet's for the same policy, to the unit.

| Transaction | Hash | Bytes | Memory | Steps | Fee (lovelace) |
|---|---|---|---|---|---|
| mint of the seven tokens | `9dc43f981ef56c583b6a997865b84fc089e19272cd82a8aa20a23fbf2a883dd1` | 998 (6.1%) | - | - | 199_337 |
| publication A | `ff0eb15153aeb4e6bf310c7741e2477c1f212ffaab9353af1f0379e34ebba2f8` | 13_290 (81.1%) | - | - | 740_185 |
| publication B | `b2c0c5f38ee2695e1a65f2f4ff300bc789a7bf28cea6e1e0bc53ac921fce32a3` | 12_951 (79.0%) | - | - | 725_269 |
| launch | `2e0eb3a5a7e6e77f5853f9367bc2cb1aaf80ea83cd9f8664459c99f80466ccb3` | 7_440 (45.4%) | 10_665_972 (64.6%) | 5_932_667_819 (59.3%) | 1_630_301 |
| mint of the wallet | `878bc553b1c7aadcd0521ba6590bce9e1478aaaf2ce7f73881a8e15de30bcedd` | 1_605 (9.8%) | 802_512 (4.9%) | 298_167_852 (3.0%) | 581_792 |
| close of the wallet and the Settings | `f17bc6fa22a06582fc7e77640360a5016386552936969dd0d8867fff21ca80b5` | 1_731 (10.6%) | 780_031 (4.7%) | 260_100_927 (2.6%) | 683_195 |
| close of the reference scripts | `e96dcb2b71149a722f05a03a13c63faefca594075044239dcbcfdbd62a194f15` | 755 (4.6%) | - | - | 576_489 |

## Not measured

`Deposit`, the instance change, `Sweep`, the migration and the payroll `Claim`
and `Cancel` are not measured here, and `Close` only once, on preprod
([above](#the-accounts-creation-and-close)). None of them has a count to bound,
and `Deposit` reads the policy the same way a `Pay` does, with no payments to
scan.
