import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { compileSchema, type SchemaValidator, type ValidationIssue } from "./schema-validator.ts";
import type { Account, Category, IsoDate, Ledger } from "./types.ts";

export type { ValidationIssue } from "./schema-validator.ts";

export const SCHEMA_URL = new URL("../schemas/budget-ledger.schema.json", import.meta.url);

export class LedgerError extends Error {
  override name = "LedgerError";
}

export class LedgerNotFoundError extends LedgerError {
  override name = "LedgerNotFoundError";
  readonly filePath: string;

  constructor(filePath: string) {
    super(`Ledger not found: ${filePath}`);
    this.filePath = filePath;
  }
}

export class LedgerParseError extends LedgerError {
  override name = "LedgerParseError";
  readonly filePath: string;

  constructor(filePath: string, cause: unknown) {
    super(`Ledger is not valid JSON: ${filePath}`, { cause });
    this.filePath = filePath;
  }
}

export class LedgerValidationError extends LedgerError {
  override name = "LedgerValidationError";
  readonly issues: ValidationIssue[];

  constructor(issues: ValidationIssue[], filePath?: string) {
    const shown = issues.slice(0, 5).map((issue) => `  ${issue.path || "/"}: ${issue.message}`);
    const more = issues.length > shown.length ? [`  …and ${issues.length - shown.length} more`] : [];
    const where = filePath === undefined ? "" : ` in ${filePath}`;
    super([`Ledger failed validation${where}:`, ...shown, ...more].join("\n"));
    this.issues = issues;
  }
}

export type LedgerValidationResult = { ok: true; ledger: Ledger } | { ok: false; issues: ValidationIssue[] };

export interface CreateLedgerOptions {
  /** Opening date applied to every account. */
  openingDate: IsoDate;
}

const DEFAULT_ACCOUNTS: readonly Omit<Account, "opening_balance_cents" | "opening_date">[] = [
  { id: "cheque", name: "Cheque account", type: "cheque", status: "active", counts_toward_savings: false },
  { id: "credit_card", name: "Credit card", type: "credit_card", status: "active", counts_toward_savings: false },
  { id: "virtual_card", name: "Virtual card", type: "credit_card", status: "dormant", counts_toward_savings: false },
  { id: "notice_education", name: "Notice deposit (education)", type: "notice_deposit", status: "active", counts_toward_savings: true },
  { id: "mm_home", name: "Money market (home improvement)", type: "money_market", status: "active", counts_toward_savings: true },
  { id: "mm_general", name: "Money market (general)", type: "money_market", status: "active", counts_toward_savings: true },
];

const DEFAULT_CATEGORIES: readonly Category[] = [
  { id: "salary", name: "Salary", pillar: "income" },
  { id: "solo_fixed", name: "Solo fixed (streaming, subscriptions, fibre)", pillar: "fixed" },
  { id: "shared_fixed", name: "Shared fixed", pillar: "fixed" },
  { id: "groceries", name: "Groceries", pillar: "variable" },
  { id: "petrol", name: "Petrol", pillar: "variable" },
  { id: "parking", name: "Parking", pillar: "variable" },
  { id: "bank_fees", name: "Bank fees", pillar: "fixed" },
  { id: "retirement", name: "Retirement contributions", pillar: "savings" },
  { id: "savings_sweep", name: "Savings sweeps", pillar: "savings" },
  { id: "credit_card_debt", name: "Credit card debt", pillar: "debt" },
];

/** Builds a new, empty ledger that passes validation. */
export function createLedger(options: CreateLedgerOptions): Ledger {
  return {
    schema_version: 1,
    currency: "ZAR",
    settings: {
      reconciliation: { user_share_bps: 5800, spouse_paid_user_share_bps: 5000 },
      pay_schedules: [],
      categorization_rules: [],
    },
    accounts: DEFAULT_ACCOUNTS.map((account) => ({
      ...account,
      opening_balance_cents: 0,
      opening_date: options.openingDate,
    })),
    categories: DEFAULT_CATEGORIES.map((category) => ({ ...category })),
    budget_periods: [],
    transactions: [],
    spouse_expenses: [],
    reconciliations: [],
    savings_goals: [],
    debts: [],
    external_holdings: [],
  };
}

let schemaValidator: Promise<SchemaValidator> | undefined;

function getSchemaValidator(): Promise<SchemaValidator> {
  schemaValidator ??= readFile(SCHEMA_URL, "utf8").then((text) => compileSchema(JSON.parse(text)));
  return schemaValidator;
}

