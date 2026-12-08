## Project Overview
`fiftyeight` is a zero-dependency TypeScript CLI tool for personal budgeting, 58/42 spouse cost reconciliation, savings/debt/annual trend reporting, and Standard Bank South Africa CSV statement imports.

## System Architecture & Constraints
- **Runtime & Stack:** Node.js ≥ 24.2 (for `import.meta.main`), TypeScript (`strict: true`).
- **Dependencies:** Use Node built-ins (`node:fs/promises`, `node:path`, `node:crypto`, `node:test`, `node:assert/strict`) and native runtime APIs first. Add zero third-party runtime dependencies unless strictly justified. Dev dependencies are `typescript`, `@types/node` and `ajv`; Ajv is used only in tests to cross-check the built-in validator and must never be imported from `src/`.
- **Data Storage:** Local JSON ledger (`budget-ledger.json`, gitignored) validated against `schemas/budget-ledger.schema.json` by the built-in `src/schema-validator.ts`, which supports only the keywords the schema uses and refuses to compile anything else. Extend the validator (and its Ajv cross-check tests) before using a new keyword. Cross-record rules (unique ids, references, transfer pairing, dedupe uniqueness) live in `checkLedgerRules` in `src/ledger.ts`. Keep `src/types.ts` in sync with the schema.
- **Currency & Context:** South African Rand (`ZAR` / `R`), stored as integer cents. Support South African financial concepts (SA public holidays; trends by calendar year and by Mar–Feb year, named for the year it ends in). Tax itself is out of scope: salary arrives net of PAYE.

## Financial & Pay-Cycle Rules
1. **Forward-Looking Pay Cycles (Preceding Business Day Rule):**
   - Payday targets day `x` of the month; a day past the month's end is capped to its last day (so `31` means "last day of the month"). If that day falls on a weekend or South African public holiday, the effective payday moves back to the preceding business day.
   - Public holidays come from the built-in calendar in `src/holidays.ts` (fixed dates, Easter-based Good Friday and Family Day, and Sunday holidays observed on the Monday), plus one-off declared holidays in `settings.extra_public_holidays`.
   - A date belongs to the month after the most recent effective payday on or before it: money arriving on or after payday funds the next `budget_period` (`YYYY-MM`), and spending from payday onwards counts against that period. Resolve transactions by `transaction_date` when known, otherwise `posted_date`; a `budget_period` set by hand overrides the resolver. The stored `budget_period` is authoritative for every report; `findPeriodMismatches` lists rows that differ from the resolver (e.g. after pay schedules change). A period runs from the payday that funds it to the day before the next payday (`getPeriodBounds`).
   - Pay structure changes are separate, non-overlapping entries in `settings.pay_schedules`. Deel Inc payouts (15th and last day) are modelled as `payday_day: 31` through 30 Nov 2026; the monthly salary on the 25th starts 1 Dec 2026. Because 25 Dec 2026 is a public holiday, the first salary's effective payday is Thursday 24 Dec 2026, which funds `2027-01`.
