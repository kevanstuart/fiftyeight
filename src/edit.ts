/**
 * Editing and removing transactions after they are stored.
 *
 * Imported rows keep what the bank recorded (date, amount, text and dedupe
 * hash); only their classification, period and notes change. Hand-added rows
 * can change everything. The sign of an amount never changes: money in stays
 * in, so an incoming payment reclassified as an expense becomes a refund.
 *
 * Settled reconciliations are snapshots, so edits that would change one are
 * refused: shared expenses in a settled period (before or after the edit), and
 * settlements a reconciliation already uses.
 */

import { matchText, cleanDescription } from "./csv-import.ts";
import { resolveTransactionPeriod } from "./pay-cycle.ts";
import { formatCents } from "./ui.ts";
import type {
  AccountId,
  CategorizationRule,
  Cents,
  IsoDate,
  Ledger,
  PeriodId,
  Split,
  Transaction,
  TransactionKind,
} from "./types.ts";

/** Kinds that need a category; expenses also need a split. */
export const KINDS_WITH_CATEGORY: readonly TransactionKind[] = ["income", "expense", "savings", "fee"];

export interface TransactionChanges {
  kind?: TransactionKind;
  category?: string;
  split?: Split;
  /** A period, or `auto` to go back to the period the date resolves to. */
  period?: PeriodId | "auto";
  /** `null` clears the notes. */
  notes?: string | null;
  /** Transfers only; `null` clears it. */
  counterparty?: AccountId | null;
  /** Hand-added rows only: the size of the amount; its sign is kept. */
  amount_cents?: Cents;
  /** Hand-added rows only: the posted date (the period follows it unless `period` is given). */
  date?: IsoDate;
  /** Hand-added rows only. */
  description?: string;
}

/**
 * An edit that can't be made. `usage` marks a request that doesn't fit the row
 * (a flag the kind doesn't take, a missing category); otherwise the ledger or a
 * settled reconciliation forbids it.
 */
export class EditError extends Error {
  override name = "EditError";
  readonly usage: boolean;
  constructor(message: string, options: { usage?: boolean } = {}) {
    super(message);
    this.usage = options.usage ?? false;
  }
}

const usageError = (message: string) => new EditError(message, { usage: true });

export interface EditResult {
  ledger: Ledger;
  /** One line per changed row, e.g. `sb-…: category groceries → eating_out`. */
  changes: string[];
  /** Rows that already had every requested value. */
  unchanged: string[];
}

/** The fields an edit to `transaction` still needs (for prompting), given the new kind. */
export function missingFields(transaction: Transaction, changes: TransactionChanges): ("category" | "split")[] {
  const kind = changes.kind ?? transaction.kind;
  const missing: ("category" | "split")[] = [];
  const keepsCategory = KINDS_WITH_CATEGORY.includes(transaction.kind) && transaction.category !== undefined;
  if (KINDS_WITH_CATEGORY.includes(kind) && changes.category === undefined && !keepsCategory) missing.push("category");
  if (kind === "expense" && changes.split === undefined && transaction.split === undefined) missing.push("split");
  return missing;
}

function describe(transaction: Transaction): string {
  const text = matchText({ tx_type: transaction.tx_type ?? "", description: transaction.description_raw });
  return `${transaction.id} (${transaction.posted_date}, ${text})`;
}

function settledPeriods(ledger: Ledger): Set<PeriodId> {
  return new Set(ledger.reconciliations.filter((r) => r.status === "settled").map((r) => r.period_id));
}

function assignedSettlements(ledger: Ledger): Map<string, PeriodId> {
  const assigned = new Map<string, PeriodId>();
  for (const reconciliation of ledger.reconciliations) {
    for (const id of reconciliation.settlement_transaction_ids) assigned.set(id, reconciliation.period_id);
  }
  return assigned;
}

const isShared = (transaction: Transaction) => transaction.kind === "expense" && transaction.split === "shared";

/** What a reconciliation reads from a row. */
const reconciliationInputs = (transaction: Transaction) =>
  JSON.stringify([transaction.kind, transaction.split, transaction.category, transaction.amount_cents, transaction.budget_period]);

