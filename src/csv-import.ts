/**
 * Standard Bank CSV statement import: parsing, cleaning, dedupe hashing,
 * rule-based classification and transfer pairing.
 *
 * Nothing here writes to the ledger. `importStatement` returns the new
 * transactions (plus existing transfer legs it paired) for the caller to save.
 */

import { createHash } from "node:crypto";
import { daysBetween, isIsoDate } from "./dates.ts";
import { resolveTransactionPeriod } from "./pay-cycle.ts";
import type {
  AccountId,
  CategorizationRule,
  Cents,
  IsoDate,
  Ledger,
  Split,
  Transaction,
  TransactionKind,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Errors

export class ImportError extends Error {
  override name = "ImportError";
}

export class StatementFormatError extends ImportError {
  override name = "StatementFormatError";
  readonly line: number | undefined;

  constructor(message: string, line?: number) {
    super(line === undefined ? message : `Line ${line}: ${message}`);
    this.line = line;
  }
}

export class StatementBalanceError extends ImportError {
  override name = "StatementBalanceError";
  readonly expectedCloseCents: Cents;
  readonly actualCloseCents: Cents;
  /** Opening plus rows, minus the closing balance. */
  readonly gapCents: Cents;

  constructor(expectedCloseCents: Cents, actualCloseCents: Cents) {
    super(
      `Statement does not balance: opening balance plus transactions is ${formatCents(expectedCloseCents)}, ` +
        `but the closing balance is ${formatCents(actualCloseCents)}. The file may be incomplete.`,
    );
    this.expectedCloseCents = expectedCloseCents;
    this.actualCloseCents = actualCloseCents;
    this.gapCents = expectedCloseCents - actualCloseCents;
  }
}

export class AccountMismatchError extends ImportError {
  override name = "AccountMismatchError";
}

// ---------------------------------------------------------------------------
// CSV parsing

export interface CsvRow {
  /** 1-based line number where the row starts. */
  line: number;
  fields: string[];
}

/**
 * Parses CSV text: quoted fields, `""` escapes, line breaks inside quotes,
 * CRLF or LF endings, a leading byte-order mark and a missing final newline.
 * Blank lines are dropped.
 */
export function parseCsv(text: string): CsvRow[] {
  const input = text.startsWith("﻿") ? text.slice(1) : text;
  const rows: CsvRow[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let line = 1;
  let rowLine = 1;

  const endField = (): void => {
    fields.push(field);
    field = "";
    fieldStarted = false;
  };
  const endRow = (): void => {
    endField();
    if (!(fields.length === 1 && fields[0] === "")) rows.push({ line: rowLine, fields });
    fields = [];
  };

  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (char === "\n") line++;
        field += char;
      }
      continue;
    }

    if (char === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (char === ",") {
      endField();
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && input[i + 1] === "\n") i++;
      endRow();
      line++;
      rowLine = line;
    } else {
      field += char;
      fieldStarted = true;
    }
  }

  if (inQuotes) throw new StatementFormatError("unterminated quoted field", rowLine);
  if (field !== "" || fields.length > 0) endRow();
  return rows;
}

// ---------------------------------------------------------------------------
// Field parsing

const AMOUNT = /^([+-])?\s*(?:R\s*)?(\d{1,3}(?:[ ,]\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

/** Parses a signed ZAR decimal (`-1.6`, `1300`, `R1,234.50`) into integer cents without floating point. */
export function parseAmountCents(value: string): Cents {
  const match = AMOUNT.exec(value.trim());
  if (match === null) throw new RangeError(`Invalid amount "${value}"`);
  const [, sign, whole = "", fraction = ""] = match;
  const cents = Number(whole.replace(/[ ,]/g, "")) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) throw new RangeError(`Amount "${value}" is too large`);
  return sign === "-" && cents !== 0 ? -cents : cents;
}

/** Parses `YYYYMMDD`, `YYYY-MM-DD`, `YYYY/MM/DD` or `DD/MM/YYYY` into `YYYY-MM-DD`. */
export function parseStatementDate(value: string): IsoDate {
  const text = value.trim();
  let iso: string | undefined;
  let match: RegExpExecArray | null;
  if ((match = /^(\d{4})(\d{2})(\d{2})$/.exec(text)) !== null) iso = `${match[1]}-${match[2]}-${match[3]}`;
  else if ((match = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(text)) !== null) iso = `${match[1]}-${match[2]}-${match[3]}`;
  else if ((match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text)) !== null) iso = `${match[3]}-${match[2]}-${match[1]}`;
  if (iso === undefined || !isIsoDate(iso)) throw new RangeError(`Invalid date "${value}"`);
  return iso;
}

