/**
 * 58/42 spouse reconciliation:
 *
 *   Delta = User_Paid_Shared × 0.42 − Spouse_Paid_Shared × 0.50 + Brought_Forward
 *
 * Positive means your spouse owes you. Shares come from
 * `settings.reconciliation` in basis points. Solo items, fees, savings,
 * transfers and settlements stay out of the pool. Functions never change the
 * ledger they are given.
 */

import { divideRounded, transactionsInPeriod } from "./budget-engine.ts";
import { isPeriodId } from "./dates.ts";
import type { Cents, IsoTimestamp, Ledger, PeriodId, Reconciliation, Transaction } from "./types.ts";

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

/** `user × (1 − user share) − spouse × spouse-paid user share + brought forward`, rounded once. */
export function computeDelta(ledger: Ledger, totals: SharedTotals, broughtForward: Cents): Cents {
  const { user_share_bps: userShare, spouse_paid_user_share_bps: spousePaidShare } = ledger.settings.reconciliation;
  const owedToUser = totals.user_paid_shared_cents * (10_000 - userShare);
  const owedToSpouse = totals.spouse_paid_shared_cents * spousePaidShare;
  return divideRounded(owedToUser - owedToSpouse, 10_000) + broughtForward;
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

/** A draft (`open`) reconciliation for the period, with no settlements assigned. */
export function computeReconciliation(ledger: Ledger, periodId: PeriodId): Reconciliation {
  assertPeriod(periodId);
  const totals = sharedTotals(ledger, periodId);
  const forward = broughtForward(ledger, periodId);
  const delta = computeDelta(ledger, totals, forward);
  return {
    period_id: periodId,
    status: "open",
    brought_forward_cents: forward,
    ...totals,
    delta_cents: delta,
    settlement_transaction_ids: [],
    settled_cents: 0,
    carried_forward_cents: delta,
  };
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
 * settlement payments, and `carried_forward_cents = delta − settled`, which
 * the next period brings forward. Returns a new ledger.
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
    carried_forward_cents: draft.delta_cents - settledCents,
    finalized_at: options.finalizedAt ?? new Date().toISOString(),
  };

  const reconciliations = ledger.reconciliations
    .filter((reconciliation) => reconciliation.period_id !== periodId)
    .concat(snapshot)
    .sort((a, b) => a.period_id.localeCompare(b.period_id));
  return { ...ledger, reconciliations };
}