2. **58/42 Reconciliation Model:**
   - User share is 58%; spouse share is 42%.
   - Log 100% of upfront payments made by the user in the personal ledger.
   - Incoming spouse settlement payments (e.g., `JANELLE BOLTON`) are recorded as reconciliation settlements, not personal income.
   - Shared costs paid upfront by the spouse are split 50/50. They are not in the user's bank statements, so they are entered by hand as `spouse_expenses`; the user's 50% counts as the user's spending in budget reports.
   - Monthly settlement computes what the spouse owes the user: `Delta = (User_Paid_Shared * 0.42) - (Spouse_Paid_Shared * 0.50) + Brought_Forward`. A negative delta means the user owes the spouse. Shares are stored in `settings.reconciliation` as basis points.
   - Finalizing a period stores a reconciliation snapshot (`status: settled`) with the `settlement` transactions the user picks (incoming positive, payments to the spouse negative); `carried_forward_cents = delta − settled`, which opens the next period as `brought_forward_cents`. Periods settle in order, and a settled period is never recomputed. The delta is rounded once, half away from zero.
   - Solo items (fibre, streaming, parents' satellite TV, petrol, parking, bank fees) stay 100% on the user side outside the 58/42 pool.
   - Budget and trend figures count the user's share as spending: solo at 100%, shared costs the user paid at 58%, shared costs the spouse paid at 50%. Gross cash out is reported alongside, and category limits compare against the user's share. Spending is bucketed by the category's `pillar` (fixed, variable, debt), with `fee` rows in their own bucket; refunds are positive expense rows that reduce net spend, which may go below zero (displays clamp at zero).
3. **Savings vs. Expenses vs. Transfers:**
   - Classify retirement contributions (e.g., `OLDMUTCOL` at R5,500/month) under `savings` rather than consumption expenses. The retirement fund itself is tracked as an `external_holdings` entry with quarterly valuations; it is locked until age 65 and never counts as liquid.
   - Classify internal account sweeps (`IB TRANSFER TO` / `IB TRANSFER FROM`) as `transfer` rather than `expense` or `income`.
4. **Core Pillars:** Income, fixed obligations, variable daily pool, savings/sinking funds, debt tracking, and annual trends.

## Multi-Account & Investment Architecture
1. **Supported Accounts:** `cheque` (primary operational), `credit_card` (daily points spend + subscriptions), `virtual_card` (legacy/dormant; loads have stopped), `notice_education` (Notice Deposit, education fund), `mm_home` (Money Market; previously the provisional-tax set-aside, now the DIY/home improvement fund), and `mm_general` (Money Market, general savings). Each account may record `number_suffix` (last 4 digits) in the ledger; never put account numbers in source code or fixtures.
2. **Subscription Workflow:** Subscriptions bill directly to `credit_card` to avoid top-up friction while earning points. Categorized under `solo_fixed` (streaming/subs).
3. **Transfer De-duplication:** Transfers between registered accounts (`cheque` -> `credit_card`, `cheque` -> `mm_general`) are flagged as `transfer` and link matching outflow/inflow records via a shared `transfer_group_id`. A group may hold a single leg until the other account's statement is imported; two legs must balance. Transfers record the other side in `counterparty_account_id`, taken from the statement's account mask or the matching rule, so savings sweeps are known even when the savings account's statements are never imported.
4. **Investment Ledger:** Savings progress against `savings_target` is `savings` rows (e.g. retirement contributions) plus net sweeps into accounts with `counts_toward_savings` (sweeps in minus withdrawals out). Each transfer group counts once, from whichever leg exists; moves between two savings accounts count as zero. Single-leg transfers naming a never-imported account still update its derived balance. Unpaired transfers are reported as `awaiting_import` (the other account has no transactions), `missing_leg` or `unknown_counterparty`.

## Standard Bank CSV Import Specs
- **Layout (verified against real exports):** every row has 8 columns. Metadata rows carry their marker in **column 2**: `BRANCH` (code in col 1, name in col 5), `ACC-NO` (account number in col 1), `OPEN` and `CLOSE` (balances in col 3). Transaction rows have `HIST` in column 0, then `date` (`YYYYMMDD`), `flag` (`##` for cheque bank fees), `amount` (signed ZAR decimal, e.g. `-1.6`, `1300`, `-20399.00`), `txType`, `description`, `code`, and a trailing `0`. Files have no quotes or byte-order mark, but the parser still handles quoted fields. Other exports fall back to finding columns by header name.
- **Balance check:** `OPEN` + every `HIST` amount must equal `CLOSE`, or the file is rejected as incomplete.
- **Credit card specifics:** `txType` and `description` are identical (merchant plus a 5-character location); `code` is `D`/`C`; card fees have no `##` flag but a type starting with `#` or `'+#`. `OUTS AUTH …` rows are pending authorisations: they count toward `CLOSE` but are not imported, because they reappear once settled.
- **Cleaning for rule matching:** rules match the cleaned `txType + description` (once when identical): drop ISO timestamps, `19H39`/`08:31` times, masks (`*****2222`, `1234*2222`) and the `'+` before `#`, collapse spaces, upper-case. `DEBIT TRANSFER` rows are debit orders, not transfers.
- **Dates:** `transaction_date` comes from an embedded ISO timestamp (ATM withdrawals: `2026-11-03T10:22:33`) when it is not after `posted_date`. `IB TRANSFER` rows carry only a time.
- **Dedupe:** a SHA-256 hash of the JSON array `[posted_date, flag, amountCents, txType, description, code]`, with text fields only whitespace-normalized (embedded dates and times are kept). Store it as `dedupe_hash` with a `dedupe_occurrence` counter; imported ids are `sb-<first 16 hex>-<occurrence>`. Rows already in the ledger are skipped silently; identical rows within one statement (e.g. two R200 karate payments on the same day, same code) are confirmed with the user rather than dropped.
- **Classification:** `##` rows and `#` card fees are always `fee` / `bank_fees`; then `settings.categorization_rules` apply in order (case-insensitive text match, optional `direction: in|out`, optional `counterparty_account_id`). Personal payee names (spouse, providers) belong in the ledger's rules, not in source code. Unmatched rows go to a callback (the CLI prompt, which can also save a new rule) or are reported as unclassified. Transfers pair with an opposite leg in another account within ±3 days (the card can post a day before the cheque account).

## Implementation Plan (Phased)
1. **Phase 1 — Scaffold, Schema & Ledger:** Set up `package.json` (`fiftyeight` bin), `tsconfig.json`, `schemas/budget-ledger.schema.json`, `src/types.ts`, atomic JSON persistence (`src/ledger.ts`), and unit tests.
2. **Phase 2 — Pay Cycle & Period Resolver:** Implement `getEffectivePayday` (weekend/holiday rollback) and `resolveBudgetPeriod` (`YYYY-MM`) in `src/pay-cycle.ts` with unit tests.
3. **Phase 3 — Standard Bank CSV Parser:** Build quote-aware CSV parsing, `HIST` row handling, amount/date normalization, same-day duplicate prompts, and rule/interactive categorization in `src/csv-import.ts`.
4. **Phase 4 — Financial & Reconciliation Engine:** Implement monthly status and burn velocity (`src/budget-engine.ts`), 58/42 settlement (`src/reconciliation.ts`), and savings, debt, and annual trend reports (`src/reporting.ts`).
5. **Phase 5 — CLI & Terminal UI:** Wire `status`, `reconcile`, `import`, `add`, `trends`, and `config` in `src/cli.ts`, formatted tables/prompts in `src/ui.ts`, and fixture smoke tests.

## Commands
- `npm run build` - Compile TypeScript to `dist/`
- `npm run typecheck` - Type-check `src/` and `test/` without emitting
- `npm test` - Run tests via `node --test` directly on the `.ts` files (Node's built-in type stripping; import local files with `.ts` extensions)
- `npm start -- <command>` - Run the built CLI (`dist/cli.js`); `npm run dev -- <command>` runs `src/cli.ts` without building

## CLI
- Commands: `init`, `status [period]`, `reconcile [period] [--settle]`, `import <file> --account <id>`, `add <kind>`, `trends [year]`, `config [section]`; `fiftyeight help <command>` documents each.
- Ledger path: `--ledger`, then `FIFTYEIGHT_LEDGER`, then `./budget-ledger.json` in the working directory.
- Global flags: `--period`, `--json` (results on stdout, messages on stderr), `--dry-run` (validate and show changes, never write), `--yes` (no prompts), `--no-color` / `NO_COLOR`.
- Every write validates the whole ledger, lists the changes, asks `Save? [y/N]` in a terminal, then saves atomically. Without a terminal, or with `--yes`, prompts take safe defaults (unmatched import rows stay unclassified, same-day repeats are kept) and saves go ahead; `reconcile --settle` still requires `--settlement <id>` or `--no-payment`.
- Exit codes: 0 success, 1 error, 2 bad usage. `FIFTYEIGHT_DEBUG=1` prints stack traces.
- Amounts print as `R1,234.56`; input accepts `1234.56`, `R1,234.56` or `R 1 234.56`, always positive (the kind or `--refund` / `--outgoing` / `--direction` sets the sign).
- `src/cli.ts` takes all input and output through `CliIo`, so tests run commands in-process with a scripted `Prompter`; `src/ui.ts` render functions return strings.