// ---------------------------------------------------------------------------
// Statements

export interface StatementRow {
  line: number;
  posted_date: IsoDate;
  /** `##` marks a bank fee on cheque statements; empty otherwise. */
  flag: string;
  amount_cents: Cents;
  tx_type: string;
  description: string;
  code: string;
}

export interface ParsedStatement {
  format: "standard_bank" | "header";
  branch?: { code: string; name: string };
  account_number?: string;
  opening_balance_cents?: Cents;
  closing_balance_cents?: Cents;
  /** Whether opening balance + every row (pending included) was checked against the closing balance. */
  balance_checked: boolean;
  /**
   * The file's own opening balance, set only when it didn't balance and the
   * opening was worked out from the closing balance instead (`trustClosing`).
   */
  stated_opening_balance_cents?: Cents;
  rows: StatementRow[];
  /** Pending card authorisations (`OUTS AUTH`). They reappear once settled, so they are not imported. */
  pending: StatementRow[];
}

/** Standard Bank metadata rows carry their marker in column 2. */
const METADATA_MARKERS = new Set(["BRANCH", "ACC-NO", "OPEN", "CLOSE"]);
const HIST_MIN_FIELDS = 7;
const PENDING = /^OUTS AUTH\b/i;

export interface ParseStatementOptions {
  /**
   * When opening + rows doesn't equal the closing balance, work the opening out
   * as the closing balance less every row instead of rejecting the file. Card
   * exports that start mid-cycle can overstate their opening balance.
   */
  trustClosing?: boolean;
}

/**
 * Parses a statement. Standard Bank exports (`HIST` rows, with metadata rows
 * marked in column 2) are read by position; anything else falls back to
 * finding columns by header name.
 */
export function parseStatement(text: string, options: ParseStatementOptions = {}): ParsedStatement {
  const rows = parseCsv(text);
  const isStandardBank = rows.some(
    ({ fields }) => fields[0]?.trim() === "HIST" || METADATA_MARKERS.has(fields[2]?.trim() ?? ""),
  );
  const statement = isStandardBank ? parseStandardBank(rows, options) : parseWithHeader(rows);
  if (statement.rows.length + statement.pending.length === 0) {
    throw new StatementFormatError("statement contains no transactions");
  }
  return statement;
}

function parseStandardBank(rows: CsvRow[], options: ParseStatementOptions): ParsedStatement {
  const statement: ParsedStatement = { format: "standard_bank", balance_checked: false, rows: [], pending: [] };

  for (const { line, fields } of rows) {
    const cell = (index: number): string => fields[index]?.trim() ?? "";
    const at = <T>(parse: () => T): T => {
      try {
        return parse();
      } catch (error) {
        throw new StatementFormatError(error instanceof Error ? error.message : String(error), line);
      }
    };

    if (cell(0) === "HIST") {
      if (fields.length < HIST_MIN_FIELDS) {
        throw new StatementFormatError(`HIST row has ${fields.length} columns, expected at least ${HIST_MIN_FIELDS}`, line);
      }
      const row: StatementRow = {
        line,
        posted_date: at(() => parseStatementDate(cell(1))),
        flag: cell(2),
        amount_cents: at(() => parseAmountCents(cell(3))),
        tx_type: cell(4),
        description: cell(5),
        code: cell(6),
      };
      (PENDING.test(row.tx_type) || PENDING.test(row.description) ? statement.pending : statement.rows).push(row);
      continue;
    }

    switch (cell(2)) {
      case "BRANCH":
        statement.branch = { code: cell(1), name: cell(5) };
        break;
      case "ACC-NO":
        statement.account_number = cell(1);
        break;
      case "OPEN":
        statement.opening_balance_cents = at(() => parseAmountCents(cell(3)));
        break;
      case "CLOSE":
        statement.closing_balance_cents = at(() => parseAmountCents(cell(3)));
        break;
      default:
        throw new StatementFormatError(`unrecognised row "${fields.join(",")}"`, line);
    }
  }

  const { opening_balance_cents: open, closing_balance_cents: close } = statement;
  if (open !== undefined && close !== undefined) {
    const movement = [...statement.rows, ...statement.pending].reduce((sum, row) => sum + row.amount_cents, 0);
    if (open + movement === close) {
      statement.balance_checked = true;
    } else if (options.trustClosing === true) {
      statement.stated_opening_balance_cents = open;
      statement.opening_balance_cents = close - movement;
    } else {
      throw new StatementBalanceError(open + movement, close);
    }
  }
  return statement;
}