/** Validates against the JSON schema, then against the cross-record rules the schema cannot express. */
export async function validateLedger(data: unknown): Promise<LedgerValidationResult> {
  const validator = await getSchemaValidator();
  const schemaIssues = validator.validate(data);
  if (schemaIssues.length > 0) return { ok: false, issues: schemaIssues };

  const ledger = data as Ledger;
  const issues = checkLedgerRules(ledger);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, ledger };
}

/** Reads, parses and validates a ledger file. */
export async function loadLedger(filePath: string): Promise<Ledger> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") throw new LedgerNotFoundError(filePath);
    throw error;
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new LedgerParseError(filePath, error);
  }

  const result = await validateLedger(data);
  if (!result.ok) throw new LedgerValidationError(result.issues, filePath);
  return result.ledger;
}

/**
 * Validates, then atomically replaces the ledger file: write a temp file in the
 * same directory, fsync it, rename it over the target, then fsync the directory.
 * An invalid ledger is never written, and a failed write leaves the old file intact.
 */
export async function saveLedger(filePath: string, ledger: Ledger): Promise<void> {
  const result = await validateLedger(ledger);
  if (!result.ok) throw new LedgerValidationError(result.issues, filePath);

  const target = path.resolve(filePath);
  const directory = path.dirname(target);
  const tempPath = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
  const contents = `${JSON.stringify(ledger, null, 2)}\n`;

  try {
    const handle = await open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, target);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }

  await syncDirectory(directory);
}

/** Makes the rename durable. Not every platform can fsync a directory, so failures are ignored. */
async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best effort only.
  }
}

