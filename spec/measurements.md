# Imprest measurements

Size and execution units of the heaviest transactions Imprest builds, measured
on a local Yaci devnet by
[`off-chain/src/measure.integration.test.ts`](../off-chain/src/measure.integration.test.ts).
The test prints every figure below on a line that starts with `MEASURE`.

The ledger limits per transaction are 16_384 bytes, 16_500_000 memory units and
10_000_000_000 CPU steps (`NETWORK_LIMITS` in
[`limits.ts`](../off-chain/src/limits.ts)). The builders keep a `Pay` within
80% of each (`HEADROOM`), so that growing counters, a different fee or another
set of inputs does not push a transaction that was measured to fit over a limit.

## How the numbers were taken

- Every figure is the heaviest case of its kind. A payment goes to the last
  payee, or the last employee, in the list, which makes the membership check
  scan the whole list. Payees are base addresses (payment and stake keys).
  The Settings output carries the whole policy, so each `Pay` reads all of it.
- The number of payments is found by search: the largest N whose transaction
  has a size, memory and CPU steps all within 80% of the limits. The figures are
  Mesh's own evaluation, from the builder. The test then submits the transaction
  at the largest N of every scenario to the node, and asks the node to evaluate
  it through Ogmios. The node accepted all seven, and its memory and steps were
  equal to Mesh's, to the unit.
- N and N+1 are shown for each scenario; N+1 is the first count over 80%
  of a limit. No transaction at N+1 was submitted. The figures below are from
  one run. Over three runs N did not change, except for M1 once, and the
  memory at N moved by up to 1.1 points of the limit (M3, from 78.1% to 79.2%).
- The same account takes several payments in a run, so its counters and accrued
  fee grow between the search and the confirmation: the confirmation of the
  scenarios with a settlement or a token cost up to 0.9 points of the memory
  limit more than the search found. This is what the headroom is for, and all
  seven stayed under 81% of memory.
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

An earlier run found N = 73 (13_046_205 memory, 79.1%): the 73rd payment sits at
the line, so N can vary by one.

### M2: token payments with their minimum ADA, 20 payees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 58 (N) | 7_074 (43.2%) | 13_152_565 (79.7%) | 6_887_765_549 (68.9%) | memory |
| 59 | 7_180 (43.8%) | 13_345_077 (80.9%) | 6_994_828_907 (69.9%) | memory |

### M3: payroll vestings of ADA and a token, 20 payees and 20 employees

| Vestings | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 32 (N) | 8_638 (52.7%) | 12_878_761 (78.1%) | 5_385_769_173 (53.9%) | memory |
| 33 | 8_879 (54.2%) | 13_220_402 (80.1%) | 5_533_633_484 (55.3%) | memory |

### M4: ADA payments with a settlement, 20 payees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 72 (N) | 5_574 (34.0%) | 13_199_359 (80.0%) | 7_584_746_080 (75.8%) | memory |
| 73 | 5_639 (34.4%) | 13_355_145 (80.9%) | 7_680_716_505 (76.8%) | memory |

### M5: ADA payments, 50 payees and 30 employees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 40 (N) | 3_440 (21.0%) | 12_331_107 (74.7%) | 7_944_721_208 (79.4%) | steps |
| 41 | 3_505 (21.4%) | 12_573_833 (76.2%) | 8_121_753_073 (81.2%) | steps |

A policy with 100 payees and 50 employees cannot be created: its launch needs
32_225_627 memory units and 19_847_864_986 steps, almost twice the limits, and
the builder stops with `EXUNITS_EXCEEDED`. M5 uses the largest policy the
builders accept instead.

### W1: token payments with a settlement, 50 payees and 30 employees

| Payments | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 36 (N) | 4_801 (29.3%) | 12_958_877 (78.5%) | 7_745_203_053 (77.5%) | memory |
| 37 | 4_907 (30.0%) | 13_238_329 (80.2%) | 7_933_327_851 (79.3%) | memory |

