/**
 * TypeScript mirror of `schemas/budget-ledger.schema.json`.
 *
 * Field names are snake_case to match the JSON exactly. Value lists are
 * declared once as `as const` arrays; tests assert they match the schema enums.
 */

export const ACCOUNT_IDS = [
  "cheque",
  "credit_card",
  "virtual_card",
  "notice_education",
  "mm_home",
  "mm_general",
] as const;
export const ACCOUNT_TYPES = ["cheque", "credit_card", "notice_deposit", "money_market"] as const;
export const ACCOUNT_STATUSES = ["active", "dormant", "closed"] as const;
export const PILLARS = ["income", "fixed", "variable", "savings", "debt"] as const;
export const TRANSACTION_KINDS = ["income", "expense", "savings", "transfer", "settlement", "fee"] as const;
export const SPLITS = ["solo", "shared"] as const;
export const TRANSACTION_SOURCES = ["csv", "manual"] as const;
export const RECONCILIATION_STATUSES = ["open", "settled"] as const;
export const DEBT_TYPES = ["credit_card"] as const;
export const DIRECTIONS = ["in", "out"] as const;

export type AccountId = (typeof ACCOUNT_IDS)[number];
export type AccountType = (typeof ACCOUNT_TYPES)[number];
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
export type Pillar = (typeof PILLARS)[number];
export type TransactionKind = (typeof TRANSACTION_KINDS)[number];
export type Split = (typeof SPLITS)[number];
export type TransactionSource = (typeof TRANSACTION_SOURCES)[number];
export type ReconciliationStatus = (typeof RECONCILIATION_STATUSES)[number];
export type DebtType = (typeof DEBT_TYPES)[number];
/** `in` matches positive amounts, `out` negative ones. */
export type Direction = (typeof DIRECTIONS)[number];

/** Integer ZAR cents. */
export type Cents = number;
/** Basis points: 5800 = 58%. */
export type BasisPoints = number;
/** Calendar date, `YYYY-MM-DD`. */
export type IsoDate = string;
/** UTC timestamp, `YYYY-MM-DDTHH:mm:ss(.sss)Z`. */
export type IsoTimestamp = string;
/** Budget period, `YYYY-MM`. */
export type PeriodId = string;

export interface Ledger {
  schema_version: 1;
  currency: "ZAR";
  settings: Settings;
  accounts: Account[];
  categories: Category[];
  budget_periods: BudgetPeriod[];
  transactions: Transaction[];
  spouse_expenses: SpouseExpense[];
  reconciliations: Reconciliation[];
  savings_goals: SavingsGoal[];
  debts: Debt[];
  external_holdings: ExternalHolding[];
}

export interface Settings {
  reconciliation: ReconciliationSettings;
  pay_schedules: PaySchedule[];
  categorization_rules: CategorizationRule[];
  /** One-off declared public holidays, added to the built-in South African calendar. */
  extra_public_holidays?: IsoDate[];
}

export interface ReconciliationSettings {
  /** Your share of shared costs you paid upfront (5800 = 58%). */
  user_share_bps: BasisPoints;
  /** Your share of shared costs your spouse paid upfront (5000 = 50%). */
  spouse_paid_user_share_bps: BasisPoints;
  /**
   * Rounds what your spouse owes for the shared costs you paid down (toward
   * zero) to a multiple of this, category by category (100 = whole rands).
   */
  user_part_round_down_cents?: Cents;
  /**
   * Rounds the amount due down (toward zero) to a multiple of this
   * (100000 = R1,000); the remainder is written off, not carried forward.
   */
  settlement_round_down_cents?: Cents;
}

export interface PaySchedule {
  source: string;
  /** Target day of month (31 = last day); rolled back to the preceding business day. */
  payday_day: number;
  effective_from: IsoDate;
  effective_until?: IsoDate;
  /** A different target day in particular months every year (e.g. an early December payroll). */
  month_overrides?: PaydayOverride[];
}

export interface PaydayOverride {
  /** Month of the year, 1–12. */
  month: number;
  payday_day: number;
}

export interface CategorizationRule {
  /** Text that must appear in the cleaned `type + description`, ignoring case. */
  match: string;
  kind: TransactionKind;
  /** Required for income, expense, savings and fee. */
  category?: string;
  /** Required for expenses, and only allowed on them. */
  split?: Split;
  /** Restricts the rule to money in or money out. */
  direction?: Direction;
  /** Transfers only: the other account, when the statement doesn't show its mask. */
  counterparty_account_id?: AccountId;
}