/** Applies `changes` to every row in `ids`, returning a new ledger. Never mutates `ledger`. */
export function editTransactions(ledger: Ledger, ids: readonly string[], changes: TransactionChanges): EditResult {
  const updated = structuredClone(ledger);
  const settled = settledPeriods(ledger);
  const assigned = assignedSettlements(ledger);
  const result: EditResult = { ledger: updated, changes: [], unchanged: [] };

  for (const id of new Set(ids)) {
    const index = updated.transactions.findIndex((transaction) => transaction.id === id);
    if (index === -1) throw new EditError(`No transaction with id "${id}"`);
    const before = updated.transactions[index]!;
    const after = applyChanges(updated, before, changes);

    const assignedTo = assigned.get(id);
    if (assignedTo !== undefined && (after.kind !== before.kind || after.amount_cents !== before.amount_cents)) {
      throw new EditError(`${describe(before)} is a settlement in the ${assignedTo} reconciliation; its kind and amount can't change`);
    }
    if (reconciliationInputs(before) !== reconciliationInputs(after)) {
      for (const [row, period] of [
        [before, before.budget_period],
        [after, after.budget_period],
      ] as const) {
        if (isShared(row) && settled.has(period)) {
          throw new EditError(
            `${describe(before)} would change the settled ${period} reconciliation (a shared expense there can't change kind, split, category, amount or period)`,
          );
        }
      }
    }

    const diff = describeDiff(before, after);
    if (diff.length === 0) {
      result.unchanged.push(id);
      continue;
    }
    updated.transactions[index] = after;
    result.changes.push(`Edit ${describe(before)}: ${diff.join(", ")}`);
  }
  return result;
}

function applyChanges(ledger: Ledger, before: Transaction, changes: TransactionChanges): Transaction {
  const after: Transaction = structuredClone(before);
  const manual = before.source === "manual";
  const where = describe(before);

  if (!manual) {
    for (const [field, flag] of [
      ["amount_cents", "--amount"],
      ["date", "--date"],
      ["description", "--description"],
    ] as const) {
      if (changes[field] !== undefined) {
        throw usageError(`${where} was imported; ${flag} only applies to rows added by hand`);
      }
    }
  }

  const kind = changes.kind ?? before.kind;
  after.kind = kind;

  // Category: required for some kinds, not allowed on the rest.
  if (KINDS_WITH_CATEGORY.includes(kind)) {
    const category = changes.category ?? (KINDS_WITH_CATEGORY.includes(before.kind) ? before.category : undefined);
    if (category === undefined) throw usageError(`${where}: a ${kind} needs --category`);
    after.category = category;
  } else {
    if (changes.category !== undefined) throw usageError(`${where}: a ${kind} has no category`);
    delete after.category;
  }

  // Split: expenses only.
  if (kind === "expense") {
    const split = changes.split ?? before.split;
    if (split === undefined) throw usageError(`${where}: an expense needs --split`);
    after.split = split;
  } else {
    if (changes.split !== undefined) throw usageError(`${where}: only expenses have a split`);
    delete after.split;
  }

  // Transfers: start a one-sided group, or leave one only when unpaired.
  const legs =
    before.transfer_group_id === undefined
      ? 1
      : ledger.transactions.filter((transaction) => transaction.transfer_group_id === before.transfer_group_id).length;
  if (kind === "transfer") {
    if (before.kind !== "transfer") after.transfer_group_id = `tg-${before.id}`;
    if (changes.counterparty !== undefined) {
      if (legs > 1) throw new EditError(`${where} is paired with the other account's row; its counterparty is that account`);
      if (changes.counterparty === null) delete after.counterparty_account_id;
      else if (changes.counterparty === before.account_id) throw usageError(`${where}: a transfer can't go to its own account`);
      else after.counterparty_account_id = changes.counterparty;
    }
  } else {
    if (changes.counterparty !== undefined) throw usageError(`${where}: only transfers have a counterparty`);
    if (before.kind === "transfer" && legs > 1) {
      throw new EditError(`${where} is paired with a row in another account; it has to stay a transfer`);
    }
    delete after.transfer_group_id;
    delete after.counterparty_account_id;
  }

  // Hand-added rows only.
  if (changes.amount_cents !== undefined) {
    if (kind === "transfer" && legs > 1) throw new EditError(`${where} is paired; both sides must keep the same amount`);
    after.amount_cents = Math.sign(before.amount_cents || -1) * changes.amount_cents;
  }
  if (changes.description !== undefined) after.description_raw = changes.description;
  if (changes.date !== undefined) {
    after.posted_date = changes.date;
    delete after.transaction_date;
  }

  // Period: explicit, `auto`, or following a new date.
  if (changes.period === "auto" || (changes.period === undefined && changes.date !== undefined)) {
    after.budget_period = resolveTransactionPeriod(after, ledger.settings);
  } else if (changes.period !== undefined) {
    after.budget_period = changes.period;
  }

  if (changes.notes === null) delete after.notes;
  else if (changes.notes !== undefined) after.notes = changes.notes;
  return after;
}

