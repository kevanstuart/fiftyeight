/**
 * Savings, debt, holdings and trend reports across budget periods. Every
 * report lists unpaired transfers so missing legs or account imports show up.
 */

import {
  analyseTransfers,
  computeSavingsFlow,
  deriveAccountBalance,
  divideRounded,
  getPeriodStatus,
  listPeriods,
  openAccounts,
  ratioBps,
  todayUtc,
  unpairedTransfers,
} from "./budget-engine.ts";
import type { SavingsFlow, TransferGroup } from "./budget-engine.ts";
import { matchText } from "./csv-import.ts";
import { addMonths, daysInMonth, isPeriodId, parseIsoDate, toIsoDate, toPeriodId } from "./dates.ts";
import { getPeriodBounds } from "./pay-cycle.ts";
import type { AccountId, AccountType, BasisPoints, Cents, Debt, IsoDate, Ledger, PeriodId } from "./types.ts";

export interface PeriodRange {
  from: PeriodId;
  to: PeriodId;
}

/** Every `YYYY-MM` from `from` to `to`, inclusive. */
export function periodRange(from: PeriodId, to: PeriodId): PeriodId[] {
  for (const period of [from, to]) {
    if (!isPeriodId(period)) throw new RangeError(`Invalid budget period "${period}", expected YYYY-MM`);
  }
  if (from > to) throw new RangeError(`Period range ${from}…${to} is backwards`);
  const periods: PeriodId[] = [];
  let [year, month] = from.split("-").map(Number) as [number, number];
  for (let period = from; period <= to; ) {
    periods.push(period);
    ({ year, month } = addMonths(year, month, 1));
    period = toPeriodId(year, month);
  }
  return periods;
}

function monthsBetween(from: IsoDate, to: IsoDate): number {
  const a = parseIsoDate(from);
  const b = parseIsoDate(to);
  return b.year * 12 + b.month - (a.year * 12 + a.month);
}

// ---------------------------------------------------------------------------
// Savings
// ---------------------------------------------------------------------------

export interface GoalProgress {
  goal_id: string;
  name: string;
  account_id: AccountId | null;
  target_cents: Cents;
  /** The goal account's derived balance, or `null` when the goal has no account. */
  balance_cents: Cents | null;
  progress_bps: BasisPoints | null;
  remaining_cents: Cents | null;
  target_date: IsoDate | null;
  months_left: number | null;
  /** Monthly saving needed to reach the target by its date. */
  monthly_required_cents: Cents | null;
}

export interface SavingsReport {
  periods: { period_id: PeriodId; flow: SavingsFlow }[];
  totals: {
    contributions_cents: Cents;
    sweeps_in_cents: Cents;
    withdrawals_cents: Cents;
    liquid_net_cents: Cents;
    total_cents: Cents;
    /** Sum of the targets set in the range, or `null` when none are. */
    target_cents: Cents | null;
    progress_bps: BasisPoints | null;
  };
  goals: GoalProgress[];
  unpaired_transfers: TransferGroup[];
}

export function savingsReport(ledger: Ledger, range: PeriodRange & { asOf?: IsoDate }): SavingsReport {
  const asOf = range.asOf ?? todayUtc();
  const transfers = analyseTransfers(ledger);
  const periods = periodRange(range.from, range.to).map((period_id) => ({
    period_id,
    flow: computeSavingsFlow(ledger, period_id, transfers),
  }));
  const sum = (pick: (flow: SavingsFlow) => Cents): Cents => periods.reduce((total, { flow }) => total + pick(flow), 0);
  const targets = periods.flatMap(({ flow }) => (flow.target_cents === null ? [] : [flow.target_cents]));
  const target = targets.length === 0 ? null : targets.reduce((a, b) => a + b, 0);
  const total = sum((flow) => flow.total_cents);

  const goals = ledger.savings_goals.map((goal): GoalProgress => {
    const balance = goal.account_id === undefined ? null : deriveAccountBalance(ledger, goal.account_id, asOf, transfers);
    const remaining = balance === null ? null : Math.max(0, goal.target_cents - balance);
    const monthsLeft = goal.target_date === undefined ? null : Math.max(0, monthsBetween(asOf, goal.target_date));
    return {
      goal_id: goal.id,
      name: goal.name,
      account_id: goal.account_id ?? null,
      target_cents: goal.target_cents,
      balance_cents: balance,
      progress_bps: balance === null ? null : ratioBps(balance, goal.target_cents),
      remaining_cents: remaining,
      target_date: goal.target_date ?? null,
      months_left: monthsLeft,
      monthly_required_cents:
        remaining === null || monthsLeft === null || monthsLeft === 0 ? null : Math.ceil(remaining / monthsLeft),
    };
  });

  return {
    periods,
    totals: {
      contributions_cents: sum((flow) => flow.contributions_cents),
      sweeps_in_cents: sum((flow) => flow.sweeps_in_cents),
      withdrawals_cents: sum((flow) => flow.withdrawals_cents),
      liquid_net_cents: sum((flow) => flow.liquid_net_cents),
      total_cents: total,
      target_cents: target,
      progress_bps: target === null ? null : ratioBps(total, target),
    },
    goals,
    unpaired_transfers: unpairedTransfers(ledger, range.from, range.to),
  };
}