export interface Account {
  id: AccountId;
  name: string;
  type: AccountType;
  status: AccountStatus;
  opening_balance_cents: Cents;
  opening_date: IsoDate;
  /** Inflows count toward a period's savings target (notice deposit and money market accounts). */
  counts_toward_savings: boolean;
  /** Last 4 digits of the account number, matching statement masks such as `*****2222`. */
  number_suffix?: string;
}

export interface Category {
  id: string;
  name: string;
  pillar: Pillar;
}

export interface BudgetPeriod {
  id: PeriodId;
  income_expected_cents: Cents;
  savings_target_cents: Cents;
  /** How much to reduce what your debts owe this period: paid in minus charged, across every debt. */
  debt_paydown_target_cents?: Cents;
  /** Spending limit per category id. */
  category_limits: Record<string, Cents>;
}

export interface Transaction {
  id: string;
  account_id: AccountId;
  /** Date the bank posted the transaction (the statement's `YYYYMMDD` column). */
  posted_date: IsoDate;
  /** Actual transaction date, when it can be read from the description. */
  transaction_date?: IsoDate;
  /** Signed: negative is money out of the account, positive is money in. */
  amount_cents: Cents;
  description_raw: string;
  kind: TransactionKind;
  /** Required for income, expense, savings and fee. */
  category?: string;
  /** Required for expenses, and only allowed on them. */
  split?: Split;
  budget_period: PeriodId;
  source: TransactionSource;
  flag?: string;
  tx_type?: string;
  code?: string;
  /** Required for transfers, and only allowed on them. */
  transfer_group_id?: string;
  /** Transfers only: the account on the other side, when known. */
  counterparty_account_id?: AccountId;
  /** SHA-256 hex digest; always paired with `dedupe_occurrence`. */
  dedupe_hash?: string;
  dedupe_occurrence?: number;
  notes?: string;
}

/** A shared cost your spouse paid upfront; split using `spouse_paid_user_share_bps`. */
export interface SpouseExpense {
  id: string;
  date: IsoDate;
  amount_cents: Cents;
  description: string;
  category: string;
  budget_period: PeriodId;
  notes?: string;
}

/** Snapshot of a period's 58/42 reconciliation; positive amounts mean your spouse owes you. */
export interface Reconciliation {
  period_id: PeriodId;
  status: ReconciliationStatus;
  brought_forward_cents: Cents;
  user_paid_shared_cents: Cents;
  spouse_paid_shared_cents: Cents;
  delta_cents: Cents;
  settlement_transaction_ids: string[];
  settled_cents: Cents;
  carried_forward_cents: Cents;
  /** Required once settled. */
  finalized_at?: IsoTimestamp;
  /** Shared costs you paid, by category, with your spouse's part of each (absent in older snapshots). */
  user_part_lines?: ReconciliationLine[];
  /** Your spouse's part of the shared costs you paid. */
  user_part_cents?: Cents;
  /** Your part of the shared costs your spouse paid. */
  spouse_part_cents?: Cents;
  /** The delta after settlement rounding: what should change hands. */
  due_cents?: Cents;
  /** `delta − due`: the remainder dropped by settlement rounding. */
  written_off_cents?: Cents;
}

export interface ReconciliationLine {
  category: string;
  paid_cents: Cents;
  part_cents: Cents;
}

export interface SavingsGoal {
  id: string;
  name: string;
  target_cents: Cents;
  target_date?: IsoDate;
  account_id?: AccountId;
}

export interface Debt {
  id: string;
  name: string;
  type: DebtType;
  opening_balance_cents: Cents;
  interest_rate_bps: BasisPoints;
  /** Fixed minimum payment; with `min_payment_bps`, the floor (the minimum is the larger of the two). */
  min_payment_cents: Cents;
  account_id?: AccountId;
  credit_limit_cents?: Cents;
  /** Minimum payment as a share of the statement balance (500 = 5%). */
  min_payment_bps?: BasisPoints;
  /** Day of the month the statement is issued (31 = last day). */
  statement_day?: number;
  /** Day of the month payment is due (31 = last day); in the statement's month when after the statement day, else the next. */
  payment_due_day?: number;
}

/** Holdings tracked outside your accounts (e.g. a retirement fund); never counted as liquid. */
export interface ExternalHolding {
  id: string;
  name: string;
  provider: string;
  locked_until?: IsoDate;
  valuations: Valuation[];
}

export interface Valuation {
  date: IsoDate;
  value_cents: Cents;
}