const DIFF_FIELDS: readonly [keyof Transaction, string][] = [
  ["kind", "kind"],
  ["category", "category"],
  ["split", "split"],
  ["counterparty_account_id", "counterparty"],
  ["amount_cents", "amount"],
  ["posted_date", "date"],
  ["description_raw", "description"],
  ["budget_period", "period"],
  ["notes", "notes"],
];

function describeDiff(before: Transaction, after: Transaction): string[] {
  const show = (value: unknown) => (value === undefined ? "none" : typeof value === "number" ? formatCents(value) : String(value));
  return DIFF_FIELDS.filter(([field]) => before[field] !== after[field]).map(
    ([field, label]) => `${label} ${show(before[field])} → ${show(after[field])}`,
  );
}

/** Rule matching as imports do it: the rule's direction, and its cleaned text inside the row's. */
function ruleMatches(rule: Pick<CategorizationRule, "match" | "direction">, transaction: Transaction): boolean {
  const direction = transaction.amount_cents < 0 ? "out" : "in";
  if (rule.direction !== undefined && rule.direction !== direction) return false;
  const needle = cleanDescription(rule.match);
  return needle !== "" && matchText({ tx_type: transaction.tx_type ?? "", description: transaction.description_raw }).includes(needle);
}

/**
 * Saves `transaction`'s classification as a rule matching `match`, placed just
 * above the first existing rule that matches the row (usually the one that
 * misclassified it), or last. Returns the new rule's 1-based position.
 */
export function saveRuleFor(ledger: Ledger, transaction: Transaction, match: string): number {
  const rule: CategorizationRule = {
    match,
    kind: transaction.kind,
    direction: transaction.amount_cents < 0 ? "out" : "in",
    ...(transaction.category !== undefined && { category: transaction.category }),
    ...(transaction.split !== undefined && { split: transaction.split }),
    ...(transaction.counterparty_account_id !== undefined && { counterparty_account_id: transaction.counterparty_account_id }),
  };
  if (!ruleMatches(rule, transaction)) {
    throw new EditError(`"${match}" doesn't match ${describe(transaction)}, so the rule would never apply to it`);
  }
  const rules = ledger.settings.categorization_rules;
  const first = rules.findIndex((existing) => ruleMatches(existing, transaction));
  const at = first === -1 ? rules.length : first;
  rules.splice(at, 0, rule);
  return at + 1;
}

/** Removes hand-added rows, returning a new ledger and one line per row. Never mutates `ledger`. */
export function removeTransactions(ledger: Ledger, ids: readonly string[]): { ledger: Ledger; changes: string[] } {
  const updated = structuredClone(ledger);
  const settled = settledPeriods(ledger);
  const assigned = assignedSettlements(ledger);
  const changes: string[] = [];
  for (const id of new Set(ids)) {
    const transaction = updated.transactions.find((candidate) => candidate.id === id);
    if (transaction === undefined) throw new EditError(`No transaction with id "${id}"`);
    if (transaction.source !== "manual") {
      throw new EditError(`${describe(transaction)} was imported; the next import of that statement would add it back. Edit it instead`);
    }
    const assignedTo = assigned.get(id);
    if (assignedTo !== undefined) throw new EditError(`${describe(transaction)} is a settlement in the ${assignedTo} reconciliation`);
    if (isShared(transaction) && settled.has(transaction.budget_period)) {
      throw new EditError(`${describe(transaction)} is a shared expense in the settled ${transaction.budget_period} reconciliation`);
    }
    updated.transactions = updated.transactions.filter((candidate) => candidate.id !== id);
    changes.push(`Remove ${describe(transaction)}, ${formatCents(transaction.amount_cents)}`);
  }
  return { ledger: updated, changes };
}
