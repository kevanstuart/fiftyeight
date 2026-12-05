## Project Overview
`fiftyeight` is a zero-dependency TypeScript CLI tool for personal budgeting, 58/42 spouse cost reconciliation, savings/debt/annual trend reporting, and Standard Bank South Africa CSV statement imports.

## System Architecture & Constraints
- **Runtime & Stack:** Node.js (latest LTS), TypeScript (`strict: true`).
- **Dependencies:** Use Node built-ins (`node:fs/promises`, `node:path`, `node:crypto`, `node:test`, `node:assert/strict`) and native runtime APIs first. Add zero third-party runtime dependencies unless strictly justified.
- **Data Storage:** Local JSON ledger (`budget-ledger.json`) validated against `schemas/budget-ledger.schema.json`.
- **Currency & Context:** South African Rand (`ZAR` / `R`). Support South African financial concepts (TFSA annual cap, SARS tax year Mar–Feb alongside calendar year, SA public holidays).

## Financial & Pay-Cycle Rules
1. **Forward-Looking Pay Cycles (Preceding Business Day Rule):**
   - Payday targets day `x` of the month. If day `x` falls on a weekend or South African public holiday, the effective payday moves back to the preceding business day.
   - Salary arriving on or after the effective payday funds the next calendar `budget_period` (`YYYY-MM`). Support transitions from prior pay structures (e.g., Deel Inc payouts through Nov 2026 moving to a single monthly salary starting 25 Dec 2026 funding `2027-01`).
2. **58/42 Reconciliation Model:**
   - User share is 58%; spouse share is 42%.
   - Log 100% of upfront payments made by the user in the personal ledger.
   - Incoming spouse settlement payments (e.g., `JANELLE BOLTON`) are recorded as reconciliation settlements, not personal income.
   - Monthly settlement computes: `Delta = User_Upfront_Total - (Total_Shared_Pool * 0.58)`.
   - Solo items (fibre, streaming, parents' satellite TV, petrol, parking, bank fees) stay 100% on the user side outside the 58/42 pool.
3. **Savings vs. Expenses vs. Transfers:**
   - Classify retirement contributions (e.g., `OLDMUTCOL` at R5,500/month) under `savings` rather than consumption expenses.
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
- Because this export format has no running balance column, use a deterministic hash of `date + flag + amountCents + txType + normalizedDescription + code` and prompt for confirmation on same-day identical transactions (such as two R200 karate fees) rather than silently dropping them.

## Implementation Plan (Phased)
1. **Phase 1 — Scaffold, Schema & Ledger:** Set up `package.json` (`fiftyeight` bin), `tsconfig.json`, `schemas/budget-ledger.schema.json`, `src/types.ts`, atomic JSON persistence (`src/ledger.ts`), and unit tests.
2. **Phase 2 — Pay Cycle & Period Resolver:** Implement `getEffectivePayday` (weekend/holiday rollback) and `resolveBudgetPeriod` (`YYYY-MM`) in `src/pay-cycle.ts` with unit tests.
3. **Phase 3 — Standard Bank CSV Parser:** Build quote-aware CSV parsing, `HIST` row handling, amount/date normalization, same-day duplicate prompts, and rule/interactive categorization in `src/csv-import.ts`.
4. **Phase 4 — Financial & Reconciliation Engine:** Implement monthly status and burn velocity (`src/budget-engine.ts`), 58/42 settlement (`src/reconciliation.ts`), and savings, debt, and annual trend reports (`src/reporting.ts`).
5. **Phase 5 — CLI & Terminal UI:** Wire `status`, `reconcile`, `import`, `add`, `trends`, and `config` in `src/cli.ts`, formatted tables/prompts in `src/ui.ts`, and fixture smoke tests.

## Commands
- `npm run build` - Compile TypeScript to `dist/`
- `npm test` - Run tests via `node --test`
- `npm start` - Run the `fiftyeight` CLI entrypoint
