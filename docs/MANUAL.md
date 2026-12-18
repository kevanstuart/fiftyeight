# fiftyeight manual

1. [Concepts](#1-concepts)
2. [Setting up](#2-setting-up)
3. [The monthly routine](#3-the-monthly-routine)
4. [How the reconciliation works](#4-how-the-reconciliation-works)
5. [Savings, balances and trends](#5-savings-balances-and-trends)
6. [Command reference](#6-command-reference)
7. [Troubleshooting](#7-troubleshooting)

All names, amounts and account numbers in this manual are made up.

---

## 1. Concepts

### The ledger

Everything lives in one JSON file, `budget-ledger.json`. The CLI finds it in
this order:

1. `--ledger <path>`
2. the `FIFTYEIGHT_LEDGER` environment variable
3. `./budget-ledger.json` in the current directory

The file is checked against `schemas/budget-ledger.schema.json`, plus rules a
schema can't express (unique ids, valid references, balanced transfers), every
time it is loaded and before every save. An invalid ledger is never written.
Saves are atomic: the new file is written alongside and renamed over the old
one, so a crash can't leave half a file.

Every command that changes the ledger lists its changes and asks `Save? [y/N]`.
`--dry-run` shows the changes without saving, and `--yes` saves without asking.

### Amounts

Amounts are stored as whole cents and printed as `R1,234.56`. You can type
amounts as `1234.56`, `R1,234.56` or `R 1 234.56`. Amounts you type are always
positive; the kind of transaction (or `--refund`, `--outgoing`, `--direction`)
decides whether money goes in or out.

### Budget periods

A budget period is named `YYYY-MM` and runs from the payday that funds it to the
day before the next payday. Money that arrives on or after payday funds the
**next** month's period, so the salary paid on 23 October funds `2026-11`.

Paydays come from pay schedules:

- A schedule pays on a target day of the month (`31` means the last day).
- If that day is a weekend or a South African public holiday, payday moves back
  to the preceding business day.
- A month override pays on a different day in one month every year, for
  example an early December payroll (`12=18`).
- Pay structure changes are separate schedules with non-overlapping dates.

Public holidays are built in, including Good Friday, Family Day and Sunday
holidays observed on the Monday. One-off declared holidays can be added with
`config holiday add`.

Each transaction stores its `budget_period` when it is added. That stored value
is what every report uses. Changing a schedule later doesn't move old
transactions; the CLI lists the ones that would now fall in another period so
you can decide.

### Accounts

The six accounts are fixed:

| Id | Account | Counts toward savings |
|---|---|---|
| `cheque` | Main cheque account | no |
| `credit_card` | Credit card | no |
| `virtual_card` | Virtual card (dormant) | no |
| `notice_education` | Notice deposit (education fund) | yes |
| `mm_home` | Money market (home improvement) | yes |
| `mm_general` | Money market (general savings) | yes |

Each account has an opening balance and date, a status (`active`, `dormant` or
`closed`), and optionally the last four digits of its number, used to recognise
transfers between your accounts on statements.

### Categories and pillars

Every category belongs to a pillar, which decides where it appears in reports:

| Pillar | Meaning |
|---|---|
| `income` | Salary and other income |
| `fixed` | Fixed obligations: subscriptions, utilities, insurance |
| `variable` | Day-to-day spending: groceries, petrol, eating out |
| `savings` | Retirement contributions and sweeps into savings |
| `debt` | Home loan, vehicle finance, card debt |

`init` creates a starter set (`salary`, `solo_fixed`, `shared_fixed`,
`groceries`, `petrol`, `parking`, `bank_fees`, `retirement`, `savings_sweep`,
`credit_card_debt`). Add your own with `config category add`.

### Transaction kinds

| Kind | Use for | Needs |
|---|---|---|
| `income` | Salary, interest, other money earned | category |
| `expense` | Spending, and refunds (money back) | category and split |
| `savings` | Retirement contributions | category |
| `fee` | Bank fees | category |
| `transfer` | Moving money between your own accounts | the other account, if known |
| `settlement` | Money between you and your spouse to settle the reconciliation | — |

Bank fee rows (`##` on cheque statements, `#` card fees) are always `fee` /
`bank_fees`.

### Solo and shared

Every expense is either:

- **`solo`**: yours alone (fibre, streaming, petrol, parking). It counts 100%
  as your spending and stays out of the reconciliation.
- **`shared`**: a household cost you paid upfront. You carry 58% of it, and
  your spouse owes you the other 42%.

Shared costs your spouse paid upfront aren't in your statements. You enter them
by hand as **spouse expenses**. They are split 50/50: half is your spending,
and you owe your spouse that half.

In budgets and trends, **your share** is what counts as spending: solo at 100%,
shared costs you paid at 58%, shared costs your spouse paid at 50%. Cash out of
your accounts is shown alongside.

---

## 2. Setting up

### Create the ledger

```sh
fiftyeight init --opening-date 2026-10-01
```

This creates the six accounts with R0.00 opening balances on that date, the
starter categories and the 58/50 shares. It refuses to overwrite an existing
file.

### Pay schedules

```sh
fiftyeight config schedule add --source "Acme Ltd salary" --payday-day 25 --from 2026-10-01 --month-override 12=18
```

```
Changes:
  - Add pay schedule "Acme Ltd salary" on day 25 (Dec: 18) from 2026-10-01
```

When your pay changes, end the old schedule and add a new one:

```sh
fiftyeight config schedule end 1 --until 2026-11-30
fiftyeight config schedule add --source "New salary" --payday-day 25 --from 2026-12-01
```

Add or remove a month override on an existing schedule:

```sh
fiftyeight config schedule override 2 12=18      # pay on the 18th every December
fiftyeight config schedule override 2 12=none    # remove it
```

### Accounts

You don't usually need to set opening balances: the first import into an
account offers the statement's opening balance. To set one by hand:

```sh
fiftyeight config account cheque --opening-balance 10000 --opening-date 2026-10-01
fiftyeight config account credit_card --opening-balance=-2500 --opening-date 2026-10-01
```

A card that is owed money has a negative balance, as the bank shows it. Write
negative amounts with `=`, because `--opening-balance -2500` is read as an
option.

Other account settings:

```sh
fiftyeight config account cheque --suffix 1234          # last 4 digits, for recognising transfers
fiftyeight config account virtual_card --status closed
fiftyeight config account mm_home --name "Money market (renovations)"
fiftyeight config account mm_home --savings no          # stop counting inflows as savings
```

### Categories

```sh
fiftyeight config category add home_loan --name "Home loan" --pillar debt
fiftyeight config category add eating_out --name "Eating out" --pillar variable
```

Category names show up in reports and in the WhatsApp summary, so pick names
you'd be happy to send.

### Budgets

A budget is set per period: expected income, a savings target and a limit per
category. Limits compare against your share.

```sh
fiftyeight config budget 2026-11 --income 30000 --target 3000 --limit groceries=4000 --limit home_loan=8000
fiftyeight config budget 2026-12 --copy-from 2026-11               # start from last month's budget
fiftyeight config budget 2026-12 --limit groceries=4500 --limit petrol=none
fiftyeight config budget 2027-02 --paydown 10000                   # reduce the card by R10,000
```

`--paydown` is optional: how much the period should reduce what your debts owe,
measured as paid in minus charged. `status` compares it with what happened. Use
`--paydown none` to remove it.

### Credit card terms

Give the card a debt record so `status` can show what it owes, how much of the
limit is used, and whether each statement was paid in full in time:

```sh
fiftyeight config debt add card --name "Credit card" --account credit_card --rate 17.16 \
  --credit-limit 75000 --min-percent 5 --statement-day 12 --due-day 31
fiftyeight config debt                    # list debts and their terms
fiftyeight config debt card --rate 18.5   # change a term; none clears an optional one
```

| Option | Meaning |
|---|---|
| `--rate` | Interest rate, e.g. `17.16` |
| `--credit-limit` | The card's limit |
| `--min-percent` | Minimum payment as a share of the statement balance |
| `--min-payment` | A fixed minimum payment; with `--min-percent`, the minimum is the larger of the two |
| `--statement-day` | Day of the month the statement is issued |
| `--due-day` | Day of the month payment is due (`31` means the last day). It's in the statement's month when it falls after the statement day, otherwise the next month |

The amount owed always comes from the linked account's balance, so there's
nothing to update by hand.

### Categorization rules

Rules classify imported rows automatically. Each rule matches text in the
row's **cleaned** description, ignoring case, and the first matching rule wins.

```sh
fiftyeight config rule add --match "HOME LOAN" --kind expense --category home_loan --split shared
fiftyeight config rule add --match "ACME" --kind income --category salary --direction in
fiftyeight config rule add --match "JORDAN SMITH" --kind settlement --direction in
fiftyeight config rule add --match "CREDIT CARD PAYMENT" --kind transfer --counterparty credit_card
fiftyeight config rule list
fiftyeight config rule move 5 1      # move rule 5 to the top
fiftyeight config rule remove 3
```

- `--direction in` or `--direction out` limits a rule to money in or money
  out. For example, a refund from a shop can then be treated differently from
  a purchase.
- `--counterparty` names the other account for transfer rules when the
  statement doesn't show its number.
- Cleaning upper-cases the text, collapses spaces, and removes times,
  timestamps and masked account numbers. Leading and trailing spaces in the
  match text are trimmed too, so `"BK "` matches `BKG*BOOKING.COM`. Use a
  longer match instead of relying on a space.
- Put specific rules above general ones: `SHELL ULTRA CITY` above `SHELL`.

### Shares and rounding

```sh
fiftyeight config reconciliation --round-share 1 --round-settlement 1000
```

This rounds your spouse's part of each category down to whole rands and the
amount due down to R1,000. See [How the reconciliation works](#4-how-the-reconciliation-works).
Use `none` to turn either one off.

---

## 3. The monthly routine

### 1. Download and import statements

Download CSV statements from Standard Bank online banking and import each one:

```sh
fiftyeight import ~/Downloads/cheque.csv --account cheque
```

```
Import into cheque  (balance check passed)
  Statement rows                       6
  Imported                             5
  Already in the ledger                0
  Pending (not imported)       0 (R0.00)
  Repeats kept                         0
  Repeats skipped                      0
  Skipped by you                       0
  Unclassified (not imported)          1
  Transfers paired                     0
  Transfers unpaired                   1

Unclassified rows (add a rule with `fiftyeight config rule add`, then import again):
  2026-11-05  -R850.40  POS PURCHASE CORNER GROCER
```

What happens on import:

- The statement must balance: its opening balance plus every row must equal its
  closing balance, or the file is rejected as incomplete.
- Rows already in the ledger are skipped, so importing overlapping statements is
  safe.
- In a terminal, you're asked how to classify each row no rule matches, and you
  can save your answer as a new rule. Without a terminal (or with `--yes`),
  those rows are listed as unclassified and left out. Add a rule and import the
  same file again to pick them up.
- Identical rows on the same day (two R200 payments to the same place) are
  confirmed with you rather than silently dropped.
- Card `OUTS AUTH` rows are pending authorisations. They aren't imported,
  because they come back once they settle.
- Transfers are paired with the matching row in your other account (within
  three days) once both statements are imported.
- Afterwards the ledger balance is compared with the statement. A difference
  is a warning that explains where the gap is.

Import each account you use. Savings account statements are optional: transfers
into them already show up from the cheque side.

### 2. Add spouse expenses

Enter the shared costs your spouse paid this month. Store the full amount
they paid:

```sh
fiftyeight add spouse-expense --amount 6000 --date 2026-11-15 --category groceries --description "Supermarket"
```

If you only know your half, use `--my-share` and the full amount is worked out
for you:

```sh
fiftyeight add spouse-expense --amount 3000 --date 2026-11-15 --category groceries --description "Supermarket" --my-share
```

```
Changes:
  - Add spouse expense R6,000.00 (your share R3,000.00) on 2026-11-15 (groceries) in 2026-11
```

Costs that vary month to month (a cleaner paid weekly, school fees that skip
December) are entered as what was actually paid that month.

### 3. Check the budget

```sh
fiftyeight status
```

```
Budget period 2026-11  ·  23 Oct 2026 – 24 Nov 2026  ·  day 33 of 33
Income: R30,000.00 of R30,000.00 expected
Spending (your share): R10,460.73  ·  cash out of your accounts: R12,857.90

Variable pool
  Category   Cash paid  Spouse's part  Spouse paid  Your share      Limit                     Left
  Groceries    R850.40        R357.17    R6,000.00   R3,493.23  R4,000.00  [██████████░░]  R506.77
  Total        R850.40        R357.17                R3,493.23  R4,000.00  [██████████░░]  R506.77

Debt
  Category    Cash paid  Spouse's part  Spouse paid  Your share      Limit                       Left
  Home loan  R12,000.00      R5,040.00                R6,960.00  R8,000.00  [██████████░░]  R1,040.00
  ...

Variable burn: R105.86/day  ·  projected R3,493.23  ·  ended with R506.77 left

Savings: R0.00 of R3,000.00 (0.0%) [░░░░░░░░░░░░]

Surplus: R19,539.27  ·  savings rate 0.0%
```

For each category:

| Column | Meaning |
|---|---|
| Cash paid | What left your accounts, solo and shared |
| Spouse's part | Your spouse's 42% of the shared costs you paid: what they owe you for that category, before any reconciliation rounding |
| Spouse paid | Shared costs your spouse paid upfront (spouse expenses), in full |
| Your share | What counts as your spending: solo at 100%, shared you paid at 58%, shared your spouse paid at 50% |
| Limit, Left | The category's budget limit and what's left of it, compared against your share |

Without a period it shows the period today falls in. The variable burn rate
projects your day-to-day spending to the end of the period.

With a card debt set up, a section for the card follows savings:

```
Credit card  ·  20.75% · limit R10,000.00
  Owed            R2,300.00  (23.0% of limit, R7,700.00 available)
  Last statement  R3,200.00 on 3 Jan, due 25 Jan · ✓ paid in full, no interest on purchases
  This period     charged R2,300.00 · paid R3,200.00 · down R900.00
  Minimum due     R160.00 ✓ paid
Paydown target: R900.00 of R500.00 ✓
At this period's paydown, clear by 2027-04
```

| Line | Meaning |
|---|---|
| Owed | What the card owes at the end of the period (or today, while it's running), and how much of the limit that uses |
| Last statement | The latest statement balance and its due date, and what's been paid since. **✓ paid in full** means purchases cost no interest. **✗ short** after the due date means interest is charged on purchases |
| This period | Charges, and payments and refunds, in this budget period; **down** means the card owes less than at the start |
| Minimum due | The larger of the minimum share of the statement balance and any fixed minimum |
| Interest | Interest and finance charges the bank billed this period (shown only when there are some) |
| Cash advances | Cash advance fees this period. Those transactions accrue interest from the day they're made, even inside the interest-free period |
| Paydown target | The period's net paydown against the budget's `--paydown` target |
| Clear by | At this period's net paydown, the period the card would owe nothing (shown only when it went down) |

The statement balance is worked out from posted dates, so it can differ slightly
from the bank's figure when a transaction posts a day or two after it was made.

To see the rows behind a figure, list them with `transactions`:

```sh
fiftyeight transactions --category groceries --period 2026-11
```

### 4. Reconcile

```sh
fiftyeight reconcile 2026-11
```

```
Reconciliation 2026-11  (open)
Delta = you paid × 42% (each category rounded down to R1) − spouse paid × 50% + brought forward
                                     Amount  Share    Owed to you
  Shared costs you paid          R12,850.40  × 42.0%    R5,397.00
  Shared costs your spouse paid   R6,000.00  × 50.0%   -R3,000.00
  Brought forward                                           R0.00
  Delta                                                 R2,397.00
  Due (rounded down to R1,000)                          R2,000.00
  Written off                                             R397.00
Your spouse owes you R2,000.00.

Unassigned settlement payments:
  #  Date           Amount  Period   Description   Id
  1  2026-11-10  R2,000.00  2026-11  JORDAN SMITH  sb-cce059c64916b023-1

Suggested (the payments match the amount due): fiftyeight reconcile 2026-11 --settle --settlement sb-cce059c64916b023-1
```

Without a period, `reconcile` picks the earliest period with shared costs that
isn't settled yet.

The table lists every settlement payment not yet assigned to a period, with its
id. If the payments in this period add up exactly to the amount due, the
command to settle with them is suggested.

### 5. Send the summary

```sh
fiftyeight reconcile 2026-11 --whatsapp | pbcopy
```

```
Monthly:
Home loan: 5,040
Groceries: 357
TOTAL: 5,397
DIFF: 2,000
```

Each line is your spouse's part of one category. `TOTAL` is their part of
everything you paid, and `DIFF` is the amount due. Paste it into the chat.

### 6. Settle

Once the payment has arrived and its statement is imported:

```sh
fiftyeight reconcile 2026-11 --settle --settlement sb-cce059c64916b023-1
```

- Repeat `--settlement` for several payments.
- Use `--no-payment` if nothing was paid; the whole amount due carries into the
  next period.
- Payments you made to your spouse are settlements too (`add settlement
  --outgoing`).

Settling stores a snapshot of the period. Settle periods in order, and only
after the period has ended: a settled period is never recalculated, so a
shared cost added to it afterwards won't be counted.

---

## 4. How the reconciliation works

### The formula

```
Delta = shared costs you paid × 42%
      − shared costs your spouse paid × 50%
      + brought forward
```

A positive delta means your spouse owes you; a negative one means you owe your
spouse. The shares are stored as basis points in `settings.reconciliation`
(`user_share_bps: 5800`, `spouse_paid_user_share_bps: 5000`).

### Without rounding

The delta is rounded once to the cent. The amount due is the delta, and whatever
isn't settled carries into the next period.

### With rounding

With `--round-share 1 --round-settlement 1000`:

1. Your spouse's 42% of each category is rounded **down** to whole rands, and
   those parts are added up.
2. The delta is rounded **toward zero** to the nearest R1,000. That is the
   amount due.
3. The rest is **written off**. It is never carried forward.

Worked example (the one above):

| Category | You paid | × 42% | Rounded down |
|---|---|---|---|
| Home loan | R12,000.00 | R5,040.00 | R5,040 |
| Groceries | R850.40 | R357.17 | R357 |
| **Your spouse's part** | | | **R5,397** |

```
Delta        = R5,397 − R6,000 × 50% + R0   = R2,397
Due          = R2,397 rounded down to R1,000 = R2,000
Written off  = R2,397 − R2,000               = R397
```

### Carrying forward

When a period is settled:

```
Carried forward = amount due − settled
```

That amount opens the next period as **brought forward**.

| Paid | Carried forward | Meaning |
|---|---|---|
| R2,000 (the amount due) | R0.00 | Square |
| R1,500 | R500.00 | Your spouse still owes R500, added to next month |
| R5,000 | −R3,000.00 | Your spouse overpaid; you owe them R3,000 next month |
| nothing (`--no-payment`) | R2,000.00 | The whole amount moves to next month |

### Snapshots

A settled period stores its figures: the totals, each category's line, both
parts, the amount due, the write-off, the settlement ids and what carried
forward. Reports and `--whatsapp` use the stored figures, so a settled period
looks the same even if you change the rounding or add rows later.

Changing the rounding with `config reconciliation` lists any open periods whose
amount due changes:

```
2026-11 (open): amount due R2,397.17 → R2,000.00
```

---

## 5. Savings, balances and trends

### Savings progress

A period's savings are:

- `savings` transactions (such as retirement contributions), plus
- money transferred into accounts that count toward savings, minus money
  transferred out of them.

Moves between two savings accounts count as zero. `status` compares the total
with the period's savings target.

### Transfers

Transfers between your accounts are neither income nor spending. Each transfer
has a group id that links the two sides (out of one account, into the other).
A group can hold one side until the other account's statement is imported.
Unpaired transfers are reported as:

| Report | Meaning |
|---|---|
| `awaiting import` | The other account has no statements imported. This is expected for savings accounts you don't import. |
| `missing leg` | The other account has statements, but no matching row. |
| `unknown counterparty` | The transfer doesn't say which account it went to. |

### Trends and balances

```sh
fiftyeight trends 2026
```

```
Calendar year 2026  (2026-01 – 2026-12)
  Period         Income  Fixed   Variable       Debt   Fees    Spending  Savings     Surplus  Rate
  2026-11    R30,000.00  R0.00  R3,493.23  R6,960.00  R7.50  R10,460.73    R0.00  R19,539.27  0.0%
  ...

Balances on 13 Dec 2026
  Account                          Type               Balance
  Cheque account                   cheque          R30,142.10
  ...
```

Trends show each period by calendar year and by Mar–Feb year (named for the
year it ends in: Mar 2026 – Feb 2027 is `2027`), with totals and monthly
averages. Balances are worked out from each account's opening balance plus
every row since its opening date.

### External holdings

Holdings outside your accounts, such as a retirement fund, are listed under
`external_holdings` in the ledger with dated valuations. They are never counted
as liquid. Add the holding to the ledger file once (see
[editing the ledger by hand](#editing-the-ledger-by-hand)), then record each
statement value:

```sh
fiftyeight add valuation retirement_fund --value 250000 --date 2026-12-31
```

The ledger also has a `savings_goals` section. You edit it in the file
directly; the CLI doesn't have commands for it yet.

### Debt over time

With a card debt set up, `trends` shows its movements month by month:

```
Credit card (net change: positive means the debt grew)
  Period     Charged       Paid  Net change  Owed at end
  2027-01  R2,300.00  R3,200.00    -R900.00    R2,300.00
```

"Paid" includes refunds. "Owed at end" is the balance on the last day of the
period.

---

## 6. Command reference

Run `fiftyeight help <command>` for the same details in the terminal.

### Global options

| Option | Meaning |
|---|---|
| `--ledger <path>` | Ledger file |
| `--period <YYYY-MM>` | Budget period |
| `--json` | Machine-readable output on stdout; messages go to stderr |
| `--dry-run` | Validate and show changes, never write |
| `-y`, `--yes` | Don't prompt; save without asking |
| `--no-color` | Plain output (or set `NO_COLOR`) |
| `-h`, `--help` | Help |
| `-v`, `--version` | Version |

### `init`

```
fiftyeight init [--opening-date YYYY-MM-DD]
```

Creates the ledger with the default accounts and categories.

### `status`

```
fiftyeight status [period] [--json]
```

Income, spending by pillar against limits (your share and cash paid), variable
burn rate, savings progress, surplus and unpaired transfers.

### `reconcile`

```
fiftyeight reconcile [period] [--settle] [--settlement <id>]... [--no-payment] [--whatsapp]
```

| Option | Meaning |
|---|---|
| `--settle` | Finalize the period |
| `--settlement <id>` | A settlement payment for this period (repeatable) |
| `--no-payment` | Settle with nothing paid; the whole amount due carries forward |
| `--whatsapp` | Print only the chat summary |

`--settle` needs `--settlement` or `--no-payment`. `--whatsapp` can't be combined
with `--settle` or `--json`. The JSON output includes `unassigned_settlements`
and `suggested_settlement_ids`.

### `import`

```
fiftyeight import <file> --account <id> [--dry-run] [--yes] [--trust-closing]
```

`--trust-closing` imports a statement that doesn't balance by working its opening
balance back from the closing balance (see [troubleshooting](#a-statement-doesnt-balance)).

### `add`

```
fiftyeight add <kind> [options]
```

Kinds: `expense`, `income`, `savings`, `fee`, `transfer`, `settlement`,
`spouse-expense`, `valuation`. In a terminal, anything you leave out is asked
for.

| Option | Meaning |
|---|---|
| `--amount <R>` | Positive amount; the kind sets the sign |
| `--date <YYYY-MM-DD>` | Default: today |
| `--account <id>` | Default: `cheque` |
| `--category <id>` | Required for expense, income, savings, fee and spouse-expense |
| `--split solo\|shared` | Required for expense |
| `--description <text>` | Required |
| `--counterparty <id>` | Transfer: the other account |
| `--direction in\|out` | Transfer: into or out of `--account` (default `out`) |
| `--refund` | Expense: money back, which reduces spending |
| `--outgoing` | Settlement: a payment you made to your spouse |
| `--my-share` | Spouse expense: `--amount` is your share, and the full amount is worked out |
| `--period <YYYY-MM>` | Override the budget period |
| `--notes <text>` | Free text |

```sh
fiftyeight add expense --amount 450 --category eating_out --split solo --description "Lunch" --account credit_card
fiftyeight add expense --amount 120 --category groceries --split shared --description "Return" --refund
fiftyeight add settlement --amount 1000 --description "Paid back" --outgoing
fiftyeight add valuation retirement_fund --value 250000 --date 2026-12-31
```

An import doesn't recognise rows you added by hand, so adding a row that will
also be on a statement you import counts it twice. Use `add` for money that
never appears on an imported statement (cash, an account you don't import, a
correction). `transactions` marks hand-added rows `(manual)`, and `remove`
deletes one before you import the statement that has it.

### `transactions`

```
fiftyeight transactions [--account <id>] [--period <YYYY-MM>] [--category <id>]
                        [--kind <kind>] [--split solo|shared] [--search <text>] [-n <count>] [--json]
```

Lists transactions newest first, by posted date. Filters combine. Without
`--period` it shows the newest 20; with `--period`, every row in that period.

| Option | Meaning |
|---|---|
| `--account <id>` | Only this account |
| `--period <YYYY-MM>` | Only this budget period |
| `--category <id>` | Only this category |
| `--kind <kind>` | Only this kind: `income`, `expense`, `savings`, `transfer`, `settlement` or `fee` |
| `--split solo\|shared` | Only solo or shared expenses |
| `--search <text>` | Text in the type, description or notes, ignoring case |
| `-n`, `--last <count>` | Show at most this many (the newest) |

```sh
fiftyeight transactions --account cheque -n 4
```

```
Posted      Account     Amount  Kind        Category   Split   Period   Description                   Id
2026-11-10  cheque   R2,000.00  settlement                     2026-11  IB PAYMENT FROM JORDAN SMITH  sb-77bc389bc462ba08-1
2026-11-06  cheque    -R120.00  expense     Parking    solo    2026-11  PARKING (manual)              m-93feef2a
2026-11-05  cheque    -R850.40  expense     Groceries  shared  2026-11  POS PURCHASE CORNER GROCER    sb-5563177ed565570c-1
2026-11-02  cheque      -R7.50  fee         Bank fees          2026-11  FEE MONTHLY FEE               sb-96ade2d885b51aca-1

Showing the newest 4 of 6 transactions; total of all 6: R19,022.10
```

- The description is the statement's type and description, cleaned the way
  rules see them: times and masked account numbers removed.
- The footer counts and totals **every** match, not only the rows shown. Money
  in is positive and money out negative.
- The id is what `reconcile --settle --settlement <id>` takes, and what to
  look for when editing a row in the ledger file.
- `--json` prints the rows shown, exactly as stored.

### `edit`

```
fiftyeight edit <id>... [--kind <kind>] [--category <id>] [--split solo|shared]
                        [--period <YYYY-MM>|auto] [--notes <text>|none] [--counterparty <id>|none]
                        [--amount <R>] [--date <YYYY-MM-DD>] [--description <text>] [--save-rule <match>]
```

Changes one or more transactions. Find ids with `transactions`.

```sh
fiftyeight transactions --search pizza
fiftyeight edit sb-542c397285eec61f-1 --category eating_out --split solo --save-rule "PIZZA PLACE"
```

```
2026-11 (open): amount due R5,573.57 → R5,397.17
Changes:
  - Edit sb-542c397285eec61f-1 (2026-11-08, POS PURCHASE PIZZA PLACE): category groceries → eating_out, split shared → solo
  - Add rule 3: "PIZZA PLACE" → expense (eating_out)
```

| Option | Meaning |
|---|---|
| `--kind`, `--category`, `--split` | Reclassify the row |
| `--period <YYYY-MM>` | Move the row to another budget period; `auto` goes back to the period its date falls in |
| `--notes <text>` | Add or replace notes; `none` clears them |
| `--counterparty <id>` | Transfers only: the other account; `none` clears it |
| `--amount`, `--date`, `--description` | Rows added by hand only. A new date also moves the row to that date's period unless `--period` is given |
| `--save-rule <match>` | Save the new classification as a rule (one id at a time) |

- **The sign of an amount never changes.** Money in stays money in, so an
  incoming payment reclassified as an expense becomes a **refund** of that
  category. That's how to record your spouse paying you back their share of a
  one-off cost.
- **Changing the kind** drops what the new kind doesn't have (a split once a
  row stops being an expense) and needs what it does. In a terminal you're
  asked; otherwise pass `--category` or `--split`.
- **Imported rows** keep what the bank recorded: their date, amount and text
  can't change, which also keeps duplicate detection working.
- **Transfers:** a row changed into a transfer starts a one-sided transfer
  (give `--counterparty` if you know the other account). A transfer paired
  with a row in another account can't stop being a transfer or change its
  counterparty.
- **`--save-rule`** saves the kind, category, split and direction (from the
  row's sign) as a rule. It goes just above the first rule that already
  matches the row, which is usually the rule that got it wrong, so the next
  import gets it right. The match text must match the row.
- **Reconciliations:** a settled reconciliation is a snapshot, so these are
  refused:
  - changing the kind, split, category, amount or period of a **shared**
    expense in a settled period, or making a row shared in one;
  - moving a shared expense into a settled period;
  - changing the kind or amount of a settlement a reconciliation uses.

  Solo rows and notes in settled periods can still change. When an edit changes
  an **open** period's reconciliation, the new amount due is listed before
  saving.

### `remove`

```
fiftyeight remove <id>...
```

Removes rows you added by hand, typically before importing a statement that has
the same row:

```
Changes:
  - Remove m-893ea0fa (2026-11-12, PARKING), -R300.00
```

Imported rows can't be removed, because the next import of that statement would
add them back; reclassify them with `edit` instead. Settlements a
reconciliation uses, and shared expenses in a settled period, can't be removed
either.

### `trends`

```
fiftyeight trends [year] [--json]
```

Month-by-month figures for the calendar year and the Mar–Feb year ending in
`year`, plus account balances, external holdings and unpaired transfers.
Without a year it shows this calendar year and the Mar–Feb year containing
today.

### `config`

```
config [show]
config rule [list]
config rule add --match <text> --kind <kind> [--category <id>] [--split solo|shared] [--direction in|out] [--counterparty <id>]
config rule remove <n>
config rule move <n> <to>
config account <id> [--suffix 1234|none] [--savings yes|no] [--status active|dormant|closed] [--name <text>]
                    [--opening-balance <R>] [--opening-date <date>]
config schedule add --source <text> --payday-day <1-31> --from <date> [--until <date>] [--month-override <month>=<day>]...
config schedule end <n> --until <date>
config schedule override <n> <month>=<day>|<month>=none
config budget <period> [--copy-from <period>] [--income <R>] [--target <R>] [--paydown <R>|none]
                       [--limit <category>=<R>|none]...
config debt [list]
config debt add <id> --name <text> --account <id> --rate <percent> [--credit-limit <R>]
                     [--min-percent <percent>] [--min-payment <R>] [--statement-day <1-31>] [--due-day <1-31>]
config debt <id> [--name <text>] [--rate <percent>] [--credit-limit <R>|none] [--min-percent <percent>|none]
                 [--min-payment <R>] [--statement-day <1-31>|none] [--due-day <1-31>|none]
config category add <id> --name <text> --pillar <pillar>
config holiday add <date>
config reconciliation [--round-share <R>|none] [--round-settlement <R>|none]
```

### Environment variables

| Variable | Meaning |
|---|---|
| `FIFTYEIGHT_LEDGER` | Ledger path when `--ledger` isn't given |
| `NO_COLOR` | Plain output |
| `FIFTYEIGHT_DEBUG=1` | Print stack traces on errors |

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Error (an invalid ledger, a file that can't be read, a failed check) |
| 2 | Bad usage (an unknown option, a missing argument, an invalid value) |

---

## 7. Troubleshooting

### A statement doesn't balance

```
fiftyeight: The file's opening balance doesn't match its rows and closing balance (gap R142.10). Card exports that start mid-cycle can overstate their opening balance.
Re-run with --trust-closing to import it using the closing balance; the ledger balance check then shows whether rows are really missing.
```

The opening balance plus the rows doesn't equal the closing balance, so rows
may be missing. Download the statement again for the full date range.

Credit card exports that start partway through a billing cycle can show the
wrong opening balance even though every row and the closing balance are right.
In a terminal you're offered the choice of importing using the closing balance;
`--trust-closing` does the same without asking. The statement's own opening
figure is kept for reference, and the ledger balance check afterwards shows
whether rows are really missing.

### The balance differs after an import

```
Balance differs from the statement on 12 Nov 2026: ledger R30,992.50, statement R30,142.10 (R850.40)
  The difference is the 1 row(s) left out of this import.
```

The message says where the gap comes from:

- **Rows left out of this import** (unclassified or skipped): add rules and
  import again.
- **A gap before the statement**: an earlier statement is missing, or the
  account's opening balance is wrong.
- **Rows from another statement on the same dates**: overlapping exports.

### Rows are unclassified

No rule matched. Add a rule (`config rule add`) and import the same file again.
Rows already imported are skipped, so only the new ones are added. If a rule
doesn't match when you expect it to, remember that rules match the cleaned
text, and that leading and trailing spaces in the match are trimmed.

### A row is in the wrong category or period

Find its id with `fiftyeight transactions --search <text>`, then change it with
`edit`:

```sh
fiftyeight edit <id> --category eating_out --split solo
fiftyeight edit <id> --period 2027-01
```

Add `--save-rule <match>` so the next import classifies it correctly. If the
row is a shared expense in a settled period, it can't change; see [A shared
cost turned up after settling](#a-shared-cost-turned-up-after-settling).

### Transactions would fall in another period

After a pay schedule change, the CLI lists transactions the new schedules
would put in a different period. They keep their stored period. Move any that
should follow the new schedule with `fiftyeight edit <id> --period auto`.

### A shared cost turned up after settling

A settled period is never recalculated. Count the cost in the next open period
instead: `fiftyeight edit <id> --period 2027-01` for an imported row, or
`--period 2027-01` when adding it by hand.

### Editing the ledger by hand

`edit` and `remove` cover transactions. For anything else (savings goals,
debts, holdings, spouse expenses):

1. Back it up first: `cp budget-ledger.json private/budget-ledger.backup-$(date +%F).json`
2. Edit the JSON.
3. Run `fiftyeight status`. The ledger is validated on load, and any problem is
   reported with its path in the file (for example
   `/transactions/12/category`).

Amounts are in cents: R1,234.56 is `123456`. Expenses are negative.