// ---------------------------------------------------------------------------
// Debt
// ---------------------------------------------------------------------------

export interface DebtPeriod {
  period_id: PeriodId;
  /** Purchases, fees and interest added to the debt. */
  charges_cents: Cents;
  /** Payments and refunds that reduced it. */
  paydowns_cents: Cents;
  /** `charges − paydowns`: positive means the debt grew. */
  net_change_cents: Cents;
  min_payment_met: boolean;
  /** Owed at the end of the period (or `asOf` if sooner); `null` when no pay schedule gives the period's end. */
  owed_end_cents: Cents | null;
}

export interface DebtStatus {
  debt_id: string;
  name: string;
  account_id: AccountId | null;
  /** Positive means money owed. */
  balance_owed_cents: Cents;
  interest_rate_bps: BasisPoints;
  min_payment_cents: Cents;
  periods: DebtPeriod[];
  totals: { charges_cents: Cents; paydowns_cents: Cents };
  warnings: string[];
}

export interface DebtReport {
  debts: DebtStatus[];
  total_owed_cents: Cents;
  unpaired_transfers: TransferGroup[];
}

/** Signed movements on an account per period, including the mirror of single-leg transfers naming it. */
function accountMovements(
  ledger: Ledger,
  accountId: AccountId,
  transfers: readonly TransferGroup[],
): { period: PeriodId; cents: Cents }[] {
  const movements = ledger.transactions
    .filter((transaction) => transaction.account_id === accountId)
    .map((transaction) => ({ period: transaction.budget_period, cents: transaction.amount_cents }));
  for (const group of transfers) {
    const leg = group.legs[0];
    if (group.legs.length === 1 && leg !== undefined && leg.counterparty_account_id === accountId) {
      movements.push({ period: leg.budget_period, cents: -leg.amount_cents });
    }
  }
  return movements;
}

/** The last day of `periodId`, or `asOf` when that is sooner; `null` without a pay schedule for it. */
function periodEnd(ledger: Ledger, periodId: PeriodId, asOf: IsoDate): IsoDate | null {
  try {
    const end = getPeriodBounds(periodId, ledger.settings).end;
    return end < asOf ? end : asOf;
  } catch {
    return null;
  }
}

function owedAtPeriodEnd(
  ledger: Ledger,
  accountId: AccountId | undefined,
  periodId: PeriodId,
  asOf: IsoDate,
  transfers: readonly TransferGroup[],
): Cents | null {
  if (accountId === undefined) return null;
  const end = periodEnd(ledger, periodId, asOf);
  return end === null ? null : -deriveAccountBalance(ledger, accountId, end, transfers);
}

