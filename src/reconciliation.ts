/**
 * 58/42 spouse reconciliation:
 *
 *   Delta = User_Paid_Shared × 0.42 − Spouse_Paid_Shared × 0.50 + Brought_Forward
 *
 * Positive means your spouse owes you. Shares come from
 * `settings.reconciliation` in basis points. Solo items, fees, savings,
 * transfers and settlements stay out of the pool. Functions never change the
 * ledger they are given.
 *
 * Optional rounding (`settings.reconciliation`): `user_part_round_down_cents`
 * rounds your spouse's part of each category you paid down to a multiple
 * before adding them up, and `settlement_round_down_cents` rounds the delta
 * down to the amount due, writing off the remainder instead of carrying it.
 */

import { applyBps, divideRounded, transactionsInPeriod } from "./budget-engine.ts";
import { isPeriodId } from "./dates.ts";
import type { Cents, IsoTimestamp, Ledger, PeriodId, Reconciliation, ReconciliationLine, Transaction } from "./types.ts";

export class ReconciliationError extends Error {
  override name = "ReconciliationError";
  readonly periodId: PeriodId;

  constructor(periodId: PeriodId, message: string) {
    super(message);
    this.periodId = periodId;
  }
}

export class ReconciliationAlreadySettledError extends ReconciliationError {
  override name = "ReconciliationAlreadySettledError";

  constructor(periodId: PeriodId) {
    super(periodId, `The reconciliation for ${periodId} is already settled`);
  }
}

/** Finalizing would break the carry-forward chain. */
export class ReconciliationOrderError extends ReconciliationError {
  override name = "ReconciliationOrderError";
  readonly blockingPeriods: PeriodId[];

  constructor(periodId: PeriodId, blockingPeriods: PeriodId[], message: string) {
    super(periodId, message);
    this.blockingPeriods = blockingPeriods;
  }
}

export class SettlementAssignmentError extends ReconciliationError {
  override name = "SettlementAssignmentError";
  readonly transactionId: string;

  constructor(periodId: PeriodId, transactionId: string, message: string) {
    super(periodId, message);
    this.transactionId = transactionId;
  }
}

export interface SharedTotals {
  /** Net shared expenses you paid (refunds subtract). */
  user_paid_shared_cents: Cents;
  /** Shared costs your spouse paid upfront. */
  spouse_paid_shared_cents: Cents;
}

export function sharedTotals(ledger: Ledger, periodId: PeriodId): SharedTotals {
  const userPaid = transactionsInPeriod(ledger, periodId)
    .filter((transaction) => transaction.kind === "expense" && transaction.split === "shared")
    .reduce((sum, transaction) => sum - transaction.amount_cents, 0);
  const spousePaid = ledger.spouse_expenses
    .filter((expense) => expense.budget_period === periodId)
    .reduce((sum, expense) => sum + expense.amount_cents, 0);
  return { user_paid_shared_cents: userPaid, spouse_paid_shared_cents: spousePaid };
}

/**
 * `user × (1 − user share) − spouse × spouse-paid user share + brought forward`,
 * rounded once. This is the unrounded rule; `computeReconciliation` applies
 * the optional rounding settings.
 */
export function computeDelta(ledger: Ledger, totals: SharedTotals, broughtForward: Cents): Cents {
  const { user_share_bps: userShare, spouse_paid_user_share_bps: spousePaidShare } = ledger.settings.reconciliation;
  const owedToUser = totals.user_paid_shared_cents * (10_000 - userShare);
  const owedToSpouse = totals.spouse_paid_shared_cents * spousePaidShare;
  return divideRounded(owedToUser - owedToSpouse, 10_000) + broughtForward;
}

/**
 * `numerator / denominator` truncated toward zero to a multiple of `multiple`,
 * using integer arithmetic only.
 */
export function roundDownToMultiple(numerator: number, denominator: number, multiple: number): number {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator === 0 || !(multiple > 0)) {
    throw new RangeError(`Cannot round ${numerator} / ${denominator} to a multiple of ${multiple}`);
  }
  const sign = Math.sign(numerator) * Math.sign(denominator);
  const n = Math.abs(numerator);
  const unit = Math.abs(denominator) * multiple;
  let steps = Math.floor(n / unit);
  if ((steps + 1) * unit <= n) steps += 1;
  if (steps * unit > n) steps -= 1;
  return sign * steps * multiple || 0;
}