const HEADER_ALIASES = {
  date: ["date", "transaction date", "posting date", "posted date"],
  amount: ["amount"],
  debit: ["debit", "debits"],
  credit: ["credit", "credits"],
  description: ["description", "details", "narrative"],
  tx_type: ["type", "transaction type"],
  code: ["code", "reference"],
} as const;

type HeaderColumn = keyof typeof HEADER_ALIASES;

function parseWithHeader(rows: CsvRow[]): ParsedStatement {
  const headerIndex = rows.findIndex(({ fields }) => {
    const columns = findColumns(fields);
    return columns.date !== undefined && columns.description !== undefined &&
      (columns.amount !== undefined || columns.debit !== undefined || columns.credit !== undefined);
  });
  if (headerIndex === -1) {
    throw new StatementFormatError(
      "not a Standard Bank HIST export, and no header row with date, description and amount columns was found",
    );
  }

  const columns = findColumns((rows[headerIndex] as CsvRow).fields);
  const statement: ParsedStatement = { format: "header", balance_checked: false, rows: [], pending: [] };

  for (const { line, fields } of rows.slice(headerIndex + 1)) {
    const cell = (column: HeaderColumn): string => {
      const index = columns[column];
      return index === undefined ? "" : (fields[index]?.trim() ?? "");
    };
    try {
      let amount: Cents;
      if (columns.amount !== undefined) {
        amount = parseAmountCents(cell("amount"));
      } else {
        const credit = cell("credit") === "" ? 0 : Math.abs(parseAmountCents(cell("credit")));
        const debit = cell("debit") === "" ? 0 : Math.abs(parseAmountCents(cell("debit")));
        amount = credit - debit;
      }
      const row: StatementRow = {
        line,
        posted_date: parseStatementDate(cell("date")),
        flag: "",
        amount_cents: amount,
        tx_type: cell("tx_type"),
        description: cell("description"),
        code: cell("code"),
      };
      (PENDING.test(row.tx_type) || PENDING.test(row.description) ? statement.pending : statement.rows).push(row);
    } catch (error) {
      throw new StatementFormatError(error instanceof Error ? error.message : String(error), line);
    }
  }
  return statement;
}

function findColumns(fields: readonly string[]): Partial<Record<HeaderColumn, number>> {
  const normalized = fields.map((field) => field.trim().toLowerCase());
  const columns: Partial<Record<HeaderColumn, number>> = {};
  for (const [column, aliases] of Object.entries(HEADER_ALIASES) as [HeaderColumn, readonly string[]][]) {
    const index = normalized.findIndex((name) => aliases.includes(name));
    if (index !== -1) columns[column] = index;
  }
  return columns;
}

// ---------------------------------------------------------------------------
// Descriptions, dates and hashes

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Text used for rule matching: drops embedded timestamps (`2026-11-03T10:22:33`,
 * `19H39`, `08:31`), masked account numbers (`*****2222`, `1234*2222`) and the
 * `'+` spreadsheet-escape before `#`, then collapses spaces and upper-cases.
 */