export function debtReport(ledger: Ledger, range: PeriodRange & { asOf?: IsoDate }): DebtReport {
  const asOf = range.asOf ?? todayUtc();
  const transfers = analyseTransfers(ledger);
  const periodIds = periodRange(range.from, range.to);

  const debts = ledger.debts.map((debt): DebtStatus => {
    const warnings: string[] = [];
    const account = debt.account_id === undefined ? undefined : ledger.accounts.find((a) => a.id === debt.account_id);
    if (account === undefined) {
      warnings.push(`"${debt.name}" has no linked account, so only its opening balance is known`);
    } else if (debt.opening_balance_cents !== -account.opening_balance_cents) {
      warnings.push(
        `"${debt.name}" opens at ${debt.opening_balance_cents} cents owed but account "${account.id}" opens at ${account.opening_balance_cents}`,
      );
    }

    const movements = account === undefined ? [] : accountMovements(ledger, account.id, transfers);
    const periods = periodIds.map((period_id): DebtPeriod => {
      let charges = 0;
      let paydowns = 0;
      for (const movement of movements) {
        if (movement.period !== period_id) continue;
        if (movement.cents < 0) charges -= movement.cents;
        else paydowns += movement.cents;
      }
      return {
        period_id,
        charges_cents: charges,
        paydowns_cents: paydowns,
        net_change_cents: charges - paydowns,
        min_payment_met: paydowns >= debt.min_payment_cents,
        owed_end_cents: owedAtPeriodEnd(ledger, account?.id, period_id, asOf, transfers),
      };
    });

    return {
      debt_id: debt.id,
      name: debt.name,
      account_id: account?.id ?? null,
      balance_owed_cents:
        account === undefined ? debt.opening_balance_cents : -deriveAccountBalance(ledger, account.id, asOf, transfers),
      interest_rate_bps: debt.interest_rate_bps,
      min_payment_cents: debt.min_payment_cents,
      periods,
      totals: {
        charges_cents: periods.reduce((sum, period) => sum + period.charges_cents, 0),
        paydowns_cents: periods.reduce((sum, period) => sum + period.paydowns_cents, 0),
      },
      warnings,
    };
  });

  return {
    debts,
    total_owed_cents: debts.reduce((sum, debt) => sum + debt.balance_owed_cents, 0),
    unpaired_transfers: unpairedTransfers(ledger, range.from, range.to),
  };
}

// ---------------------------------------------------------------------------
// Debt status for one period
// ---------------------------------------------------------------------------

/**
 * `nothing_due`: the statement balance was zero or in credit. `due`: not paid in
 * full yet, before the due date. `paid_in_full`: paid by the due date, so card
 * purchases cost no interest. `short`: the due date passed without it.
 */
export type StatementState = "nothing_due" | "due" | "paid_in_full" | "short";

export interface StatementCheck {
  statement_date: IsoDate;
  due_date: IsoDate;
  /** Owed at the end of the statement date, from posted dates. */
  balance_cents: Cents;
  /** Payments and refunds posted after the statement date, up to the due date (or `asOf`). */
  paid_cents: Cents;
  remaining_cents: Cents;
  state: StatementState;
}

export interface DebtPeriodStatus {
  debt_id: string;
  name: string;
  account_id: AccountId | null;
  interest_rate_bps: BasisPoints;
  /** Owed at the end of the period, or at `asOf` while it is running. */
  owed_cents: Cents;
  credit_limit_cents: Cents | null;
  available_cents: Cents | null;
  utilisation_bps: BasisPoints | null;
  charges_cents: Cents;
  paydowns_cents: Cents;
  /** `paydowns − charges`: positive means the debt went down. */
  net_paydown_cents: Cents;
  /** The larger of the share of the statement balance and the fixed floor, never more than is owed. */
  minimum_due_cents: Cents;
  minimum_met: boolean;
  /** The latest statement on or before `asOf`; `null` without `statement_day` and `payment_due_day`. */
  statement: StatementCheck | null;
  /** Interest and finance charges billed this period. */
  interest_charged_cents: Cents;
  /** Cash advance fees this period: each marks a transaction that accrues interest from its date. */
  cash_advance_fee_count: number;
  warnings: string[];
}

export interface DebtSummary {
  period_id: PeriodId;
  debts: DebtPeriodStatus[];
  owed_cents: Cents;
  net_paydown_cents: Cents;
  paydown_target_cents: Cents | null;
  /** At this period's net paydown, the period the debts would be cleared in; `null` if they didn't go down. */
  payoff_period: PeriodId | null;
}

/** Day `day` of a month, capped to its last day. */
function dayOfMonth(year: number, month: number, day: number): IsoDate {
  return toIsoDate(year, month, Math.min(day, daysInMonth(year, month)));
}