/** Shared costs you paid in the period, by category, largest first. Parts are not filled in. */
export function sharedCostsByCategory(ledger: Ledger, periodId: PeriodId): { category: string; paid_cents: Cents }[] {
  const byCategory = new Map<string, Cents>();
  for (const transaction of transactionsInPeriod(ledger, periodId)) {
    if (transaction.kind !== "expense" || transaction.split !== "shared") continue;
    const category = transaction.category ?? "uncategorised";
    byCategory.set(category, (byCategory.get(category) ?? 0) - transaction.amount_cents);
  }
  return [...byCategory]
    .map(([category, paid]) => ({ category, paid_cents: paid }))
    .sort((a, b) => b.paid_cents - a.paid_cents || a.category.localeCompare(b.category));
}

/** The amount due: the delta rounded toward zero to `settlement_round_down_cents`, or the delta itself. */
export function amountDue(ledger: Ledger, delta: Cents): Cents {
  const multiple = ledger.settings.reconciliation.settlement_round_down_cents;
  return multiple === undefined ? delta : roundDownToMultiple(delta, 1, multiple);
}

function latestSettledBefore(ledger: Ledger, periodId: PeriodId): Reconciliation | undefined {
  return ledger.reconciliations
    .filter((reconciliation) => reconciliation.status === "settled" && reconciliation.period_id < periodId)
    .sort((a, b) => b.period_id.localeCompare(a.period_id))[0];
}

/** The balance a period opens with: the last settled period's carry-forward, or zero. */
export function broughtForward(ledger: Ledger, periodId: PeriodId): Cents {
  return latestSettledBefore(ledger, periodId)?.carried_forward_cents ?? 0;
}

function assertPeriod(periodId: PeriodId): void {
  if (!isPeriodId(periodId)) throw new RangeError(`Invalid budget period "${periodId}", expected YYYY-MM`);
}

/**
 * A draft (`open`) reconciliation for the period, with no settlements
 * assigned. `carried_forward_cents` is what would carry if nothing were paid:
 * the amount due, so a written-off remainder never carries.
 */
export function computeReconciliation(ledger: Ledger, periodId: PeriodId): Reconciliation {
  assertPeriod(periodId);
  const settings = ledger.settings.reconciliation;
  const spouseShare = 10_000 - settings.user_share_bps;
  const roundTo = settings.user_part_round_down_cents;
  const totals = sharedTotals(ledger, periodId);
  const forward = broughtForward(ledger, periodId);
  const lines: ReconciliationLine[] = sharedCostsByCategory(ledger, periodId).map((line) => ({
    ...line,
    part_cents:
      roundTo === undefined
        ? applyBps(line.paid_cents, spouseShare)
        : roundDownToMultiple(line.paid_cents * spouseShare, 10_000, roundTo),
  }));
  const spousePart = applyBps(totals.spouse_paid_shared_cents, settings.spouse_paid_user_share_bps);
  const userPart =
    roundTo === undefined
      ? applyBps(totals.user_paid_shared_cents, spouseShare)
      : lines.reduce((sum, line) => sum + line.part_cents, 0);
  const delta = roundTo === undefined ? computeDelta(ledger, totals, forward) : userPart - spousePart + forward;
  const due = amountDue(ledger, delta);
  return {
    period_id: periodId,
    status: "open",
    brought_forward_cents: forward,
    ...totals,
    delta_cents: delta,
    settlement_transaction_ids: [],
    settled_cents: 0,
    carried_forward_cents: due,
    user_part_lines: lines,
    user_part_cents: userPart,
    spouse_part_cents: spousePart,
    due_cents: due,
    written_off_cents: delta - due,
  };
}

/**
 * Unassigned settlement payments in the period that make up the amount due:
 * a single payment of exactly that amount, else all of the period's payments
 * when they add up to it. Empty when nothing fits or nothing is due.
 */
export function suggestSettlements(ledger: Ledger, reconciliation: Reconciliation): Transaction[] {
  const due = reconciliation.due_cents ?? reconciliation.delta_cents;
  if (due === 0) return [];
  const inPeriod = listUnassignedSettlements(ledger).filter((transaction) => transaction.budget_period === reconciliation.period_id);
  const exact = inPeriod.find((transaction) => transaction.amount_cents === due);
  if (exact !== undefined) return [exact];
  const total = inPeriod.reduce((sum, transaction) => sum + transaction.amount_cents, 0);
  return inPeriod.length > 1 && total === due ? inPeriod : [];
}

