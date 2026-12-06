## Project Overview
`fiftyeight` is a zero-dependency TypeScript CLI tool for personal budgeting, 58/42 spouse cost reconciliation, savings/debt/annual trend reporting, and Standard Bank South Africa CSV statement imports.

## System Architecture & Constraints
- **Runtime & Stack:** Node.js (latest LTS), TypeScript (`strict: true`).
- **Dependencies:** Use Node built-ins (`node:fs/promises`, `node:path`, `node:crypto`, `node:test`, `node:assert/strict`) and native runtime APIs first. Add zero third-party runtime dependencies unless strictly justified. Dev dependencies are `typescript`, `@types/node` and `ajv`; Ajv is used only in tests to cross-check the built-in validator and must never be imported from `src/`.
- **Data Storage:** Local JSON ledger (`budget-ledger.json`, gitignored) validated against `schemas/budget-ledger.schema.json` by the built-in `src/schema-validator.ts`, which supports only the keywords the schema uses and refuses to compile anything else. Extend the validator (and its Ajv cross-check tests) before using a new keyword. Cross-record rules (unique ids, references, transfer pairing, dedupe uniqueness) live in `checkLedgerRules` in `src/ledger.ts`. Keep `src/types.ts` in sync with the schema.
- **Currency & Context:** South African Rand (`ZAR` / `R`), stored as integer cents. Support South African financial concepts (SARS tax year Mar–Feb alongside calendar year, SA public holidays).

## Financial & Pay-Cycle Rules
1. **Forward-Looking Pay Cycles (Preceding Business Day Rule):**
   - Payday targets day `x` of the month; a day past the month's end is capped to its last day (so `31` means "last day of the month"). If that day falls on a weekend or South African public holiday, the effective payday moves back to the preceding business day.
   - Public holidays come from the built-in calendar in `src/holidays.ts` (fixed dates, Easter-based Good Friday and Family Day, and Sunday holidays observed on the Monday), plus one-off declared holidays in `settings.extra_public_holidays`.
   - A date belongs to the month after the most recent effective payday on or before it: money arriving on or after payday funds the next `budget_period` (`YYYY-MM`), and spending from payday onwards counts against that period. Resolve transactions by `transaction_date` when known, otherwise `posted_date`; a `budget_period` set by hand overrides the resolver.
   - Pay structure changes are separate, non-overlapping entries in `settings.pay_schedules`. Deel Inc payouts (15th and last day) are modelled as `payday_day: 31` through 30 Nov 2026; the monthly salary on the 25th starts 1 Dec 2026. Because 25 Dec 2026 is a public holiday, the first salary's effective payday is Thursday 24 Dec 2026, which funds `2027-01`.
2. **58/42 Reconciliation Model:**
   - User share is 58%; spouse share is 42%.
   - Log 100% of upfront payments made by the user in the personal ledger.
   - Incoming spouse settlement payments (e.g., `JANELLE BOLTON`) are recorded as reconciliation settlements, not personal income.
   - Shared costs paid upfront by the spouse are split 50/50. They are not in the user's bank statements, so they are entered by hand as `spouse_expenses`; the user's 50% counts as the user's spending in budget reports.
   - Monthly settlement computes what the spouse owes the user: `Delta = (User_Paid_Shared * 0.42) - (Spouse_Paid_Shared * 0.50) + Brought_Forward`. A negative delta means the user owes the spouse. Shares are stored in `settings.reconciliation` as basis points.
   - Finalizing a period stores a reconciliation snapshot (`status: settled`); any unpaid balance is stored as `carried_forward_cents` and opens the next period as `brought_forward_cents`.
   - Solo items (fibre, streaming, parents' satellite TV, petrol, parking, bank fees) stay 100% on the user side outside the 58/42 pool.
3. **Savings vs. Expenses vs. Transfers:**
   - Classify retirement contributions (e.g., `OLDMUTCOL` at R5,500/month) under `savings` rather than consumption expenses. The retirement fund itself is tracked as an `external_holdings` entry with quarterly valuations; it is locked until age 65 and never counts as liquid.
   - Classify internal account sweeps (`IB TRANSFER TO` / `IB TRANSFER FROM`) as `transfer` rather than `expense` or `income`.
4. **Core Pillars:** Income, fixed obligations, variable daily pool, savings/sinking funds, debt tracking, and annual trends.

## Multi-Account & Investment Architecture
1. **Supported Accounts:** `cheque` (primary operational), `credit_card` (daily points spend + subscriptions), `virtual_card` (legacy/dormant), `notice_education` (Notice Deposit), `mm_vacation` (Money Market), and `mm_general` (Money Market).
2. **Subscription Workflow:** Subscriptions bill directly to `credit_card` to avoid top-up friction while earning points. Categorized under `solo_fixed` (streaming/subs).
3. **Transfer De-duplication:** Transfers between registered accounts (`cheque` -> `credit_card`, `cheque` -> `mm_general`) are flagged as `transfer` and link matching outflow/inflow records via a shared `transfer_group_id`.
4. **Investment Ledger:** Sweeps to Notice Deposit or Money Market accounts count toward monthly `savings_target` progress in budget reporting while increasing liquid account balances.

## Standard Bank CSV Import Specs
- Support Standard Bank 8-column exports where `col[0] === "HIST"` marks transaction rows (ignoring `BRANCH`, `ACC-NO`, `OPEN`, and `CLOSE` metadata rows), while retaining header-based column lookup as a fallback for other exports.
- Map `HIST` columns: `date` (`YYYYMMDD`), `flag` (`##` for bank fees), `amount` (signed ZAR decimal), `txType`, `description`, and `code`.
- Normalize dates to `YYYY-MM-DD`, parse amounts into integer cents, and strip embedded timestamps/account masks when matching categorization rules.
- Because this export format has no running balance column, use a deterministic SHA-256 hash of `date + flag + amountCents + txType + description + code`, where the description is only whitespace-normalized (embedded dates are kept, so transactions initiated on different days but posted together stay distinct). Store it as `dedupe_hash` with a `dedupe_occurrence` counter, and prompt for confirmation on any remaining identical transactions rather than silently dropping them. When the description contains the actual transaction date, store it as `transaction_date` alongside `posted_date`.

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
- `npm start` - Run the `fiftyeight` CLI entrypoint