/** The latest statement date on or before `asOf`, and the due date that goes with it. */
export function statementDates(debt: Pick<Debt, "statement_day" | "payment_due_day">, asOf: IsoDate): { statement: IsoDate; due: IsoDate } | null {
  if (debt.statement_day === undefined || debt.payment_due_day === undefined) return null;
  const today = parseIsoDate(asOf);
  let { year, month } = today;
  if (dayOfMonth(year, month, debt.statement_day) > asOf) ({ year, month } = addMonths(year, month, -1));
  const statement = dayOfMonth(year, month, debt.statement_day);
  const dueMonth = debt.payment_due_day > debt.statement_day ? { year, month } : addMonths(year, month, 1);
  return { statement, due: dayOfMonth(dueMonth.year, dueMonth.month, debt.payment_due_day) };
}

/** Dated signed movements on an account, including the mirror of single-leg transfers naming it. */
function datedMovements(ledger: Ledger, accountId: AccountId, transfers: readonly TransferGroup[]): { date: IsoDate; cents: Cents }[] {
  const movements = ledger.transactions
    .filter((transaction) => transaction.account_id === accountId)
    .map((transaction) => ({ date: transaction.posted_date, cents: transaction.amount_cents }));
  for (const group of transfers) {
    const leg = group.legs[0];
    if (group.legs.length === 1 && leg !== undefined && leg.counterparty_account_id === accountId) {
      movements.push({ date: leg.posted_date, cents: -leg.amount_cents });
    }
  }
  return movements;
}

function minimumDue(debt: Debt, balance: Cents): Cents {
  if (balance <= 0) return 0;
  const share = debt.min_payment_bps === undefined ? 0 : Math.ceil((balance * debt.min_payment_bps) / 10_000);
  return Math.min(balance, Math.max(share, debt.min_payment_cents));
}

const INTEREST_TEXT = /INTEREST|FINANCE CHARGE/;
const CASH_ADVANCE_FEE_TEXT = /CASH ADVANCE FEE/;

/** Each debt's position for one period: owed, limit, charges and payments, the latest statement, interest and minimum. */
export function debtStatus(ledger: Ledger, periodId: PeriodId, options: { asOf?: IsoDate } = {}): DebtSummary {
  const asOf = options.asOf ?? todayUtc();
  const transfers = analyseTransfers(ledger);
  const report = debtReport(ledger, { from: periodId, to: periodId, asOf });
  const end = periodEnd(ledger, periodId, asOf) ?? asOf;

  const debts = ledger.debts.map((debt, i): DebtPeriodStatus => {
    const base = report.debts[i]!;
    const movement = base.periods[0]!;
    const accountId = debt.account_id;
    const owed = accountId === undefined ? debt.opening_balance_cents : -deriveAccountBalance(ledger, accountId, end, transfers);
    const limit = debt.credit_limit_cents ?? null;

    let statement: StatementCheck | null = null;
    const dates = statementDates(debt, end);
    if (dates !== null && accountId !== undefined) {
      const balance = -deriveAccountBalance(ledger, accountId, dates.statement, transfers);
      const until = dates.due < end ? dates.due : end;
      const paid = datedMovements(ledger, accountId, transfers)
        .filter((m) => m.cents > 0 && m.date > dates.statement && m.date <= until)
        .reduce((sum, m) => sum + m.cents, 0);
      const remaining = Math.max(0, balance - paid);
      const state: StatementState =
        balance <= 0 ? "nothing_due" : remaining === 0 ? "paid_in_full" : end > dates.due ? "short" : "due";
      statement = { statement_date: dates.statement, due_date: dates.due, balance_cents: balance, paid_cents: paid, remaining_cents: remaining, state };
    }

    const minimum = minimumDue(debt, statement?.balance_cents ?? owed);
    const rows = accountId === undefined ? [] : ledger.transactions.filter((t) => t.account_id === accountId && t.budget_period === periodId);
    const text = (t: (typeof rows)[number]) => matchText({ tx_type: t.tx_type ?? "", description: t.description_raw });

    return {
      debt_id: debt.id,
      name: debt.name,
      account_id: accountId ?? null,
      interest_rate_bps: debt.interest_rate_bps,
      owed_cents: owed,
      credit_limit_cents: limit,
      available_cents: limit === null ? null : limit - owed,
      utilisation_bps: limit === null ? null : ratioBps(Math.max(0, owed), limit),
      charges_cents: movement.charges_cents,
      paydowns_cents: movement.paydowns_cents,
      net_paydown_cents: movement.paydowns_cents - movement.charges_cents,
      minimum_due_cents: minimum,
      minimum_met: (statement?.paid_cents ?? movement.paydowns_cents) >= minimum,
      statement,
      interest_charged_cents: rows.filter((t) => t.amount_cents < 0 && INTEREST_TEXT.test(text(t))).reduce((sum, t) => sum - t.amount_cents, 0),
      cash_advance_fee_count: rows.filter((t) => CASH_ADVANCE_FEE_TEXT.test(text(t))).length,
      warnings: base.warnings,
    };
  });

  const owed = debts.reduce((sum, debt) => sum + debt.owed_cents, 0);
  const net = debts.reduce((sum, debt) => sum + debt.net_paydown_cents, 0);
  const target = ledger.budget_periods.find((budget) => budget.id === periodId)?.debt_paydown_target_cents ?? null;
  let payoff: PeriodId | null = null;
  if (owed > 0 && net > 0) {
    const [year, month] = periodId.split("-").map(Number) as [number, number];
    const later = addMonths(year, month, Math.ceil(owed / net));
    payoff = toPeriodId(later.year, later.month);
  }
  return { period_id: periodId, debts, owed_cents: owed, net_paydown_cents: net, paydown_target_cents: target, payoff_period: payoff };
}