/** Settlement transactions not yet linked to any reconciliation, oldest first. */
export function listUnassignedSettlements(ledger: Ledger): Transaction[] {
  const assigned = new Set(ledger.reconciliations.flatMap((reconciliation) => reconciliation.settlement_transaction_ids));
  return ledger.transactions
    .filter((transaction) => transaction.kind === "settlement" && !assigned.has(transaction.id))
    .sort((a, b) => a.posted_date.localeCompare(b.posted_date) || a.id.localeCompare(b.id));
}

/** Periods with shared activity, in order. */
export function periodsWithSharedActivity(ledger: Ledger): PeriodId[] {
  const periods = new Set<PeriodId>();
  for (const transaction of ledger.transactions) {
    if (transaction.kind === "expense" && transaction.split === "shared") periods.add(transaction.budget_period);
  }
  for (const expense of ledger.spouse_expenses) periods.add(expense.budget_period);
  return [...periods].sort();
}

export interface FinalizeOptions {
  /** Settlement payments for this period: incoming from your spouse, or outgoing to them. */
  settlementTransactionIds: readonly string[];
  /** Defaults to now. */
  finalizedAt?: IsoTimestamp;
}

/**
 * Settles a period: stores the snapshot with `status: settled`, the chosen
 * settlement payments, and `carried_forward_cents = due − settled` (the due
 * amount is the delta unless settlement rounding is on), which the next
 * period brings forward. Returns a new ledger.
 *
 * Periods must be settled in order: every earlier period with shared activity
 * needs a settled reconciliation, and no later period may be settled already.
 */
export function finalizeReconciliation(ledger: Ledger, periodId: PeriodId, options: FinalizeOptions): Ledger {
  assertPeriod(periodId);
  const existing = ledger.reconciliations.find((reconciliation) => reconciliation.period_id === periodId);
  if (existing?.status === "settled") throw new ReconciliationAlreadySettledError(periodId);

  const settled = new Set(
    ledger.reconciliations.filter((reconciliation) => reconciliation.status === "settled").map((r) => r.period_id),
  );
  const later = [...settled].filter((period) => period > periodId).sort();
  if (later.length > 0) {
    throw new ReconciliationOrderError(
      periodId,
      later,
      `Cannot settle ${periodId} after later periods (${later.join(", ")}) are settled`,
    );
  }
  const lastSettled = latestSettledBefore(ledger, periodId)?.period_id ?? "";
  const unsettled = periodsWithSharedActivity(ledger).filter(
    (period) => period < periodId && period > lastSettled && !settled.has(period),
  );
  if (unsettled.length > 0) {
    throw new ReconciliationOrderError(
      periodId,
      unsettled,
      `Settle ${unsettled.join(", ")} before ${periodId}, so its balance carries forward`,
    );
  }

  const unassigned = new Set(listUnassignedSettlements(ledger).map((transaction) => transaction.id));
  const transactionsById = new Map(ledger.transactions.map((transaction) => [transaction.id, transaction]));
  const chosen = new Set<string>();
  let settledCents = 0;
  for (const id of options.settlementTransactionIds) {
    const transaction = transactionsById.get(id);
    if (transaction === undefined) throw new SettlementAssignmentError(periodId, id, `Unknown transaction "${id}"`);
    if (transaction.kind !== "settlement") {
      throw new SettlementAssignmentError(periodId, id, `Transaction "${id}" is not a settlement (kind ${transaction.kind})`);
    }
    if (chosen.has(id)) throw new SettlementAssignmentError(periodId, id, `Transaction "${id}" is listed twice`);
    if (!unassigned.has(id)) {
      throw new SettlementAssignmentError(periodId, id, `Transaction "${id}" already settles another period`);
    }
    chosen.add(id);
    settledCents += transaction.amount_cents;
  }

  const draft = computeReconciliation(ledger, periodId);
  const snapshot: Reconciliation = {
    ...draft,
    status: "settled",
    settlement_transaction_ids: [...chosen],
    settled_cents: settledCents,
    carried_forward_cents: (draft.due_cents ?? draft.delta_cents) - settledCents,
    finalized_at: options.finalizedAt ?? new Date().toISOString(),
  };

  const reconciliations = ledger.reconciliations
    .filter((reconciliation) => reconciliation.period_id !== periodId)
    .concat(snapshot)
    .sort((a, b) => a.period_id.localeCompare(b.period_id));
  return { ...ledger, reconciliations };
}