export function cleanDescription(text: string): string {
  return normalizeWhitespace(
    text
      .replace(/'\+?(?=#)/g, "")
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?/g, " ")
      .replace(/\b\d+\*\d+\b/g, " ")
      .replace(/\*+\d+/g, " ")
      .replace(/\b\d{1,2}[H:]\d{2}\b/gi, " "),
  ).toUpperCase();
}

/** The text rules match against: type and description, cleaned (once if they are identical). */
export function matchText(row: Pick<StatementRow, "tx_type" | "description">): string {
  const type = normalizeWhitespace(row.tx_type);
  const description = normalizeWhitespace(row.description);
  return cleanDescription(type === description ? type : `${type} ${description}`);
}

/**
 * The actual transaction date embedded in a description (ATM withdrawals carry
 * `YYYY-MM-DDTHH:MM:SS`). Ignored when it is not a real date or is after posting.
 */
export function extractTransactionDate(description: string, postedDate: IsoDate): IsoDate | undefined {
  const match = /(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}/.exec(description);
  if (match === null) return undefined;
  const date = match[1] as string;
  return isIsoDate(date) && date <= postedDate ? date : undefined;
}

/**
 * SHA-256 over the row's identifying fields. The description is only
 * whitespace-normalized, so embedded dates and times keep different
 * transactions apart. Fields are JSON-encoded so their boundaries cannot blur.
 */
export function computeDedupeHash(row: Pick<StatementRow, "posted_date" | "flag" | "amount_cents" | "tx_type" | "description" | "code">): string {
  const input = JSON.stringify([
    row.posted_date,
    row.flag,
    row.amount_cents,
    normalizeWhitespace(row.tx_type),
    normalizeWhitespace(row.description),
    row.code,
  ]);
  return createHash("sha256").update(input).digest("hex");
}

// ---------------------------------------------------------------------------
// Classification

export interface Classification {
  kind: TransactionKind;
  category?: string;
  split?: Split;
  /** Transfers only. */
  counterparty_account_id?: AccountId;
}

const CARD_FEE = /^'?\+?#/;
const BANK_FEES_CATEGORY = "bank_fees";

/**
 * Classifies a row: the built-in fee rule first (`##` flag, or a card fee type
 * starting with `#`), then the ledger's rules in order. Rules match their text
 * anywhere in the cleaned type and description, ignoring case, and may be
 * limited to money in or out. Returns undefined when nothing matches.
 */
export function classifyRow(
  row: Pick<StatementRow, "flag" | "amount_cents" | "tx_type" | "description">,
  rules: readonly CategorizationRule[],
): Classification | undefined {
  if (row.flag === "##" || CARD_FEE.test(row.tx_type)) {
    return { kind: "fee", category: BANK_FEES_CATEGORY };
  }

  const text = matchText(row);
  const direction = row.amount_cents < 0 ? "out" : "in";
  for (const rule of rules) {
    if (rule.direction !== undefined && rule.direction !== direction) continue;
    const needle = cleanDescription(rule.match);
    if (needle === "" || !text.includes(needle)) continue;
    return {
      kind: rule.kind,
      ...(rule.category !== undefined && { category: rule.category }),
      ...(rule.split !== undefined && { split: rule.split }),
      ...(rule.counterparty_account_id !== undefined && { counterparty_account_id: rule.counterparty_account_id }),
    };
  }
  return undefined;
}

/**
 * The account on the other side of a transfer, from the first masked account
 * number (`*****4444`) whose last 4 digits belong to a different registered account.
 */