// ---------------------------------------------------------------------------
// Holdings and liquidity
// ---------------------------------------------------------------------------

export interface AccountBalance {
  account_id: AccountId;
  name: string;
  type: AccountType;
  balance_cents: Cents;
}

export interface HoldingStatus {
  holding_id: string;
  name: string;
  provider: string;
  /** Latest valuation on or before `asOf`. */
  value_cents: Cents | null;
  valued_on: IsoDate | null;
  previous_value_cents: Cents | null;
  change_cents: Cents | null;
  locked_until: IsoDate | null;
  locked: boolean;
  months_until_unlock: number | null;
  /** External holdings never count as liquid. */
  liquid: false;
}

export interface HoldingsReport {
  as_of: IsoDate;
  accounts: AccountBalance[];
  /** Cheque, notice deposit and money market balances. */
  liquid_assets_cents: Cents;
  /** Credit card balances (negative when owed). */
  card_balance_cents: Cents;
  net_liquid_cents: Cents;
  holdings: HoldingStatus[];
  /** Latest holding values; excluded from every liquid figure. */
  locked_holdings_cents: Cents;
}

export function holdingsReport(ledger: Ledger, options: { asOf?: IsoDate } = {}): HoldingsReport {
  const asOf = options.asOf ?? todayUtc();
  const transfers = analyseTransfers(ledger);
  const accounts = openAccounts(ledger).map((account) => ({
    account_id: account.id,
    name: account.name,
    type: account.type,
    balance_cents: deriveAccountBalance(ledger, account.id, asOf, transfers),
  }));
  const liquid = accounts.filter((a) => a.type !== "credit_card").reduce((sum, a) => sum + a.balance_cents, 0);
  const cards = accounts.filter((a) => a.type === "credit_card").reduce((sum, a) => sum + a.balance_cents, 0);

  const holdings = ledger.external_holdings.map((holding): HoldingStatus => {
    const valuations = holding.valuations
      .filter((valuation) => valuation.date <= asOf)
      .sort((a, b) => a.date.localeCompare(b.date));
    const latest = valuations.at(-1);
    const previous = valuations.at(-2);
    const locked = holding.locked_until !== undefined && asOf < holding.locked_until;
    return {
      holding_id: holding.id,
      name: holding.name,
      provider: holding.provider,
      value_cents: latest?.value_cents ?? null,
      valued_on: latest?.date ?? null,
      previous_value_cents: previous?.value_cents ?? null,
      change_cents: latest === undefined || previous === undefined ? null : latest.value_cents - previous.value_cents,
      locked_until: holding.locked_until ?? null,
      locked,
      months_until_unlock: locked ? monthsBetween(asOf, holding.locked_until!) : null,
      liquid: false,
    };
  });

  return {
    as_of: asOf,
    accounts,
    liquid_assets_cents: liquid,
    card_balance_cents: cards,
    net_liquid_cents: liquid + cards,
    holdings,
    locked_holdings_cents: holdings.reduce((sum, holding) => sum + (holding.value_cents ?? 0), 0),
  };
}

// ---------------------------------------------------------------------------
// Trends
// ---------------------------------------------------------------------------