### W2: payroll vestings with a settlement, 50 payees and 30 employees

| Vestings | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| 27 (N) | 7_483 (45.7%) | 12_879_251 (78.1%) | 5_507_836_324 (55.1%) | memory |
| 28 | 7_724 (47.1%) | 13_249_872 (80.3%) | 5_676_174_155 (56.8%) | memory |

### The pinned counts

| Constant | Value | From |
|---|---|---|
| `MAX_VENDOR_PAYMENTS` | 36 | the smallest N of M1, M2, M4, M5 and W1: W1 |
| `MAX_PAYROLL_VESTINGS` | 27 | the smaller N of M3 and W2: W2 |
| `MAX_PAYEES` | 50 | the creation and policy-change tables below |
| `MAX_EMPLOYEES` | 30 | the creation and policy-change tables below |

`buildPay` refuses a `Pay` that carries more vendor payments than
`MAX_VENDOR_PAYMENTS`, or more payroll vestings than `MAX_PAYROLL_VESTINGS`,
before it reads the chain. A `Pay` that mixes the two kinds must satisfy
`vendors / MAX_VENDOR_PAYMENTS + vestings / MAX_PAYROLL_VESTINGS <= 1`. A mix at
the line, 24 vendor payments with a token and a settlement plus 9 vestings
(24/36 + 9/27 = 1), measures 5_701 bytes, 13_022_080 memory (78.9%) and
7_028_913_520 steps (70.3%).

The count does not look at what a payment carries. The pinned values come from
payments of one token plus ADA; a payment with several tokens costs more
memory.

### The node's evaluation of the largest `Pay` of each scenario

All seven were submitted and confirmed. Bytes are those of the signed
transaction.

| Scenario | Payments | Bytes | Memory (node = Mesh) | Steps (node = Mesh) | Fee (lovelace) |
|---|---|---|---|---|---|
| M1 | 72 | 5_521 | 13_078_081 (79.3%) | 7_536_963_030 (75.4%) | 1_911_552 |
| M2 | 58 | 7_076 | 13_207_077 (80.0%) | 6_905_398_299 (69.1%) | 1_941_879 |
| M3 | 32 | 8_639 | 12_878_761 (78.1%) | 5_385_769_173 (53.9%) | 1_882_142 |
| M4 | 72 | 5_667 | 13_343_453 (80.9%) | 7_635_418_501 (76.4%) | 1_940_386 |
| M5 | 40 | 3_441 | 12_331_107 (74.7%) | 7_944_721_208 (79.4%) | 1_806_331 |
| W1 | 36 | 4_803 | 13_013_389 (78.9%) | 7_762_835_803 (77.6%) | 1_892_513 |
| W2 | 27 | 7_494 | 12_986_410 (78.7%) | 5_543_999_326 (55.4%) | 1_849_382 |

## Account creation

Five transactions create an account: two that publish the reference scripts,
one that registers the quorum's stake credentials (only when they are not
registered yet), the launch of the two Settings, and the mint of the wallet.
Bytes are those of the signed transactions; memory and steps are the node's
evaluation. A dash is a transaction without scripts to run.

| Policy | Transaction | Bytes | Memory | Steps | Fee (lovelace) |
|---|---|---|---|---|---|
| any | publication A: `budget_policy` and the wallet | 14_662 (89.5%) | - | - | 800_509 |
| any | publication B: `funded_deposit` and the two Settings | 11_270 (68.8%) | - | - | 651_261 |
| any | registration of the quorum | 765 (4.7%) | - | - | 193_485 |
| 20 payees, 0 employees | launch | 2_890 (17.6%) | 1_975_392 (12.0%) | 967_305_131 (9.7%) | 571_429 |
| 20 payees, 20 employees | launch | 3_654 (22.3%) | 3_126_096 (18.9%) | 1_523_639_458 (15.2%) | 710_732 |
| 50 payees, 30 employees | launch | 6_398 (39.1%) | 10_059_492 (61.0%) | 5_721_465_161 (57.2%) | 1_534_188 |
| any | mint of the wallet | 1_279 (7.8%) | 567_549 to 579_435 (3.4% to 3.5%) | 188_631_465 to 192_151_029 (1.9%) | 538_914 to 539_854 |