export function findCounterpartyAccount(
  description: string,
  ownAccountId: AccountId,
  accounts: Ledger["accounts"],
): AccountId | undefined {
  for (const [, digits] of description.matchAll(/\*+(\d{4,})/g)) {
    const suffix = (digits as string).slice(-4);
    const account = accounts.find((candidate) => candidate.number_suffix === suffix);
    if (account !== undefined && account.id !== ownAccountId) return account.id;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Import

/** A statement row as presented to callbacks and summaries. */
export interface ImportRow extends StatementRow {
  transaction_date?: IsoDate;
  match_text: string;
  dedupe_hash: string;
  dedupe_occurrence: number;
}

export interface DuplicateContext {
  /** The earlier identical row in this statement. */
  previous: ImportRow;
}

export interface ImportOptions {
  accountId: AccountId;
  /**
   * Called for rows no rule matches. Return a classification, or "skip" to
   * leave the row out. Without it, unmatched rows are listed in the summary.
   */
  classifyUnmatched?: (row: ImportRow) => Promise<Classification | "skip"> | Classification | "skip";
  /**
   * Called for a new row identical to an earlier one in the same statement
   * (occurrence 2 or more). Return true to keep it. Without it, repeats are kept.
   */
  confirmDuplicate?: (row: ImportRow, context: DuplicateContext) => Promise<boolean> | boolean;
  /** Import a statement that doesn't balance, taking its opening from the closing balance. */
  trustClosing?: boolean;
}

export interface ImportSummary {
  account_id: AccountId;
  format: ParsedStatement["format"];
  account_number?: string;
  opening_balance_cents?: Cents;
  closing_balance_cents?: Cents;
  balance_checked: boolean;
  /** The file's own opening balance, when the opening was worked out from the closing balance instead. */
  stated_opening_balance_cents?: Cents;
  /** Earliest and latest posted dates of the statement's settled rows. */
  first_posted_date?: IsoDate;
  last_posted_date?: IsoDate;
  /** Settled rows in the statement (excludes pending). */
  rows: number;
  imported: number;
  already_imported: number;
  pending_skipped: { count: number; total_cents: Cents };
  duplicates_kept: ImportRow[];
  duplicates_skipped: ImportRow[];
  /** Rows no rule matched, with no callback to classify them. Not imported. */
  unclassified: ImportRow[];
  /** Rows the classify callback chose to skip. */
  skipped: ImportRow[];
  transfers_paired: number;
  transfers_unpaired: number;
}

export interface ImportResult {
  transactions: Transaction[];
  /** Existing ledger transactions changed by this import (transfer legs that were paired). */
  updated_transactions: Transaction[];
  summary: ImportSummary;
}

function postedDateRange(rows: readonly StatementRow[]): Pick<ImportSummary, "first_posted_date" | "last_posted_date"> {
  if (rows.length === 0) return {};
  const dates = rows.map((row) => row.posted_date).sort();
  return { first_posted_date: dates[0]!, last_posted_date: dates.at(-1)! };
}

/** Transfer legs within this many days of each other (either way) can pair. */
export const TRANSFER_PAIR_WINDOW_DAYS = 3;

/**
 * Imports a statement into new ledger transactions without modifying the ledger.
 *
 * Rows already in the ledger (same hash and occurrence) are skipped silently,
 * repeats within the statement go to `confirmDuplicate`, unmatched rows go to
 * `classifyUnmatched`, transfers pair with an opposite leg within 3 days, and
 * each transaction gets its budget period from the pay schedules.
 */
export async function importStatement(text: string, ledger: Ledger, options: ImportOptions): Promise<ImportResult> {
  const { accountId } = options;
  const account = ledger.accounts.find((candidate) => candidate.id === accountId);
  if (account === undefined) throw new AccountMismatchError(`Account "${accountId}" is not registered in the ledger`);

  const statement = parseStatement(text, { trustClosing: options.trustClosing === true });
  if (
    account.number_suffix !== undefined &&
    statement.account_number !== undefined &&
    !statement.account_number.endsWith(account.number_suffix)
  ) {
    throw new AccountMismatchError(
      `Statement is for an account ending ${statement.account_number.slice(-4)}, ` +
        `but "${accountId}" ends ${account.number_suffix}`,
    );
  }

  const categoryIds = new Set(ledger.categories.map((category) => category.id));
  const existingKeys = new Set(
    ledger.transactions
      .filter((transaction) => transaction.dedupe_hash !== undefined)
      .map((transaction) => `${transaction.dedupe_hash}#${transaction.dedupe_occurrence}`),
  );

  const summary: ImportSummary = {
    account_id: accountId,
    format: statement.format,
    ...(statement.account_number !== undefined && { account_number: statement.account_number }),
    ...(statement.opening_balance_cents !== undefined && { opening_balance_cents: statement.opening_balance_cents }),
    ...(statement.closing_balance_cents !== undefined && { closing_balance_cents: statement.closing_balance_cents }),
    balance_checked: statement.balance_checked,
    ...(statement.stated_opening_balance_cents !== undefined && {
      stated_opening_balance_cents: statement.stated_opening_balance_cents,
    }),
    ...postedDateRange(statement.rows),
    rows: statement.rows.length,
    imported: 0,
    already_imported: 0,
    pending_skipped: {
      count: statement.pending.length,
      total_cents: statement.pending.reduce((sum, row) => sum + row.amount_cents, 0),
    },
    duplicates_kept: [],
    duplicates_skipped: [],
    unclassified: [],
    skipped: [],
    transfers_paired: 0,
    transfers_unpaired: 0,
  };

  const occurrences = new Map<string, ImportRow[]>();
  const transactions: Transaction[] = [];

  for (const row of statement.rows) {
    const dedupeHash = computeDedupeHash(row);
    const earlier = occurrences.get(dedupeHash) ?? [];
    const transactionDate = extractTransactionDate(row.description, row.posted_date);
    const importRow: ImportRow = {
      ...row,
      ...(transactionDate !== undefined && { transaction_date: transactionDate }),
      match_text: matchText(row),
      dedupe_hash: dedupeHash,
      dedupe_occurrence: earlier.length + 1,
    };
    occurrences.set(dedupeHash, [...earlier, importRow]);

    if (existingKeys.has(`${dedupeHash}#${importRow.dedupe_occurrence}`)) {
      summary.already_imported++;
      continue;
    }

    const previous = earlier.at(-1);
    if (previous !== undefined) {
      const keep = options.confirmDuplicate === undefined ? true : await options.confirmDuplicate(importRow, { previous });
      if (!keep) {
        summary.duplicates_skipped.push(importRow);
        continue;
      }
      summary.duplicates_kept.push(importRow);
    }

    let classification: Classification | "skip" | undefined = classifyRow(row, ledger.settings.categorization_rules);
    if (classification === undefined) {
      if (options.classifyUnmatched === undefined) {
        summary.unclassified.push(importRow);
        continue;
      }
      classification = await options.classifyUnmatched(importRow);
    }
    if (classification === "skip") {
      summary.skipped.push(importRow);
      continue;
    }
    checkClassification(classification, categoryIds, importRow);

    const counterparty =
      classification.kind === "transfer"
        ? (classification.counterparty_account_id ?? findCounterpartyAccount(row.description, accountId, ledger.accounts))
        : undefined;
    if (counterparty === accountId) {
      throw new StatementFormatError(`transfer counterparty "${counterparty}" is the statement's own account`, row.line);
    }

    const id = `sb-${dedupeHash.slice(0, 16)}-${importRow.dedupe_occurrence}`;
    transactions.push({
      id,
      account_id: accountId,
      posted_date: row.posted_date,
      ...(transactionDate !== undefined && { transaction_date: transactionDate }),
      amount_cents: row.amount_cents,
      description_raw: row.description === "" ? row.tx_type || "(no description)" : row.description,
      kind: classification.kind,
      ...(classification.category !== undefined && { category: classification.category }),
      ...(classification.split !== undefined && { split: classification.split }),
      budget_period: resolveTransactionPeriod(
        { posted_date: row.posted_date, ...(transactionDate !== undefined && { transaction_date: transactionDate }) },
        ledger.settings,
      ),
      source: "csv",
      ...(row.flag !== "" && { flag: row.flag }),
      tx_type: row.tx_type,
      code: row.code,
      ...(classification.kind === "transfer" && { transfer_group_id: `tg-${id}` }),
      ...(counterparty !== undefined && { counterparty_account_id: counterparty }),
      dedupe_hash: dedupeHash,
      dedupe_occurrence: importRow.dedupe_occurrence,
    });
  }

  const updated = pairTransfers(transactions, ledger.transactions);
  for (const transaction of transactions) {
    if (transaction.kind !== "transfer") continue;
    const paired =
      transactions.some((other) => other !== transaction && other.transfer_group_id === transaction.transfer_group_id) ||
      updated.some((other) => other.transfer_group_id === transaction.transfer_group_id);
    if (paired) summary.transfers_paired++;
    else summary.transfers_unpaired++;
  }

  summary.imported = transactions.length;
  return { transactions, updated_transactions: updated, summary };
}

function checkClassification(classification: Classification, categoryIds: ReadonlySet<string>, row: ImportRow): void {
  const problem = (message: string): never => {
    throw new StatementFormatError(`invalid classification: ${message}`, row.line);
  };
  const { kind, category, split, counterparty_account_id: counterparty } = classification;
  const needsCategory = kind === "income" || kind === "expense" || kind === "savings" || kind === "fee";
  if (needsCategory && category === undefined) problem(`a ${kind} needs a category`);
  if (category !== undefined && !categoryIds.has(category)) problem(`unknown category "${category}"`);
  if (kind === "expense" && split === undefined) problem("an expense needs a split (solo or shared)");
  if (kind !== "expense" && split !== undefined) problem("only expenses have a split");
  if (kind !== "transfer" && counterparty !== undefined) problem("only transfers have a counterparty account");
}

/**
 * Pairs each new unpaired transfer leg with an opposite leg in another account
 * within the pairing window: first among existing single-leg ledger transfers,
 * then among this import's earlier legs. Pairing shares the transfer group id
 * and fills in each leg's counterparty. Mutates `incoming`; returns the existing
 * transactions it changed, as copies.
 */
function pairTransfers(incoming: Transaction[], existing: readonly Transaction[]): Transaction[] {
  const groupSizes = new Map<string, number>();
  for (const transaction of existing) {
    if (transaction.transfer_group_id === undefined) continue;
    groupSizes.set(transaction.transfer_group_id, (groupSizes.get(transaction.transfer_group_id) ?? 0) + 1);
  }

  const open: { transaction: Transaction; existing: boolean }[] = existing
    .filter((transaction) => transaction.kind === "transfer" && groupSizes.get(transaction.transfer_group_id ?? "") === 1)
    .map((transaction) => ({ transaction: { ...transaction }, existing: true }));
  const updated = new Map<string, Transaction>();

  for (const leg of incoming) {
    if (leg.kind !== "transfer") continue;
    let best: { transaction: Transaction; existing: boolean; distance: number } | undefined;
    for (const candidate of open) {
      const other = candidate.transaction;
      if (!canPair(leg, other)) continue;
      const distance = Math.abs(daysBetween(leg.posted_date, other.posted_date));
      if (best === undefined || distance < best.distance) best = { ...candidate, distance };
    }

    if (best === undefined) {
      open.push({ transaction: leg, existing: false });
      continue;
    }

    const other = best.transaction;
    leg.transfer_group_id = other.transfer_group_id as string;
    leg.counterparty_account_id = other.account_id;
    other.counterparty_account_id = leg.account_id;
    open.splice(open.findIndex((candidate) => candidate.transaction === other), 1);
    if (best.existing) updated.set(other.id, other);
  }
  return [...updated.values()];
}

function canPair(a: Transaction, b: Transaction): boolean {
  if (a.account_id === b.account_id || a.amount_cents !== -b.amount_cents || a.amount_cents === 0) return false;
  if (Math.abs(daysBetween(a.posted_date, b.posted_date)) > TRANSFER_PAIR_WINDOW_DAYS) return false;
  if (a.counterparty_account_id !== undefined && a.counterparty_account_id !== b.account_id) return false;
  if (b.counterparty_account_id !== undefined && b.counterparty_account_id !== a.account_id) return false;
  return true;
}

function formatCents(cents: Cents): string {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  return `${sign}R${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}