/** `calendar` years run Jan–Dec; `tax` years run Mar–Feb and are named for the year they end in. */
export type TrendBasis = "calendar" | "tax";

export interface TrendFigures {
  income_cents: Cents;
  fixed_cents: Cents;
  variable_cents: Cents;
  debt_cents: Cents;
  other_cents: Cents;
  fees_cents: Cents;
  spending_cents: Cents;
  savings_cents: Cents;
  surplus_cents: Cents;
  savings_rate_bps: BasisPoints | null;
}

export interface TrendYear {
  /** `2026`; for tax years, the year it ends (Mar 2025–Feb 2026 is `2026`). */
  year: string;
  first_period: PeriodId;
  last_period: PeriodId;
  months: ({ period_id: PeriodId } & TrendFigures)[];
  totals: TrendFigures;
  /** Totals divided by the number of months with data. */
  monthly_average: TrendFigures;
}

export interface TrendReport {
  basis: TrendBasis;
  years: TrendYear[];
  unpaired_transfers: TransferGroup[];
}

/** The year a period belongs to, with the year's first and last periods. */
export function trendYear(periodId: PeriodId, basis: TrendBasis): { year: string; first: PeriodId; last: PeriodId } {
  const [year, month] = periodId.split("-").map(Number) as [number, number];
  if (basis === "calendar") return { year: String(year), first: toPeriodId(year, 1), last: toPeriodId(year, 12) };
  const ends = month >= 3 ? year + 1 : year;
  return { year: String(ends), first: toPeriodId(ends - 1, 3), last: toPeriodId(ends, 2) };
}

const SUMMED_FIGURES = [
  "income_cents",
  "fixed_cents",
  "variable_cents",
  "debt_cents",
  "other_cents",
  "fees_cents",
  "spending_cents",
  "savings_cents",
  "surplus_cents",
] as const;

function figuresFrom(values: Record<(typeof SUMMED_FIGURES)[number], Cents>): TrendFigures {
  return { ...values, savings_rate_bps: ratioBps(values.savings_cents, values.income_cents) };
}

export function trendReport(
  ledger: Ledger,
  options: { basis: TrendBasis; from?: PeriodId; to?: PeriodId },
): TrendReport {
  const transfers = analyseTransfers(ledger);
  const periods = listPeriods(ledger).filter(
    (period) => (options.from === undefined || period >= options.from) && (options.to === undefined || period <= options.to),
  );

  const years = new Map<string, TrendYear>();
  for (const periodId of periods) {
    // Trend figures don't depend on the date, so any asOf works.
    const status = getPeriodStatus(ledger, periodId, { asOf: "1995-01-01", transfers });
    const month = {
      period_id: periodId,
      ...figuresFrom({
        income_cents: status.income_cents,
        fixed_cents: status.buckets.fixed.spent_cents,
        variable_cents: status.buckets.variable.spent_cents,
        debt_cents: status.buckets.debt.spent_cents,
        other_cents: status.buckets.other.spent_cents,
        fees_cents: status.buckets.fees.spent_cents,
        spending_cents: status.spending_cents,
        savings_cents: status.savings.total_cents,
        surplus_cents: status.surplus_cents,
      }),
    };
    const { year, first, last } = trendYear(periodId, options.basis);
    let entry = years.get(year);
    if (entry === undefined) {
      entry = { year, first_period: first, last_period: last, months: [], totals: month, monthly_average: month };
      years.set(year, entry);
    }
    entry.months.push(month);
  }

  for (const entry of years.values()) {
    const totals = Object.fromEntries(
      SUMMED_FIGURES.map((key) => [key, entry.months.reduce((sum, month) => sum + month[key], 0)]),
    ) as Record<(typeof SUMMED_FIGURES)[number], Cents>;
    const averages = Object.fromEntries(
      SUMMED_FIGURES.map((key) => [key, divideRounded(totals[key], entry.months.length)]),
    ) as Record<(typeof SUMMED_FIGURES)[number], Cents>;
    entry.totals = figuresFrom(totals);
    entry.monthly_average = figuresFrom(averages);
  }

  const from = periods[0];
  const to = periods.at(-1);
  return {
    basis: options.basis,
    years: [...years.values()].sort((a, b) => a.year.localeCompare(b.year)),
    unpaired_transfers: from === undefined || to === undefined ? [] : unpairedTransfers(ledger, from, to),
  };
}