/** Rules JSON Schema cannot express: uniqueness, references and transfer pairing. */
export function checkLedgerRules(ledger: Ledger): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const fail = (path: string, message: string): void => {
    issues.push({ path, message });
  };

  const checkUnique = <T>(items: readonly T[], collection: string, key: keyof T & string): Set<unknown> => {
    const seen = new Set<unknown>();
    items.forEach((item, i) => {
      const value = item[key];
      if (seen.has(value)) fail(`/${collection}/${i}/${key}`, `duplicate ${key} ${JSON.stringify(value)}`);
      seen.add(value);
    });
    return seen;
  };

  const accountIds = checkUnique(ledger.accounts, "accounts", "id");
  const suffixes = new Set<string>();
  ledger.accounts.forEach((account, i) => {
    if (account.number_suffix === undefined) return;
    if (suffixes.has(account.number_suffix)) {
      fail(`/accounts/${i}/number_suffix`, `duplicate number suffix "${account.number_suffix}"`);
    }
    suffixes.add(account.number_suffix);
  });
  const categoryIds = checkUnique(ledger.categories, "categories", "id");
  checkUnique(ledger.budget_periods, "budget_periods", "id");
  checkUnique(ledger.transactions, "transactions", "id");
  checkUnique(ledger.spouse_expenses, "spouse_expenses", "id");
  checkUnique(ledger.reconciliations, "reconciliations", "period_id");
  checkUnique(ledger.savings_goals, "savings_goals", "id");
  checkUnique(ledger.debts, "debts", "id");
  checkUnique(ledger.external_holdings, "external_holdings", "id");

  const checkCategory = (at: string, category: string | undefined): void => {
    if (category !== undefined && !categoryIds.has(category)) fail(at, `unknown category "${category}"`);
  };
  const checkAccount = (at: string, accountId: string | undefined): void => {
    if (accountId !== undefined && !accountIds.has(accountId)) fail(at, `account "${accountId}" is not registered`);
  };

  ledger.settings.categorization_rules.forEach((rule, i) => {
    checkCategory(`/settings/categorization_rules/${i}/category`, rule.category);
    checkAccount(`/settings/categorization_rules/${i}/counterparty_account_id`, rule.counterparty_account_id);
  });

  const schedules = ledger.settings.pay_schedules.map((schedule, index) => ({ schedule, index }));
  for (const { schedule, index } of schedules) {
    if (schedule.effective_until !== undefined && schedule.effective_until < schedule.effective_from) {
      fail(`/settings/pay_schedules/${index}/effective_until`, "must not be before effective_from");
    }
    const months = new Set<number>();
    (schedule.month_overrides ?? []).forEach((override, i) => {
      if (months.has(override.month)) {
        fail(`/settings/pay_schedules/${index}/month_overrides/${i}/month`, `duplicate override for month ${override.month}`);
      }
      months.add(override.month);
    });
  }
  schedules.sort((a, b) => a.schedule.effective_from.localeCompare(b.schedule.effective_from));
  for (let i = 1; i < schedules.length; i++) {
    const previous = schedules[i - 1]!;
    const current = schedules[i]!;
    const previousEnd = previous.schedule.effective_until;
    if (previousEnd === undefined || previousEnd >= current.schedule.effective_from) {
      fail(
        `/settings/pay_schedules/${current.index}/effective_from`,
        `overlaps pay schedule "${previous.schedule.source}" (each date must belong to one schedule)`,
      );
    }
  }

  const holidays = new Set<string>();
  (ledger.settings.extra_public_holidays ?? []).forEach((holiday, i) => {
    if (holidays.has(holiday)) fail(`/settings/extra_public_holidays/${i}`, `duplicate holiday ${holiday}`);
    holidays.add(holiday);
  });
  ledger.budget_periods.forEach((period, i) => {
    for (const category of Object.keys(period.category_limits)) {
      checkCategory(`/budget_periods/${i}/category_limits/${category}`, category);
    }
  });
  ledger.spouse_expenses.forEach((expense, i) => checkCategory(`/spouse_expenses/${i}/category`, expense.category));
  ledger.savings_goals.forEach((goal, i) => checkAccount(`/savings_goals/${i}/account_id`, goal.account_id));
  ledger.debts.forEach((debt, i) => checkAccount(`/debts/${i}/account_id`, debt.account_id));

  const transfers = new Map<string, number[]>();
  const dedupeKeys = new Set<string>();
  ledger.transactions.forEach((transaction, i) => {
    checkAccount(`/transactions/${i}/account_id`, transaction.account_id);
    checkCategory(`/transactions/${i}/category`, transaction.category);
    checkAccount(`/transactions/${i}/counterparty_account_id`, transaction.counterparty_account_id);
    if (transaction.counterparty_account_id === transaction.account_id) {
      fail(`/transactions/${i}/counterparty_account_id`, "must differ from the transaction's own account");
    }

    if (transaction.transfer_group_id !== undefined) {
      const members = transfers.get(transaction.transfer_group_id) ?? [];
      members.push(i);
      transfers.set(transaction.transfer_group_id, members);
    }

    if (transaction.dedupe_hash !== undefined) {
      const key = `${transaction.dedupe_hash}#${transaction.dedupe_occurrence}`;
      if (dedupeKeys.has(key)) {
        fail(`/transactions/${i}/dedupe_occurrence`, `duplicate dedupe hash and occurrence ${transaction.dedupe_occurrence}`);
      }
      dedupeKeys.add(key);
    }
  });

  for (const [groupId, members] of transfers) {
    const at = `/transactions/${members[0]}/transfer_group_id`;
    // A single leg is allowed: the other account's statement may not be imported yet.
    if (members.length === 1) continue;
    const [first, second] = members.map((i) => ledger.transactions[i]);
    if (members.length !== 2 || first === undefined || second === undefined) {
      fail(at, `transfer group "${groupId}" must have 1 or 2 transactions, found ${members.length}`);
      continue;
    }
    if (first.account_id === second.account_id) {
      fail(at, `transfer group "${groupId}" must move money between two different accounts`);
    }
    if (Math.sign(first.amount_cents) * Math.sign(second.amount_cents) !== -1) {
      fail(at, `transfer group "${groupId}" must have one outflow and one inflow`);
    } else if (first.amount_cents + second.amount_cents !== 0) {
      fail(at, `transfer group "${groupId}" outflow and inflow must be equal in size`);
    }
    members.forEach((index, leg) => {
      const self = leg === 0 ? first : second;
      const other = leg === 0 ? second : first;
      if (self.counterparty_account_id !== undefined && self.counterparty_account_id !== other.account_id) {
        fail(
          `/transactions/${index}/counterparty_account_id`,
          `names "${self.counterparty_account_id}" but the paired leg is in "${other.account_id}"`,
        );
      }
    });
  }

  const transactionsById = new Map(ledger.transactions.map((transaction) => [transaction.id, transaction]));
  ledger.reconciliations.forEach((reconciliation, i) => {
    reconciliation.settlement_transaction_ids.forEach((id, j) => {
      const at = `/reconciliations/${i}/settlement_transaction_ids/${j}`;
      const transaction = transactionsById.get(id);
      if (transaction === undefined) fail(at, `unknown transaction "${id}"`);
      else if (transaction.kind !== "settlement") fail(at, `transaction "${id}" is a ${transaction.kind}, not a settlement`);
    });
  });

  return issues;
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
