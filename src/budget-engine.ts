/**
 * Monthly budget status and burn velocity per budget period, plus the shared
 * helpers the reconciliation and reporting modules build on: share rounding,
 * transfer-group analysis, savings flows and derived account balances.
 *
 * Every figure is signed integer cents. Spending is positive when money went
 * out, so refunds on expense rows reduce it and can push it below zero;
 * `display_*` fields clamp at zero for progress bars.
 */

import { addDays, daysBetween } from "./dates.ts";
import { getPeriodBounds, PayScheduleGapError, PeriodBoundsError, resolveTransactionPeriod } from "./pay-cycle.ts";
import type { PeriodBounds } from "./pay-cycle.ts";
import type {
  Account,
  AccountId,
  BasisPoints,
  Cents,
  Category,
  IsoDate,
  Ledger,
  PeriodId,
  Pillar,
  Split,
  Transaction,
  TransactionKind,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Money helpers
// ---------------------------------------------------------------------------

/** Divides integers, rounding halves away from zero. */
export function divideRounded(numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator === 0) {
    throw new RangeError(`Cannot divide ${numerator} by ${denominator} exactly`);
  }
  const sign = Math.sign(numerator) * Math.sign(denominator);
  const n = Math.abs(numerator);
  const d = Math.abs(denominator);
  const quotient = Math.floor(n / d);
  const remainder = n - quotient * d;
  return sign * (remainder * 2 >= d ? quotient + 1 : quotient) || 0;
}

/** `cents × bps / 10000`, rounded half away from zero. */
export function applyBps(cents: Cents, bps: BasisPoints): Cents {
  return divideRounded(cents * bps, 10_000);
}

/** `part / whole` in basis points, or `null` when `whole` is not positive. */
export function ratioBps(part: Cents, whole: Cents): BasisPoints | null {
  return whole > 0 ? divideRounded(part * 10_000, whole) : null;
}

