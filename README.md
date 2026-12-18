# fiftyeight

A command-line tool for household budgeting in South Africa. It is built
around a couple who share costs unequally: you pay 58% of shared costs and your
spouse pays 42%.

- **Budgets by pay period**, not calendar month. Each period starts on payday,
  and paydays move back to the preceding business day over weekends and South
  African public holidays.
- **58/42 reconciliation.** It works out what your spouse owes you each month
  (or what you owe them), with optional rounding to match how you settle by
  hand, and prints a summary you can paste into WhatsApp.
- **Standard Bank CSV imports** for cheque, credit card, notice deposit and
  money market accounts. Imports skip duplicates, classify rows with your own
  rules, pair transfers between accounts and check the result against the
  statement balance.
- **Status and trends:** spending against category limits, burn rate, savings
  progress, account balances, retirement fund valuations, and figures by
  calendar year and by Mar–Feb year.
- **Credit card tracking:** what the card owes against its limit, whether each
  statement was paid in full by its due date, interest and cash advance fees,
  and progress against a paydown target.

Everything is kept in one local JSON file. Nothing leaves your machine.

## Requirements

- Node.js 24.2 or later
- No runtime dependencies. TypeScript and Ajv are needed only to build and
  test.

## Install

```sh
git clone git@github.com:kevanstuart/fiftyeight.git
cd fiftyeight
npm install
npm run build
npm link            # puts `fiftyeight` on your PATH
```

## Quick start

```sh
fiftyeight init --opening-date 2026-10-01
fiftyeight config schedule add --source "Salary" --payday-day 25 --from 2026-10-01
fiftyeight config rule add --match "HOME LOAN" --kind expense --category shared_fixed --split shared
fiftyeight import ~/Downloads/statement.csv --account cheque
fiftyeight status
fiftyeight reconcile
```

The ledger is `./budget-ledger.json`. Use `--ledger <path>` or set
`FIFTYEIGHT_LEDGER` to keep it somewhere else.

## Commands

| Command | What it does |
|---|---|
| `init` | Create a new ledger with the default accounts and categories |
| `status [period]` | Income, spending against limits, burn rate, savings and surplus for a period |
| `reconcile [period]` | The 58/42 reconciliation; `--settle` finalizes it, `--whatsapp` prints a chat summary |
| `import <file> --account <id>` | Import a Standard Bank CSV statement |
| `add <kind>` | Add a transaction, a spouse expense or a valuation by hand |
| `transactions` | List transactions newest first, filtered by account, period, category, kind or text |
| `edit <id>...` | Reclassify transactions, move them to another period, add notes, or save the change as a rule |
| `remove <id>...` | Remove transactions you added by hand |
| `trends [year]` | Month-by-month figures, account balances and holdings |
| `config [section]` | Show or change accounts, schedules, budgets, debts, categories, rules and rounding |
| `help [command]` | Help for a command |

The **[manual](docs/MANUAL.md)** covers setup, the monthly routine, how the
reconciliation works, every command and option, and troubleshooting.

## Development

```sh
npm test            # node --test, run directly on the .ts files
npm run typecheck   # tsc --noEmit over src/ and test/
npm run build       # compile to dist/
npm run dev -- status   # run src/cli.ts without building
```

The code lives in `src/`:

| File | Responsibility |
|---|---|
| `cli.ts` | Argument parsing, commands, prompts and saving |
| `ui.ts` | Tables and text output (render functions return strings) |
| `ledger.ts` | Loading, validating and atomically saving the ledger |
| `schema-validator.ts` | The built-in JSON Schema validator |
| `types.ts` | TypeScript types mirroring `schemas/budget-ledger.schema.json` |
| `pay-cycle.ts`, `holidays.ts`, `dates.ts` | Paydays, public holidays and budget periods |
| `csv-import.ts` | Standard Bank CSV parsing, cleaning, rules and deduplication |
| `budget-engine.ts` | Period status, burn rate, transfers, savings and balances |
| `edit.ts` | Editing and removing transactions, with the settled-reconciliation guard rails |
| `reconciliation.ts` | The 58/42 settlement |
| `reporting.ts` | Trends and holdings |

`CLAUDE.md` documents the rules the code follows: pay cycles, the
reconciliation model, how imports work and the CLI conventions.

## Privacy

`budget-ledger.json` and `private/` (bank statements, backups) are gitignored.
Real statements, account numbers and personal payee names never go in source
code, tests or fixtures. Payee names belong in the ledger's own
categorization rules.