The smallest account, one payee and no employees, measured in the account's
end-to-end test: publication A 14_503 bytes (88.5%), publication B 11_227,
registration 722, launch 1_397, mint 1_238, and a `Pay` of two vendor payments
921 bytes, 1_555_135 memory (9.4%) and 554_189_261 steps (5.5%).

Publication A is the one transaction over 80% of a limit, 89.5% of the size
limit. Its size is the two scripts' and does not depend on the policy; each
extra input of the payer adds about 40 bytes, so it has room for a few dozen.

## Policy size

A policy's payees and employees are checked against each other (no repeats)
whenever the policy is created or changed, so the cost of the launch, of
`Propose` and of `Apply` grows with the square of their number, and every `Pay`
reads the whole policy. `MAX_PAYEES` and `MAX_EMPLOYEES` keep all of them within
the headroom. The launch, measured by the execution units its redeemers declare
(an account with an ADA budget only):

| Payees | Employees | Bytes | Memory | Steps |
|---|---|---|---|---|
| 40 | 30 | 5_503 (33.6%) | 7_686_928 (46.6%) | 4_215_871_163 (42.2%) |
| 50 | 30 | 6_307 (38.5%) | 10_029_773 (60.8%) | 5_710_970_498 (57.1%) |
| 60 | 30 | 7_107 (43.4%) | 12_815_718 (77.7%) | 7_515_115_733 (75.2%) |
| 70 | 30 | 7_907 (48.3%) | 16_044_763 (97.2%) | 9_628_306_868 (96.3%) |
| 50 | 40 | 6_647 (40.6%) | 11_710_928 (71.0%) | 6_596_789_673 (66.0%) |
| 50 | 50 | 6_987 (42.6%) | 13_835_183 (83.8%) | 7_726_185_148 (77.3%) |

The 50 and 30 launch of the creation table also has a token in the budget, which
is why it takes 10_059_492 memory here against 10_029_773. Outside the grid, 80
payees alone (17.3 million memory units), 100 employees alone (23.9 million)
and 100 payees with 50 employees (32.2 million) do not fit in a transaction,
from exploratory runs that the test does not repeat.

`Propose` writes the current and the proposed policy into the Settings datum, so
its size is about the overhead plus twice the policy. At 50 payees and 30
employees:

| Transaction | Bytes | Memory | Steps | Binds |
|---|---|---|---|---|
| `Propose` (a new `max_tx_fee`) | 11_180 (68.2%) | 9_950_571 (60.3%) | 5_804_876_610 (58.0%) | size |
| `Apply` | 6_043 (36.9%) | 9_929_446 (60.2%) | 5_734_543_786 (57.3%) | memory |

The node's evaluation of both equals Mesh's. Each payee adds about 160 bytes to
`Propose`, so it would reach 80% of the size limit at about 62 payees.

The pinned 50 and 30 leave the launch at 61% of memory, `Propose` at 68% of the
size limit, and a `Pay` of 36 payments or 27 vestings within the headroom, each
with room to spare. Round numbers inside the measured edge are used rather than
the edge itself (60 payees, 30 employees at the launch).

### Growing a policy

The Settings output is funded at launch with the minimum ADA of a datum that
holds the policy as both current and next. A `Propose` whose new policy is
larger than the current one needs more ADA in that output than it has:
`proposeParts` copies the value of the Settings input, and the build stops with
`OUTPUT_BELOW_MIN_COIN` (45_319_650 held, 45_664_450 needed, for one payee more
at 50 payees and 30 employees). The Settings validator accepts an output that
carries more than the input, so a builder for policy changes has to add the
lovelace itself.