/** Today's date in UTC. */
export function todayUtc(): IsoDate {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Period membership
// ---------------------------------------------------------------------------

/** A transaction's stored period is authoritative: the resolver set it, or the user overrode it. */
export function transactionsInPeriod(ledger: Ledger, periodId: PeriodId): Transaction[] {
  return ledger.transactions.filter((transaction) => transaction.budget_period === periodId);
}

export interface TransactionFilter {
  account?: AccountId;
  period?: PeriodId;
  category?: string;
  kind?: TransactionKind;
  split?: Split;
  /** Text in the type, description or notes, ignoring case and spacing. */
  search?: string;
}

/** Transactions matching every filter given, newest first (by posted date, then the latest added). */
export function findTransactions(ledger: Ledger, filter: TransactionFilter = {}): Transaction[] {
  const squash = (text: string) => text.replace(/\s+/g, " ").trim().toUpperCase();
  const needle = filter.search === undefined ? undefined : squash(filter.search);
  return ledger.transactions
    .map((transaction, index) => ({ transaction, index }))
    .filter(({ transaction }) => {
      if (filter.account !== undefined && transaction.account_id !== filter.account) return false;
      if (filter.period !== undefined && transaction.budget_period !== filter.period) return false;
      if (filter.category !== undefined && transaction.category !== filter.category) return false;
      if (filter.kind !== undefined && transaction.kind !== filter.kind) return false;
      if (filter.split !== undefined && transaction.split !== filter.split) return false;
      if (needle !== undefined && needle !== "") {
        const haystack = squash([transaction.tx_type ?? "", transaction.description_raw, transaction.notes ?? ""].join(" "));
        if (!haystack.includes(needle)) return false;
      }
      return true;
    })
    .sort((a, b) => b.transaction.posted_date.localeCompare(a.transaction.posted_date) || b.index - a.index)
    .map(({ transaction }) => transaction);
}

export interface PeriodMismatch {
  transaction_id: string;
  stored: PeriodId;
  /** `null` when no pay schedule covers the transaction's date. */
  resolved: PeriodId | null;
}

/**
 * Transactions whose stored period differs from what the resolver gives now,
 * e.g. after pay schedules changed. Hand-set overrides show up here too.
 */
export function findPeriodMismatches(ledger: Ledger): PeriodMismatch[] {
  const mismatches: PeriodMismatch[] = [];
  for (const transaction of ledger.transactions) {
    let resolved: PeriodId | null;
    try {
      resolved = resolveTransactionPeriod(transaction, ledger.settings);
    } catch (error) {
      if (!(error instanceof PayScheduleGapError)) throw error;
      resolved = null;
    }
    if (resolved !== transaction.budget_period) {
      mismatches.push({ transaction_id: transaction.id, stored: transaction.budget_period, resolved });
    }
  }
  return mismatches;
}

/** Every period that has a transaction, spouse expense or budget, sorted. */
export function listPeriods(ledger: Ledger): PeriodId[] {
  const periods = new Set<PeriodId>();
  for (const transaction of ledger.transactions) periods.add(transaction.budget_period);
  for (const expense of ledger.spouse_expenses) periods.add(expense.budget_period);
  for (const period of ledger.budget_periods) periods.add(period.id);
  return [...periods].sort();
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

/**
 * - `paired`: both legs are in the ledger.
 * - `awaiting_import`: one leg, and the other account has no transactions at
 *   all (expected for accounts whose statements you never import).
 * - `missing_leg`: one leg, but the other account's statements are imported,
 *   so the matching leg should be there.
 * - `unknown_counterparty`: one leg that doesn't say where the money went.
 */
export type TransferStatus = "paired" | "awaiting_import" | "missing_leg" | "unknown_counterparty";

export interface TransferGroup {
  group_id: string;
  status: TransferStatus;
  legs: Transaction[];
  from_account: AccountId | null;
  to_account: AccountId | null;
  /** Size of the movement, always positive. */
  amount_cents: Cents;
  /** Taken from the outflow leg when present, else the inflow leg. */
  date: IsoDate;
  budget_period: PeriodId;
}

export function analyseTransfers(ledger: Ledger): TransferGroup[] {
  const groups = new Map<string, Transaction[]>();
  for (const transaction of ledger.transactions) {
    if (transaction.kind !== "transfer" || transaction.transfer_group_id === undefined) continue;
    const legs = groups.get(transaction.transfer_group_id) ?? [];
    legs.push(transaction);
    groups.set(transaction.transfer_group_id, legs);
  }
  const accountsWithTransactions = new Set(ledger.transactions.map((transaction) => transaction.account_id));

  const result: TransferGroup[] = [];
  for (const [groupId, legs] of groups) {
    const outflow = legs.find((leg) => leg.amount_cents < 0);
    const inflow = legs.find((leg) => leg.amount_cents > 0);
    const anchor = outflow ?? inflow ?? legs[0]!;
    let status: TransferStatus;
    let from: AccountId | null;
    let to: AccountId | null;

    if (legs.length >= 2) {
      status = "paired";
      from = outflow?.account_id ?? null;
      to = inflow?.account_id ?? null;
    } else {
      const counterparty = anchor.counterparty_account_id ?? null;
      from = anchor.amount_cents < 0 ? anchor.account_id : counterparty;
      to = anchor.amount_cents < 0 ? counterparty : anchor.account_id;
      if (counterparty === null) status = "unknown_counterparty";
      else if (accountsWithTransactions.has(counterparty)) status = "missing_leg";
      else status = "awaiting_import";
    }

    result.push({
      group_id: groupId,
      status,
      legs,
      from_account: from,
      to_account: to,
      amount_cents: Math.abs(anchor.amount_cents),
      date: anchor.transaction_date ?? anchor.posted_date,
      budget_period: anchor.budget_period,
    });
  }
  return result.sort((a, b) => a.date.localeCompare(b.date) || a.group_id.localeCompare(b.group_id));
}

export interface TransferSummary {
  paired_count: number;
  /** Single-leg groups, including expected ones (`awaiting_import`). */
  unpaired: TransferGroup[];
}

function summariseTransfers(groups: readonly TransferGroup[]): TransferSummary {
  return {
    paired_count: groups.filter((group) => group.status === "paired").length,
    unpaired: groups.filter((group) => group.status !== "paired"),
  };
}

/** Unpaired transfer groups whose period falls in `from`…`to`. */
export function unpairedTransfers(ledger: Ledger, from: PeriodId, to: PeriodId): TransferGroup[] {
  return analyseTransfers(ledger).filter(
    (group) => group.status !== "paired" && group.budget_period >= from && group.budget_period <= to,
  );
}

// ---------------------------------------------------------------------------
// Savings
// ---------------------------------------------------------------------------

export interface AccountSavingsFlow {
  account_id: AccountId;
  in_cents: Cents;
  out_cents: Cents;
  net_cents: Cents;
}

export interface SavingsFlow {
  /** `savings` rows, e.g. retirement contributions; refunds reduce it. */
  contributions_cents: Cents;
  contributions_by_category: { category_id: string; cents: Cents }[];
  /** Transfers into savings accounts from elsewhere. */
  sweeps_in_cents: Cents;
  /** Transfers out of savings accounts to elsewhere, as a positive figure. */
  withdrawals_cents: Cents;
  /** `sweeps_in_cents − withdrawals_cents`. */
  liquid_net_cents: Cents;
  by_account: AccountSavingsFlow[];
  total_cents: Cents;
  target_cents: Cents | null;
  progress_bps: BasisPoints | null;
}

function savingsAccountIds(ledger: Ledger): Set<AccountId> {
  return new Set(ledger.accounts.filter((account) => account.counts_toward_savings).map((account) => account.id));
}

/**
 * Savings for a period: `savings` rows plus net sweeps into accounts that count
 * toward savings. Each transfer group counts once, and moves between two
 * savings accounts count as zero.
 */
export function computeSavingsFlow(
  ledger: Ledger,
  periodId: PeriodId,
  transfers: readonly TransferGroup[] = analyseTransfers(ledger),
): SavingsFlow {
  const contributions = new Map<string, Cents>();
  for (const transaction of transactionsInPeriod(ledger, periodId)) {
    if (transaction.kind !== "savings") continue;
    const category = transaction.category ?? "uncategorised";
    contributions.set(category, (contributions.get(category) ?? 0) - transaction.amount_cents);
  }

  const savingsAccounts = savingsAccountIds(ledger);
  const byAccount = new Map<AccountId, AccountSavingsFlow>();
  const flowFor = (accountId: AccountId): AccountSavingsFlow => {
    let flow = byAccount.get(accountId);
    if (flow === undefined) {
      flow = { account_id: accountId, in_cents: 0, out_cents: 0, net_cents: 0 };
      byAccount.set(accountId, flow);
    }
    return flow;
  };

  let sweepsIn = 0;
  let withdrawals = 0;
  for (const group of transfers) {
    if (group.budget_period !== periodId) continue;
    const fromSavings = group.from_account !== null && savingsAccounts.has(group.from_account);
    const toSavings = group.to_account !== null && savingsAccounts.has(group.to_account);
    if (fromSavings === toSavings) continue;
    if (toSavings) {
      sweepsIn += group.amount_cents;
      const flow = flowFor(group.to_account!);
      flow.in_cents += group.amount_cents;
      flow.net_cents += group.amount_cents;
    } else {
      withdrawals += group.amount_cents;
      const flow = flowFor(group.from_account!);
      flow.out_cents += group.amount_cents;
      flow.net_cents -= group.amount_cents;
    }
  }

  const contributionsTotal = [...contributions.values()].reduce((sum, cents) => sum + cents, 0);
  const total = contributionsTotal + sweepsIn - withdrawals;
  const target = ledger.budget_periods.find((period) => period.id === periodId)?.savings_target_cents ?? null;
  return {
    contributions_cents: contributionsTotal,
    contributions_by_category: [...contributions]
      .map(([category_id, cents]) => ({ category_id, cents }))
      .sort((a, b) => a.category_id.localeCompare(b.category_id)),
    sweeps_in_cents: sweepsIn,
    withdrawals_cents: withdrawals,
    liquid_net_cents: sweepsIn - withdrawals,
    by_account: [...byAccount.values()].sort((a, b) => a.account_id.localeCompare(b.account_id)),
    total_cents: total,
    target_cents: target,
    progress_bps: target === null ? null : ratioBps(total, target),
  };
}

// ---------------------------------------------------------------------------
// Account balances
// ---------------------------------------------------------------------------

/**
 * An account's balance worked out from the ledger: opening balance, the
 * account's own transactions, and the mirror of single-leg transfers naming it
 * as the counterparty (so never-imported savings accounts still grow).
 * The opening balance is the balance at the start of `opening_date`, so only
 * transactions posted from `opening_date` to `asOf` count.
 */
export function deriveAccountBalance(
  ledger: Ledger,
  accountId: AccountId,
  asOf: IsoDate,
  transfers: readonly TransferGroup[] = analyseTransfers(ledger),
): Cents {
  const account = ledger.accounts.find((candidate) => candidate.id === accountId);
  if (account === undefined) throw new RangeError(`Account "${accountId}" is not registered`);
  const counts = (date: IsoDate) => date >= account.opening_date && date <= asOf;
  let balance = account.opening_balance_cents;
  for (const transaction of ledger.transactions) {
    if (transaction.account_id === accountId && counts(transaction.posted_date)) balance += transaction.amount_cents;
  }
  for (const group of transfers) {
    if (group.legs.length !== 1) continue;
    const leg = group.legs[0]!;
    if (leg.counterparty_account_id === accountId && counts(leg.posted_date)) balance -= leg.amount_cents;
  }
  return balance;
}

// ---------------------------------------------------------------------------
// Opening balances and statement checks
// ---------------------------------------------------------------------------

/**
 * Sets an account's opening balance and date, and keeps the opening of every
 * debt linked to it in step (owed = minus the balance, never below zero).
 * Mutates `ledger`; returns the ids of the debts it changed.
 */
export function setAccountOpening(ledger: Ledger, accountId: AccountId, cents: Cents, date: IsoDate): string[] {
  const account = ledger.accounts.find((candidate) => candidate.id === accountId);
  if (account === undefined) throw new RangeError(`Account "${accountId}" is not registered`);
  account.opening_balance_cents = cents;
  account.opening_date = date;
  const owed = Math.max(0, -cents);
  const changed: string[] = [];
  for (const debt of ledger.debts) {
    if (debt.account_id !== accountId || debt.opening_balance_cents === owed) continue;
    debt.opening_balance_cents = owed;
    changed.push(debt.id);
  }
  return changed;
}

export interface BalanceComparison {
  date: IsoDate;
  statement_cents: Cents;
  ledger_cents: Cents;
  /** Ledger minus statement. */
  difference_cents: Cents;
}

export interface StatementBalanceCheck {
  /** The ledger balance at the start of the statement's first day against its opening balance. */
  opening: BalanceComparison;
  /** The ledger balance at the end of its last day against its closing balance less pending rows. */
  closing: BalanceComparison;
  matches: boolean;
  /** The closing gap is exactly the rows left out of the import, and the opening agrees. */
  explained_by_left_out: boolean;
}

export interface StatementBalances {
  opening_cents: Cents;
  closing_cents: Cents;
  first_date: IsoDate;
  last_date: IsoDate;
  /** Pending rows, which count toward the closing balance but are never imported. */
  pending_cents: Cents;
  /** Statement rows not imported (unclassified, skipped, repeats declined). */
  left_out_cents: Cents;
}

/** Compares the ledger's derived balance for an account with a statement's opening and closing balances. */
export function checkStatementBalance(
  ledger: Ledger,
  accountId: AccountId,
  statement: StatementBalances,
  transfers: readonly TransferGroup[] = analyseTransfers(ledger),
): StatementBalanceCheck {
  const compare = (date: IsoDate, expected: Cents, asOf: IsoDate): BalanceComparison => {
    const derived = deriveAccountBalance(ledger, accountId, asOf, transfers);
    return { date, statement_cents: expected, ledger_cents: derived, difference_cents: derived - expected };
  };
  const opening = compare(statement.first_date, statement.opening_cents, addDays(statement.first_date, -1));
  const closing = compare(statement.last_date, statement.closing_cents - statement.pending_cents, statement.last_date);
  return {
    opening,
    closing,
    matches: closing.difference_cents === 0,
    explained_by_left_out:
      closing.difference_cents !== 0 &&
      opening.difference_cents === 0 &&
      closing.difference_cents === -statement.left_out_cents,
  };
}

// ---------------------------------------------------------------------------
// Period status
// ---------------------------------------------------------------------------

/** Spending buckets: expense rows by category pillar, plus fees. */
export type SpendingBucket = "fixed" | "variable" | "debt" | "other" | "fees";
export const SPENDING_BUCKETS: readonly SpendingBucket[] = ["fixed", "variable", "debt", "other", "fees"];

function bucketForPillar(pillar: Pillar | undefined): SpendingBucket {
  return pillar === "fixed" || pillar === "variable" || pillar === "debt" ? pillar : "other";
}

export interface CategoryStatus {
  bucket: SpendingBucket;
  category_id: string;
  name: string;
  /** Net paid from your accounts: solo and shared rows at 100%. */
  cash_cents: Cents;
  /** Your spouse's part of the shared costs you paid (42%), which they owe you. */
  spouse_part_cents: Cents;
  /** Shared costs your spouse paid upfront (`spouse_expenses`) at 100%. */
  spouse_paid_cents: Cents;
  /** Your share: solo at 100%, shared you paid at 58%, shared your spouse paid at 50%. */
  spent_cents: Cents;
  display_spent_cents: Cents;
  limit_cents: Cents | null;
  remaining_cents: Cents | null;
  over_limit: boolean;
}

export interface BucketStatus {
  cash_cents: Cents;
  spouse_part_cents: Cents;
  spent_cents: Cents;
  display_spent_cents: Cents;
  /** Sum of the bucket's category limits, or `null` when none are set. */
  limit_cents: Cents | null;
  remaining_cents: Cents | null;
}

export interface BurnVelocity {
  start: IsoDate;
  end: IsoDate;
  /** `asOf`, clamped to the period. */
  as_of: IsoDate;
  days_total: number;
  /** Days from `start` up to and including `as_of`; 0 before the period starts. */
  days_elapsed: number;
  /** Days after `as_of` up to `end`. */
  days_remaining: number;
  spent_cents: Cents;
  limit_cents: Cents | null;
  daily_burn_cents: Cents;
  /** Spend over the whole period at the current daily burn. */
  projected_cents: Cents;
  remaining_cents: Cents | null;
  /** What's left per day, counting today when it's in the period; `null` once the period is over. */
  daily_allowance_cents: Cents | null;
}

export interface PeriodStatus {
  period_id: PeriodId;
  bounds: PeriodBounds | null;
  income_cents: Cents;
  income_expected_cents: Cents | null;
  categories: CategoryStatus[];
  buckets: Record<SpendingBucket, BucketStatus>;
  /** Your share of all spending (every bucket). */
  spending_cents: Cents;
  /** Gross cash out of your accounts for spending, before your spouse settles. */
  spending_cash_cents: Cents;
  savings: SavingsFlow;
  /** `income − spending − savings`. */
  surplus_cents: Cents;
  /** Savings over income, or `null` without income. */
  savings_rate_bps: BasisPoints | null;
  burn: BurnVelocity | null;
  transfers: TransferSummary;
  warnings: string[];
}

export interface PeriodStatusOptions {
  /** Defaults to today (UTC). */
  asOf?: IsoDate;
  /** Precomputed `analyseTransfers(ledger)`, to avoid repeating it per period. */
  transfers?: readonly TransferGroup[];
}

interface CategoryTotals {
  solo: Cents;
  shared: Cents;
  spouse: Cents;
}

export function getPeriodStatus(ledger: Ledger, periodId: PeriodId, options: PeriodStatusOptions = {}): PeriodStatus {
  const asOf = options.asOf ?? todayUtc();
  const transfers = options.transfers ?? analyseTransfers(ledger);
  const { user_share_bps: userShare, spouse_paid_user_share_bps: spousePaidShare } = ledger.settings.reconciliation;
  const categoriesById = new Map<string, Category>(ledger.categories.map((category) => [category.id, category]));
  const budget = ledger.budget_periods.find((period) => period.id === periodId);
  const warnings: string[] = [];
  if (budget === undefined) warnings.push(`No budget is set for ${periodId}, so there are no limits or targets`);

  const totals = new Map<string, CategoryTotals>();
  const add = (bucket: SpendingBucket, category: string, field: keyof CategoryTotals, cents: Cents): void => {
    const key = `${bucket}\u0000${category}`;
    const entry = totals.get(key) ?? { solo: 0, shared: 0, spouse: 0 };
    entry[field] += cents;
    totals.set(key, entry);
  };
  const bucketOf = (category: string): SpendingBucket => {
    const found = categoriesById.get(category);
    if (found === undefined) warnings.push(`Unknown category "${category}"`);
    return bucketForPillar(found?.pillar);
  };

  let income = 0;
  for (const transaction of transactionsInPeriod(ledger, periodId)) {
    const category = transaction.category ?? "uncategorised";
    switch (transaction.kind) {
      case "income":
        income += transaction.amount_cents;
        break;
      case "expense":
        add(bucketOf(category), category, transaction.split === "shared" ? "shared" : "solo", -transaction.amount_cents);
        break;
      case "fee":
        add("fees", category, "solo", -transaction.amount_cents);
        break;
      default:
        // Savings are counted by computeSavingsFlow; transfers and settlements are neither income nor spending.
        break;
    }
  }
  for (const expense of ledger.spouse_expenses) {
    if (expense.budget_period === periodId) add(bucketOf(expense.category), expense.category, "spouse", expense.amount_cents);
  }
  // Categories with a limit but no spending still appear, under their pillar's bucket.
  const seenCategories = new Set([...totals.keys()].map((key) => key.split("\u0000")[1]));
  for (const category of Object.keys(budget?.category_limits ?? {})) {
    if (!seenCategories.has(category)) totals.set(`${bucketOf(category)}\u0000${category}`, { solo: 0, shared: 0, spouse: 0 });
  }

  const categories: CategoryStatus[] = [...totals].map(([key, entry]) => {
    const [bucket, categoryId] = key.split("\u0000") as [SpendingBucket, string];
    const sharedShare = applyBps(entry.shared, userShare);
    const spent = entry.solo + sharedShare + applyBps(entry.spouse, spousePaidShare);
    const limit = budget?.category_limits[categoryId] ?? null;
    return {
      bucket,
      category_id: categoryId,
      name: categoriesById.get(categoryId)?.name ?? categoryId,
      cash_cents: entry.solo + entry.shared,
      spouse_part_cents: entry.shared - sharedShare,
      spouse_paid_cents: entry.spouse,
      spent_cents: spent,
      display_spent_cents: Math.max(0, spent),
      limit_cents: limit,
      remaining_cents: limit === null ? null : limit - spent,
      over_limit: limit !== null && spent > limit,
    };
  });
  categories.sort(
    (a, b) =>
      SPENDING_BUCKETS.indexOf(a.bucket) - SPENDING_BUCKETS.indexOf(b.bucket) ||
      a.category_id.localeCompare(b.category_id),
  );

  const buckets = Object.fromEntries(
    SPENDING_BUCKETS.map((bucket) => {
      const members = categories.filter((category) => category.bucket === bucket);
      const spent = members.reduce((sum, category) => sum + category.spent_cents, 0);
      const limits = members.flatMap((category) => (category.limit_cents === null ? [] : [category.limit_cents]));
      const limit = limits.length === 0 ? null : limits.reduce((sum, cents) => sum + cents, 0);
      const status: BucketStatus = {
        cash_cents: members.reduce((sum, category) => sum + category.cash_cents, 0),
        spouse_part_cents: members.reduce((sum, category) => sum + category.spouse_part_cents, 0),
        spent_cents: spent,
        display_spent_cents: Math.max(0, spent),
        limit_cents: limit,
        remaining_cents: limit === null ? null : limit - spent,
      };
      return [bucket, status];
    }),
  ) as Record<SpendingBucket, BucketStatus>;

  const spending = SPENDING_BUCKETS.reduce((sum, bucket) => sum + buckets[bucket].spent_cents, 0);
  const spendingCash = SPENDING_BUCKETS.reduce((sum, bucket) => sum + buckets[bucket].cash_cents, 0);
  const savings = computeSavingsFlow(ledger, periodId, transfers);

  let bounds: PeriodBounds | null = null;
  try {
    bounds = getPeriodBounds(periodId, ledger.settings);
  } catch (error) {
    if (!(error instanceof PeriodBoundsError)) throw error;
    warnings.push(`${error.message}; burn velocity is unavailable`);
  }

  return {
    period_id: periodId,
    bounds,
    income_cents: income,
    income_expected_cents: budget?.income_expected_cents ?? null,
    categories,
    buckets,
    spending_cents: spending,
    spending_cash_cents: spendingCash,
    savings,
    surplus_cents: income - spending - savings.total_cents,
    savings_rate_bps: ratioBps(savings.total_cents, income),
    burn: bounds === null ? null : computeBurn(bounds, asOf, buckets.variable),
    transfers: summariseTransfers(transfers.filter((group) => group.budget_period === periodId)),
    warnings: [...new Set(warnings)],
  };
}

/** Daily burn rate and remaining allowance for the variable pool. */
export function computeBurn(bounds: PeriodBounds, asOf: IsoDate, variable: BucketStatus): BurnVelocity {
  const daysTotal = daysBetween(bounds.start, bounds.end) + 1;
  const clamped = asOf < bounds.start ? bounds.start : asOf > bounds.end ? bounds.end : asOf;
  const daysElapsed = asOf < bounds.start ? 0 : daysBetween(bounds.start, clamped) + 1;
  const daysRemaining = daysTotal - daysElapsed;
  const spent = variable.spent_cents;
  const remaining = variable.remaining_cents;

  let dailyAllowance: Cents | null = null;
  if (remaining !== null && asOf <= bounds.end) {
    // Today is still spendable, so it counts as an allowance day.
    const allowanceDays = asOf < bounds.start ? daysTotal : daysRemaining + 1;
    dailyAllowance = divideRounded(remaining, allowanceDays);
  }

  return {
    start: bounds.start,
    end: bounds.end,
    as_of: clamped,
    days_total: daysTotal,
    days_elapsed: daysElapsed,
    days_remaining: daysRemaining,
    spent_cents: spent,
    limit_cents: variable.limit_cents,
    daily_burn_cents: daysElapsed === 0 ? 0 : divideRounded(spent, daysElapsed),
    projected_cents: daysElapsed === 0 ? 0 : divideRounded(spent * daysTotal, daysElapsed),
    remaining_cents: remaining,
    daily_allowance_cents: dailyAllowance,
  };
}

/** Accounts that are not closed, in ledger order. */
export function openAccounts(ledger: Ledger): Account[] {
  return ledger.accounts.filter((account) => account.status !== "closed");
}
