#!/usr/bin/env node
/**
 * The `fiftyeight` command line. `main()` takes its input and output through
 * `CliIo`, so tests can run every command in-process.
 */

import { randomBytes } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  analyseTransfers,
  checkStatementBalance,
  divideRounded,
  findPeriodMismatches,
  findTransactions,
  getPeriodStatus,
  setAccountOpening,
} from "./budget-engine.ts";
import { classifyRow, cleanDescription, importStatement, parseAmountCents, StatementBalanceError } from "./csv-import.ts";
import type { Classification, ImportOptions, ImportSummary } from "./csv-import.ts";
import { addMonths, isIsoDate, isPeriodId, toIsoDate, toPeriodId } from "./dates.ts";
import { EditError, editTransactions, missingFields, removeTransactions, saveRuleFor } from "./edit.ts";
import type { TransactionChanges } from "./edit.ts";
import { createLedger, LedgerNotFoundError, LedgerValidationError, loadLedger, saveLedger, validateLedger } from "./ledger.ts";
import { PayScheduleGapError, resolveBudgetPeriod, resolveTransactionPeriod } from "./pay-cycle.ts";
import {
  computeReconciliation,
  finalizeReconciliation,
  listUnassignedSettlements,
  periodsWithSharedActivity,
  ReconciliationAlreadySettledError,
  suggestSettlements,
} from "./reconciliation.ts";
import { debtReport, debtStatus, holdingsReport, trendReport } from "./reporting.ts";
import type { StatementBalanceCheck, TransferGroup } from "./budget-engine.ts";
import {
  ACCOUNT_IDS,
  ACCOUNT_STATUSES,
  DIRECTIONS,
  PILLARS,
  SPLITS,
  TRANSACTION_KINDS,
} from "./types.ts";
import type {
  AccountId,
  CategorizationRule,
  Cents,
  IsoDate,
  Ledger,
  PeriodId,
  Pillar,
  SpouseExpense,
  Transaction,
  TransactionKind,
} from "./types.ts";
import {
  createStyle,
  createTerminalPrompter,
  describeRow,
  formatCents,
  formatRand,
  formatDate,
  formatRate,
  formatMonthOverrides,
  renderBalanceCheck,
  renderConfig,
  renderDebts,
  renderDebtTrend,
  renderHoldings,
  renderImportSummary,
  renderReconciliation,
  renderRules,
  renderSettlementChoices,
  renderWhatsApp,
  renderStatus,
  renderTransactions,
  renderTrends,
  renderUnpairedTransfers,
} from "./ui.ts";
import type { Choice, Prompter, Style } from "./ui.ts";

/** Bad arguments; exits with code 2. */
export class UsageError extends Error {
  override name = "UsageError";
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  now(): Date;
  /** Whether stdin is a terminal a person can answer prompts on. */
  interactive: boolean;
  /** Whether stdout is a terminal that shows colour. */
  color: boolean;
  /** Called once, the first time a prompt is needed. */
  createPrompter(): Prompter;
}

export function processIo(): CliIo {
  return {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
    env: process.env,
    cwd: process.cwd(),
    now: () => new Date(),
    interactive: process.stdin.isTTY === true,
    color: process.stdout.isTTY === true,
    // Prompts go to stderr so `--json` output on stdout stays clean.
    createPrompter: () => createTerminalPrompter(process.stdin, process.stderr),
  };
}

// ---------------------------------------------------------------------------
// Help

const HELP = `Usage: fiftyeight <command> [options]

Personal budgeting, 58/42 spouse reconciliation and Standard Bank CSV imports.

Commands:
  init                         Create a new ledger
  status [period]              Budget status for a period (default: the current one)
  reconcile [period]           58/42 reconciliation; --settle to finalize
  import <file> --account <id> Import a Standard Bank CSV statement
  add <kind>                   Add a transaction, spouse expense or valuation
  transactions                 List transactions, newest first, with filters
  edit <id>...                 Change a transaction's kind, category, split, period or notes
  remove <id>...               Remove transactions you added by hand
  trends [year]                Calendar and Mar–Feb year trends, balances and holdings
  config [section]             Show or change settings
  help [command]               Help for a command

Global options:
  --ledger <path>      Ledger file (default: $FIFTYEIGHT_LEDGER, then ./budget-ledger.json)
  --period <YYYY-MM>   Budget period
  --json               Machine-readable output
  --dry-run            Show changes without saving
  -y, --yes            Don't prompt; save without asking
  --no-color           Plain output (also NO_COLOR)
  -h, --help           Help
  -v, --version        Version`;

const COMMAND_HELP: Record<string, string> = {
  init: `Usage: fiftyeight init [--opening-date YYYY-MM-DD]

Creates the ledger with the default accounts and categories. Refuses to
overwrite an existing file. Next: add pay schedules with "config schedule add".`,
  status: `Usage: fiftyeight status [period] [--json]

Shows income, spending by pillar against limits (your share and cash paid),
variable burn rate and daily allowance, savings progress, surplus and
unpaired transfers. Defaults to the period today falls in.`,
  reconcile: `Usage: fiftyeight reconcile [period] [--settle] [--settlement <id>]... [--no-payment] [--whatsapp]

Shows the 58/42 reconciliation and unassigned settlement payments. Defaults
to the earliest period with shared costs that isn't settled.

  --settle             Finalize the period; the unpaid balance carries forward
  --settlement <id>    A settlement payment for this period (repeatable)
  --no-payment         Settle with no payment, carrying the whole amount due
  --whatsapp           Print only plain text to paste into a chat: your
                       spouse's part of each category, TOTAL and DIFF (the
                       amount due), e.g. fiftyeight reconcile --whatsapp | pbcopy

With rounding set (fiftyeight config reconciliation), your spouse's part of
each category is rounded down before adding up, and the amount due is the
delta rounded down; the rest is written off rather than carried forward.`,
  import: `Usage: fiftyeight import <file> --account <id> [--dry-run] [--yes] [--trust-closing]

Imports a Standard Bank CSV. Interactively asks how to classify rows no rule
matches (and offers to save a rule) and whether to keep same-day repeats.
Without a terminal or with --yes, unmatched rows are reported and repeats kept.

On an account's first import it offers to take the statement's opening
balance (unattended only while the opening is still R0.00), and for a statement
older than the opening it offers to move the opening back. Afterwards it checks
the ledger balance against the statement's closing balance.

A statement whose opening balance plus rows doesn't equal its closing balance
is rejected. In a terminal you can choose to import it using the closing
balance (the opening is worked back from it); --trust-closing does the same
without asking. Card exports that start mid-cycle can need this.`,
  add: `Usage: fiftyeight add <kind> [options]

Kinds: expense, income, savings, fee, transfer, settlement, spouse-expense, valuation

  --amount <R>         Positive amount, e.g. 1234.50 (the kind sets the sign)
  --date <YYYY-MM-DD>  Default: today
  --account <id>       Default: cheque
  --category <id>      Required for expense, income, savings, fee, spouse-expense
  --split solo|shared  Required for expense
  --description <text>
  --counterparty <id>  Transfer: the other account
  --direction in|out   Transfer: money into or out of --account (default out)
  --refund             Expense: money back (reduces spending)
  --outgoing           Settlement: a payment you made to your spouse
  --my-share           Spouse expense: --amount is your share; the full amount
                       your spouse paid is worked out and stored
  --period <YYYY-MM>   Override the budget period
  --notes <text>

  add valuation <holding> --value <R> [--date YYYY-MM-DD]`,
  transactions: `Usage: fiftyeight transactions [--account <id>] [--period <YYYY-MM>] [--category <id>]
                               [--kind <kind>] [--split solo|shared] [--search <text>] [-n <count>] [--json]

Lists transactions newest first (by posted date). Filters combine. Without
--period it shows the newest 20; with --period, every row in that period.
The footer counts and totals every match. Rows added by hand are marked
(manual): a later import of the same row adds it again.

  --account <id>       Only this account
  --period <YYYY-MM>   Only this budget period
  --category <id>      Only this category
  --kind <kind>        income, expense, savings, transfer, settlement or fee
  --split solo|shared  Only solo or shared expenses
  --search <text>      Text in the type, description or notes (ignoring case)
  -n, --last <count>   Show at most this many (the newest)

  e.g. fiftyeight transactions --account cheque -n 5
       fiftyeight transactions --category eating_out --period 2027-01`,
  edit: `Usage: fiftyeight edit <id>... [--kind <kind>] [--category <id>] [--split solo|shared]
                            [--period <YYYY-MM>|auto] [--notes <text>|none] [--counterparty <id>|none]
                            [--amount <R>] [--date <YYYY-MM-DD>] [--description <text>] [--save-rule <match>]

Changes one or more transactions (ids from "fiftyeight transactions"). The sign
of an amount never changes, so money in reclassified as an expense is a refund.
Changing the kind drops fields the new kind doesn't have and needs any it does
(asked for in a terminal).

  --period auto        Go back to the period the date falls in
  --counterparty <id>  Transfers only: the other account
  --amount, --date, --description
                       Rows added by hand only; imported rows keep what the
                       bank recorded
  --save-rule <match>  Save the new classification as a rule (one id only),
                       placed above the first rule that matches the row

Shared expenses in a settled period, and settlements a reconciliation uses,
can't change in ways that would alter the settled reconciliation. Changes to
an open period's reconciliation are listed before saving.`,
  remove: `Usage: fiftyeight remove <id>...

Removes transactions you added by hand, e.g. before importing a statement that
has the same row. Imported rows can't be removed (the next import would add
them back); edit them instead.`,
  trends: `Usage: fiftyeight trends [year] [--json]

Month-by-month figures for the calendar year and the Mar–Feb year ending in
[year] (default: this calendar year and the Mar–Feb year containing today),
account balances, external holdings and unpaired
transfers.`,
  config: `Usage: fiftyeight config [section] ...

  config [show]
  config rule [list]
  config rule add --match <text> --kind <kind> [--category] [--split] [--direction] [--counterparty]
  config rule remove <n>
  config rule move <n> <to>
  config account <id> [--suffix 1234|none] [--savings yes|no] [--status active|dormant|closed] [--name <text>]
                       [--opening-balance <R>] [--opening-date <date>]
  config schedule add --source <text> --payday-day <1-31> --from <date> [--until <date>] [--month-override <month>=<day>]...
  config schedule end <n> --until <date>
  config schedule override <n> <month>=<day>|<month>=none
  config budget <period> [--copy-from <period>] [--income <R>] [--target <R>] [--paydown <R>|none]
                         [--limit <category>=<R>|none]...
  config debt [list]
  config debt add <id> --name <text> --account <id> --rate <percent> [--credit-limit <R>]
                       [--min-percent <percent>] [--min-payment <R>] [--statement-day <1-31>] [--due-day <1-31>]
  config debt <id> [--name] [--rate] [--credit-limit <R>|none] [--min-percent <percent>|none] [--min-payment <R>]
                   [--statement-day <1-31>|none] [--due-day <1-31>|none]
  config category add <id> --name <text> --pillar <pillar>
  config holiday add <date>
  config reconciliation [--round-share <R>|none] [--round-settlement <R>|none]

A debt's amount owed comes from its linked account. --min-percent is the
minimum payment as a share of the statement balance; --min-payment is a fixed
minimum (the floor when both are set). With --statement-day and --due-day
(31 = last day of the month), status checks whether each statement was paid in
full by its due date. --paydown sets how much a period should reduce what your
debts owe (paid in minus charged).

--round-share 1 rounds your spouse's part of each category of shared costs
you paid down to whole rands; --round-settlement 1000 rounds the amount due
down to R1,000 and writes off the rest instead of carrying it forward.

A month override pays on a different day in that month every year, e.g.
--month-override 12=18 for an early December payroll (still moved back to the
preceding business day).

An opening balance is signed as the statement shows it (negative when the card
is owed); write a negative one as --opening-balance=-1234.50. Changing an
account's opening also updates the opening of any debt linked to it.`,
};

// ---------------------------------------------------------------------------
// Arguments

const OPTIONS = {
  ledger: { type: "string" },
  period: { type: "string" },
  json: { type: "boolean" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  "no-color": { type: "boolean" },
  account: { type: "string" },
  settle: { type: "boolean" },
  settlement: { type: "string", multiple: true },
  "no-payment": { type: "boolean" },
  amount: { type: "string" },
  date: { type: "string" },
  category: { type: "string" },
  split: { type: "string" },
  description: { type: "string" },
  counterparty: { type: "string" },
  direction: { type: "string" },
  refund: { type: "boolean" },
  outgoing: { type: "boolean" },
  "my-share": { type: "boolean" },
  whatsapp: { type: "boolean" },
  "round-share": { type: "string" },
  "round-settlement": { type: "string" },
  notes: { type: "string" },
  value: { type: "string" },
  "opening-date": { type: "string" },
  "opening-balance": { type: "string" },
  match: { type: "string" },
  kind: { type: "string" },
  suffix: { type: "string" },
  savings: { type: "string" },
  status: { type: "string" },
  name: { type: "string" },
  source: { type: "string" },
  "payday-day": { type: "string" },
  from: { type: "string" },
  until: { type: "string" },
  income: { type: "string" },
  target: { type: "string" },
  limit: { type: "string", multiple: true },
  "copy-from": { type: "string" },
  "month-override": { type: "string", multiple: true },
  "trust-closing": { type: "boolean" },
  pillar: { type: "string" },
  search: { type: "string" },
  last: { type: "string", short: "n" },
  "save-rule": { type: "string" },
  paydown: { type: "string" },
  rate: { type: "string" },
  "credit-limit": { type: "string" },
  "min-percent": { type: "string" },
  "min-payment": { type: "string" },
  "statement-day": { type: "string" },
  "due-day": { type: "string" },
} as const;

type Values = Record<string, string | boolean | string[] | undefined>;

interface Context {
  io: CliIo;
  values: Values;
  positionals: string[];
  style: Style;
  json: boolean;
  dryRun: boolean;
  /** Prompts are allowed: a terminal, and no `--yes`. */
  interactive: boolean;
  ledgerPath: string;
  today: IsoDate;
  prompter(): Prompter;
  str(name: string): string | undefined;
  bool(name: string): boolean;
  list(name: string): string[];
  /** Results. */
  out(text: string): void;
  /** Progress and messages; on stderr with `--json` so stdout stays parseable. */
  info(text: string): void;
}

function localDate(date: Date): IsoDate {
  return toIsoDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

/** `--ledger`, then `FIFTYEIGHT_LEDGER`, then `./budget-ledger.json`. */
export function resolveLedgerPath(flag: string | undefined, io: Pick<CliIo, "env" | "cwd">): string {
  const chosen = flag ?? io.env.FIFTYEIGHT_LEDGER;
  return path.resolve(io.cwd, chosen === undefined || chosen === "" ? "budget-ledger.json" : chosen);
}

async function readVersion(): Promise<string> {
  const pkg: unknown = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  if (typeof pkg === "object" && pkg !== null && "version" in pkg && typeof pkg.version === "string") {
    return pkg.version;
  }
  throw new Error("package.json has no version");
}

export async function main(args: readonly string[], io: CliIo = processIo()): Promise<number> {
  let prompter: Prompter | undefined;
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    const values = parsed.values as Values;
    const positionals = parsed.positionals;
    const [command] = positionals;

    if (values.version === true) {
      io.stdout(await readVersion());
      return 0;
    }
    if (command === undefined || command === "help" || values.help === true) {
      const topic = command === "help" ? positionals[1] : command;
      io.stdout(topic !== undefined && COMMAND_HELP[topic] !== undefined ? COMMAND_HELP[topic] : HELP);
      return 0;
    }

    const json = values.json === true;
    const ctx: Context = {
      io,
      values,
      positionals,
      style: createStyle(io.color && values["no-color"] !== true && !json && (io.env.NO_COLOR ?? "") === ""),
      json,
      dryRun: values["dry-run"] === true,
      interactive: io.interactive && values.yes !== true,
      ledgerPath: resolveLedgerPath(values.ledger as string | undefined, io),
      today: localDate(io.now()),
      prompter() {
        if (!this.interactive) throw new Error("Prompting is not available without a terminal");
        prompter ??= io.createPrompter();
        return prompter;
      },
      str: (name) => (typeof values[name] === "string" ? (values[name] as string) : undefined),
      bool: (name) => values[name] === true,
      list: (name) => (Array.isArray(values[name]) ? (values[name] as string[]) : []),
      out: (text) => io.stdout(text),
      info: (text) => (json ? io.stderr(text) : io.stdout(text)),
    };

    const handler = COMMANDS[command];
    if (handler === undefined) throw new UsageError(`Unknown command "${command}"`);
    await handler(ctx);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`fiftyeight: ${error.message}\nRun "fiftyeight help" for usage.`);
      return 2;
    }
    if (error instanceof LedgerNotFoundError) {
      io.stderr(`fiftyeight: ${error.message}\nCreate one with "fiftyeight init", or point --ledger at an existing file.`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`fiftyeight: ${message}`);
    if (io.env.FIFTYEIGHT_DEBUG === "1" && error instanceof Error && error.stack !== undefined) io.stderr(error.stack);
    return 1;
  } finally {
    prompter?.close();
  }
}

// ---------------------------------------------------------------------------
// Shared helpers

/** Validates, shows the changes, then saves unless it's a dry run or the user declines. */
async function commit(ctx: Context, ledger: Ledger, changes: readonly string[]): Promise<boolean> {
  const result = await validateLedger(ledger);
  if (!result.ok) throw new LedgerValidationError(result.issues, ctx.ledgerPath);
  ctx.info(["Changes:", ...changes.map((change) => `  - ${change}`)].join("\n"));
  if (ctx.dryRun) {
    ctx.info("Dry run: nothing saved.");
    return false;
  }
  if (ctx.interactive && !(await ctx.prompter().confirm(`Save to ${ctx.ledgerPath}?`, false))) {
    ctx.info("Nothing saved.");
    return false;
  }
  await saveLedger(ctx.ledgerPath, ledger);
  ctx.info(`Saved ${ctx.ledgerPath}`);
  return true;
}

function printJson(ctx: Context, value: unknown): void {
  ctx.out(JSON.stringify(value, null, 2));
}

function newId(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

function nextPeriod(periodId: PeriodId): PeriodId {
  const [year, month] = periodId.split("-").map(Number) as [number, number];
  const next = addMonths(year, month, 1);
  return toPeriodId(next.year, next.month);
}

/** The period from the positional argument or `--period`; they must agree. */
function periodArgument(ctx: Context, positional: string | undefined): PeriodId | undefined {
  const flag = ctx.str("period");
  if (positional !== undefined && flag !== undefined && positional !== flag) {
    throw new UsageError(`Period ${positional} and --period ${flag} disagree`);
  }
  const period = positional ?? flag;
  if (period !== undefined && !isPeriodId(period)) throw new UsageError(`Invalid period "${period}", expected YYYY-MM`);
  return period;
}

function currentPeriod(ledger: Ledger, today: IsoDate): PeriodId {
  try {
    return resolveBudgetPeriod(today, ledger.settings.pay_schedules, {
      extraHolidays: ledger.settings.extra_public_holidays ?? [],
    });
  } catch (error) {
    if (!(error instanceof PayScheduleGapError)) throw error;
    throw new Error(
      `${error.message}.\nAdd one with "fiftyeight config schedule add", or pass a period (e.g. --period ${today.slice(0, 7)}).`,
    );
  }
}

function parsePositiveAmount(text: string, flag: string): Cents {
  let cents: Cents;
  try {
    cents = parseAmountCents(text);
  } catch {
    throw new UsageError(`Invalid ${flag} "${text}", expected an amount like 1234.50`);
  }
  if (cents <= 0) throw new UsageError(`${flag} must be more than zero`);
  return cents;
}

/** A percentage such as `17.16` or `5%`, to basis points (at most two decimals). */
function parseRate(text: string, flag: string): number {
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?%?$/.exec(text.trim());
  if (match === null) throw new UsageError(`Invalid ${flag} "${text}", expected a percentage like 17.16`);
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

/**
 * After a pay schedule change, lists stored transactions the new schedules
 * would put in a different period. Stored periods are kept: they are authoritative.
 */
function reportPeriodShifts(ctx: Context, before: Ledger, after: Ledger): void {
  const existing = new Set(findPeriodMismatches(before).map((m) => `${m.transaction_id}#${m.resolved}`));
  const shifts = findPeriodMismatches(after).filter((m) => !existing.has(`${m.transaction_id}#${m.resolved}`));
  if (shifts.length === 0) return;
  const byId = new Map(after.transactions.map((transaction) => [transaction.id, transaction]));
  const lines = shifts.slice(0, 20).map((shift) => {
    const transaction = byId.get(shift.transaction_id)!;
    return `  ${transaction.posted_date}  ${formatCents(transaction.amount_cents)}  ${transaction.description_raw}  ${shift.stored} → ${shift.resolved ?? "no schedule"}`;
  });
  if (shifts.length > lines.length) lines.push(`  …and ${shifts.length - lines.length} more`);
  ctx.info(
    [
      `${shifts.length} stored transaction(s) would now fall in a different period. They keep their stored period;`,
      "edit budget_period in the ledger for any that should move:",
      ...lines,
    ].join("\n"),
  );
}

/** `12=18` (December pays on the 18th) or `12=none` (remove the override). */
function parseMonthOverride(text: string, flag: string): { month: number; payday_day: number | null } {
  const match = /^(\d{1,2})=(\d{1,2}|none)$/.exec(text.trim());
  const month = Number(match?.[1]);
  const day = match?.[2] === "none" ? null : Number(match?.[2]);
  if (match === null || month < 1 || month > 12 || (day !== null && (day < 1 || day > 31))) {
    throw new UsageError(`Invalid ${flag} "${text}", expected <month 1–12>=<day 1–31>, e.g. 12=18`);
  }
  return { month, payday_day: day };
}

function parseDate(text: string, flag: string): IsoDate {
  if (!isIsoDate(text)) throw new UsageError(`Invalid ${flag} "${text}", expected YYYY-MM-DD`);
  return text;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], what: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new UsageError(`Invalid ${what} "${value}"; expected one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function requireCategory(ledger: Ledger, category: string): string {
  if (!ledger.categories.some((entry) => entry.id === category)) {
    throw new UsageError(`Unknown category "${category}". Add it with "fiftyeight config category add".`);
  }
  return category;
}

function categoryChoices(ledger: Ledger): Choice[] {
  return ledger.categories.map((category) => ({ value: category.id, label: `${category.id} (${category.pillar})` }));
}

function accountChoices(ledger: Ledger, exclude?: AccountId): Choice<AccountId>[] {
  return ledger.accounts
    .filter((account) => account.id !== exclude)
    .map((account) => ({ value: account.id, label: `${account.id} (${account.name})` }));
}

const NEEDS_CATEGORY: readonly TransactionKind[] = ["income", "expense", "savings", "fee"];

/** Asks how to classify an unmatched statement row. */
async function promptClassification(
  ctx: Context,
  ledger: Ledger,
  ownAccount: AccountId,
): Promise<Classification | "skip"> {
  const prompter = ctx.prompter();
  const kind = await prompter.choose("Kind?", [
    ...TRANSACTION_KINDS.map((value) => ({ value, label: value })),
    { value: "skip", label: "skip this row" },
  ] as Choice<TransactionKind | "skip">[]);
  if (kind === "skip") return "skip";
  const classification: Classification = { kind };
  if (NEEDS_CATEGORY.includes(kind)) classification.category = await prompter.choose("Category?", categoryChoices(ledger));
  if (kind === "expense") {
    classification.split = await prompter.choose("Split?", SPLITS.map((value) => ({ value, label: value })), "solo");
  }
  if (kind === "transfer") {
    const counterparty = await prompter.choose("Other account?", [
      ...accountChoices(ledger, ownAccount),
      { value: "unknown", label: "unknown" },
    ] as Choice<AccountId | "unknown">[]);
    if (counterparty !== "unknown") classification.counterparty_account_id = counterparty;
  }
  return classification;
}

// ---------------------------------------------------------------------------
// Commands

type Command = (ctx: Context) => Promise<void>;

const COMMANDS: Record<string, Command> = {
  init: runInit,
  status: runStatus,
  reconcile: runReconcile,
  import: runImport,
  add: runAdd,
  transactions: runTransactions,
  edit: runEdit,
  remove: runRemove,
  trends: runTrends,
  config: runConfig,
};

async function runInit(ctx: Context): Promise<void> {
  const exists = await access(ctx.ledgerPath).then(
    () => true,
    () => false,
  );
  if (exists) throw new Error(`${ctx.ledgerPath} already exists; init never overwrites a ledger`);
  const openingDate = parseDate(ctx.str("opening-date") ?? ctx.today, "--opening-date");
  const ledger = createLedger({ openingDate });
  if (await commit(ctx, ledger, [`Create ${ctx.ledgerPath} with the default accounts and categories`])) {
    ctx.info(
      'Next: add pay schedules with "fiftyeight config schedule add", then import statements; ' +
        "each account's first import offers its opening balance.",
    );
  }
}

async function runStatus(ctx: Context): Promise<void> {
  const ledger = await loadLedger(ctx.ledgerPath);
  const period = periodArgument(ctx, ctx.positionals[1]) ?? currentPeriod(ledger, ctx.today);
  const status = getPeriodStatus(ledger, period, { asOf: ctx.today });
  const debts = debtStatus(ledger, period, { asOf: ctx.today });
  if (ctx.json) printJson(ctx, { ...status, debts });
  else ctx.out(renderStatus(status, ctx.style, debts));
}

/** The earliest period with shared costs that isn't settled, else the current period. */
function defaultReconcilePeriod(ledger: Ledger, today: IsoDate): PeriodId {
  const settled = new Set(ledger.reconciliations.filter((r) => r.status === "settled").map((r) => r.period_id));
  return periodsWithSharedActivity(ledger).find((period) => !settled.has(period)) ?? currentPeriod(ledger, today);
}

async function runReconcile(ctx: Context): Promise<void> {
  const ledger = await loadLedger(ctx.ledgerPath);
  const period = periodArgument(ctx, ctx.positionals[1]) ?? defaultReconcilePeriod(ledger, ctx.today);
  const stored = ledger.reconciliations.find((reconciliation) => reconciliation.period_id === period);
  const unassigned = listUnassignedSettlements(ledger);

  if (ctx.bool("whatsapp") && (ctx.bool("settle") || ctx.json)) {
    throw new UsageError("--whatsapp can't be combined with --settle or --json");
  }
  if (!ctx.bool("settle")) {
    const reconciliation = stored?.status === "settled" ? stored : computeReconciliation(ledger, period);
    if (ctx.bool("whatsapp")) {
      ctx.out(renderWhatsApp(reconciliation, ledger));
      return;
    }
    const suggested = reconciliation.status === "settled" ? [] : suggestSettlements(ledger, reconciliation);
    if (ctx.json) {
      printJson(ctx, {
        reconciliation,
        unassigned_settlements: unassigned,
        suggested_settlement_ids: suggested.map((transaction) => transaction.id),
      });
      return;
    }
    ctx.out(renderReconciliation(reconciliation, ledger.settings.reconciliation, ctx.style));
    if (reconciliation.status !== "settled") {
      const command = `fiftyeight reconcile ${period} --settle${suggested.map((transaction) => ` --settlement ${transaction.id}`).join("")}`;
      const hint = suggested.length > 0 ? `Suggested (the payments match the amount due): ${command}` : `Settle with: ${command}`;
      ctx.out(`\n${renderSettlementChoices(unassigned)}\n\n${hint}`);
    }
    return;
  }

  if (stored?.status === "settled") throw new ReconciliationAlreadySettledError(period);
  let ids = ctx.list("settlement");
  if (ids.length > 0 && ctx.bool("no-payment")) throw new UsageError("--settlement and --no-payment can't be combined");
  if (ids.length === 0 && !ctx.bool("no-payment")) {
    if (!ctx.interactive) throw new UsageError("Pass --settlement <id> (repeatable), or --no-payment to settle with nothing paid");
    ctx.info(renderReconciliation(computeReconciliation(ledger, period), ledger.settings.reconciliation, ctx.style));
    ids = await ctx.prompter().chooseMany(
      "Which payments settle this period?",
      unassigned.map((transaction) => ({
        value: transaction.id,
        label: `${transaction.posted_date}  ${formatCents(transaction.amount_cents)}  ${transaction.description_raw}`,
      })),
    );
  }

  const updated = finalizeReconciliation(ledger, period, {
    settlementTransactionIds: ids,
    finalizedAt: ctx.io.now().toISOString(),
  });
  const snapshot = updated.reconciliations.find((reconciliation) => reconciliation.period_id === period)!;
  if (ctx.json) printJson(ctx, { reconciliation: snapshot });
  else ctx.out(renderReconciliation(snapshot, ledger.settings.reconciliation, ctx.style));
  await commit(ctx, updated, [
    `Settle ${period}: delta ${formatCents(snapshot.delta_cents)}, ` +
      (snapshot.written_off_cents ? `${formatCents(snapshot.written_off_cents)} written off, ` : "") +
      `settled ${formatCents(snapshot.settled_cents)}, ${formatCents(snapshot.carried_forward_cents)} carried into ${nextPeriod(period)}`,
  ]);
}

async function runImport(ctx: Context): Promise<void> {
  const file = ctx.positionals[1];
  if (file === undefined) throw new UsageError("import needs a CSV file");
  const accountFlag = ctx.str("account");
  if (accountFlag === undefined) throw new UsageError("import needs --account <id>");
  const accountId = oneOf(accountFlag, ACCOUNT_IDS, "account");
  const ledger = await loadLedger(ctx.ledgerPath);
  const text = await readFile(path.resolve(ctx.io.cwd, file), "utf8");

  const learned: CategorizationRule[] = [];
  const options: ImportOptions = { accountId };
  if (ctx.interactive) {
    const prompter = ctx.prompter();
    options.classifyUnmatched = async (row) => {
      const fromLearned = classifyRow(row, learned);
      if (fromLearned !== undefined) return fromLearned;
      ctx.info(`\nNo rule matches: ${describeRow(row)}`);
      const classification = await promptClassification(ctx, ledger, accountId);
      if (classification !== "skip" && (await prompter.confirm("Save a rule for rows like this?", true))) {
        const suggestion = cleanDescription(row.description) || cleanDescription(row.tx_type);
        const match = (await prompter.ask("Match text", suggestion)).trim();
        if (match !== "") {
          const rule: CategorizationRule = { match, ...classification };
          if (classification.kind === "income" || classification.kind === "settlement") {
            rule.direction = row.amount_cents < 0 ? "out" : "in";
          }
          learned.push(rule);
        }
      }
      return classification;
    };
    options.confirmDuplicate = (row, { previous }) =>
      prompter.confirm(
        `\nSame-day repeat in this statement:\n  ${describeRow(previous)}\n  ${describeRow(row)}\nKeep both?`,
        true,
      );
  }

  const result = await importWithClosingFallback(ctx, text, ledger, options);
  const updated = structuredClone(ledger);
  for (const leg of result.updated_transactions) {
    const index = updated.transactions.findIndex((transaction) => transaction.id === leg.id);
    updated.transactions[index] = leg;
  }
  updated.transactions.push(...result.transactions);
  updated.settings.categorization_rules.push(...learned);

  const newIds = new Set(result.transactions.map((transaction) => transaction.id));
  const unpaired = analyseTransfers(updated).filter(
    (group) => group.status !== "paired" && group.legs.some((leg) => newIds.has(leg.id)),
  );
  if (!ctx.json) ctx.out(renderImportSummary(result.summary, unpaired, ctx.style));

  const opening = await chooseOpening(ctx, ledger, accountId, result.summary);
  const openingChanges: string[] = [];
  if (opening !== undefined) {
    openingChanges.push(...describeOpening(updated, accountId, opening.cents, opening.date));
  }
  const check = statementCheck(updated, accountId, result.summary);
  if (ctx.json) {
    printJson(ctx, {
      summary: result.summary,
      transaction_ids: [...newIds],
      rules_added: learned,
      unpaired_transfers: unpaired,
      opening_balance: opening ?? null,
      balance_check: check ?? null,
    });
  } else if (check !== undefined) {
    ctx.out(renderBalanceCheck(check, leftOutCount(result.summary), ctx.style));
  }

  if (
    result.transactions.length === 0 &&
    learned.length === 0 &&
    result.updated_transactions.length === 0 &&
    openingChanges.length === 0
  ) {
    ctx.info("Nothing new to save.");
    return;
  }
  const changes: string[] = [];
  if (result.transactions.length > 0) changes.push(`Add ${result.transactions.length} transaction(s) to ${accountId}`);
  if (result.updated_transactions.length > 0) {
    changes.push(`Pair ${result.updated_transactions.length} existing transfer leg(s)`);
  }
  for (const rule of learned) changes.push(`Add rule "${rule.match}" → ${rule.kind}${rule.category ? ` / ${rule.category}` : ""}`);
  changes.push(...openingChanges);
  await commit(ctx, updated, changes);
}

/**
 * Imports the statement; when it doesn't balance, asks (or takes `--trust-closing`)
 * to import it using its closing balance, with the opening worked back from it.
 */
async function importWithClosingFallback(ctx: Context, text: string, ledger: Ledger, options: ImportOptions) {
  if (ctx.bool("trust-closing")) return importStatement(text, ledger, { ...options, trustClosing: true });
  try {
    return await importStatement(text, ledger, options);
  } catch (error) {
    if (!(error instanceof StatementBalanceError)) throw error;
    const explanation =
      `The file's opening balance doesn't match its rows and closing balance (gap ${formatCents(error.gapCents)}). ` +
      "Card exports that start mid-cycle can overstate their opening balance.";
    if (!ctx.interactive) {
      throw new Error(
        `${explanation}\nRe-run with --trust-closing to import it using the closing balance; ` +
          "the ledger balance check then shows whether rows are really missing.",
      );
    }
    if (!(await ctx.prompter().confirm(`${explanation}\nImport it using the closing balance?`, false))) {
      throw new Error("Import cancelled: the statement does not balance.");
    }
    return importStatement(text, ledger, { ...options, trustClosing: true });
  }
}

/**
 * Whether to take the statement's opening balance as the account's opening.
 * On the account's first import it is offered (and taken unattended only while
 * the opening is still R0.00); for a statement older than the opening date,
 * moving the opening back is offered in a terminal only.
 */
async function chooseOpening(
  ctx: Context,
  ledger: Ledger,
  accountId: AccountId,
  summary: ImportSummary,
): Promise<{ cents: Cents; date: IsoDate } | undefined> {
  const account = ledger.accounts.find((candidate) => candidate.id === accountId)!;
  const cents = summary.opening_balance_cents;
  const date = summary.first_posted_date;
  if (cents === undefined || date === undefined) return undefined;
  if (cents === account.opening_balance_cents && date === account.opening_date) return undefined;
  const proposal = `${accountId}'s opening balance to ${formatCents(cents)} on ${formatDate(date)}`;
  const current = `${formatCents(account.opening_balance_cents)} on ${formatDate(account.opening_date)}`;

  if (!ledger.transactions.some((transaction) => transaction.account_id === accountId)) {
    const unset = account.opening_balance_cents === 0;
    if (!ctx.interactive) return unset ? { cents, date } : undefined;
    const question = unset ? `Set ${proposal}?` : `Change ${proposal}? It is ${current} now.`;
    return (await ctx.prompter().confirm(`\n${question}`, unset)) ? { cents, date } : undefined;
  }
  if (date < account.opening_date) {
    if (ctx.interactive) {
      const question = `This statement starts before ${accountId}'s opening (${current}). Move ${proposal}?`;
      if (await ctx.prompter().confirm(`\n${question}`, true)) return { cents, date };
    }
    ctx.info(
      `Rows before ${formatDate(account.opening_date)} don't count toward ${accountId}'s balance. ` +
        `Move the opening with "fiftyeight config account ${accountId} --opening-balance … --opening-date …".`,
    );
  }
  return undefined;
}

/** Sets an account's opening (and its linked debts) on `ledger`, returning the change lines. */
function describeOpening(ledger: Ledger, accountId: AccountId, cents: Cents, date: IsoDate): string[] {
  const debts = setAccountOpening(ledger, accountId, cents, date);
  return [
    `Set ${accountId} opening balance to ${formatCents(cents)} on ${date}`,
    ...debts.map((id) => {
      const debt = ledger.debts.find((candidate) => candidate.id === id)!;
      return `Set debt "${debt.name}" opening to ${formatCents(debt.opening_balance_cents)} owed`;
    }),
  ];
}

function leftOutRows(summary: ImportSummary) {
  return [...summary.unclassified, ...summary.skipped, ...summary.duplicates_skipped];
}

function leftOutCount(summary: ImportSummary): number {
  return leftOutRows(summary).length;
}

function statementCheck(ledger: Ledger, accountId: AccountId, summary: ImportSummary): StatementBalanceCheck | undefined {
  const { opening_balance_cents, closing_balance_cents, first_posted_date, last_posted_date } = summary;
  if (
    opening_balance_cents === undefined ||
    closing_balance_cents === undefined ||
    first_posted_date === undefined ||
    last_posted_date === undefined
  ) {
    return undefined;
  }
  return checkStatementBalance(ledger, accountId, {
    opening_cents: opening_balance_cents,
    closing_cents: closing_balance_cents,
    first_date: first_posted_date,
    last_date: last_posted_date,
    pending_cents: summary.pending_skipped.total_cents,
    left_out_cents: leftOutRows(summary).reduce((sum, row) => sum + row.amount_cents, 0),
  });
}

const ADD_KINDS = ["expense", "income", "savings", "fee", "transfer", "settlement", "spouse-expense", "valuation"] as const;
type AddKind = (typeof ADD_KINDS)[number];

/**
 * The full amount your spouse paid, worked back from your share of it
 * (`spouse_paid_user_share_bps`), rounded to the cent half away from zero.
 */
function fullFromShare(shareCents: Cents, shareBps: number): Cents {
  if (shareBps <= 0) {
    throw new Error("--my-share needs a spouse-paid share above 0% (settings.reconciliation.spouse_paid_user_share_bps)");
  }
  return divideRounded(shareCents * 10_000, shareBps);
}

async function runAdd(ctx: Context): Promise<void> {
  const kindArg = ctx.positionals[1];
  if (kindArg === undefined) throw new UsageError(`add needs a kind: ${ADD_KINDS.join(", ")}`);
  const kind = oneOf<AddKind>(kindArg, ADD_KINDS, "kind");
  if (ctx.bool("my-share") && kind !== "spouse-expense") throw new UsageError("--my-share only applies to add spouse-expense");
  const ledger = await loadLedger(ctx.ledgerPath);
  if (kind === "valuation") return addValuation(ctx, ledger);

  const missing: string[] = [];
  const prompter = ctx.interactive ? ctx.prompter() : undefined;
  const text = async (flag: string, question: string, required: boolean, fallback?: string) => {
    const value = ctx.str(flag) ?? (prompter === undefined ? fallback : (await prompter.ask(question, fallback)) || undefined);
    if (value === undefined && required) missing.push(`--${flag}`);
    return value;
  };
  const choice = async <T extends string>(flag: string, question: string, choices: Choice<T>[], fallback?: T) => {
    const value = ctx.str(flag);
    if (value !== undefined) return value;
    if (prompter !== undefined) return prompter.choose(question, choices, fallback);
    if (fallback === undefined) missing.push(`--${flag}`);
    return fallback;
  };

  const amountText = await text("amount", "Amount (R)?", true);
  const date = parseDate((await text("date", "Date?", true, ctx.today)) ?? ctx.today, "--date");
  const description = await text("description", "Description?", true);
  const needsCategory = kind === "spouse-expense" || (NEEDS_CATEGORY as readonly string[]).includes(kind);
  const category = needsCategory ? await choice("category", "Category?", categoryChoices(ledger)) : undefined;
  const split =
    kind === "expense" ? await choice("split", "Split?", SPLITS.map((value) => ({ value, label: value })), undefined) : undefined;
  const accountText =
    kind === "spouse-expense" ? undefined : await choice("account", "Account?", accountChoices(ledger), "cheque");
  const counterpartyText =
    kind === "transfer"
      ? await choice(
          "counterparty",
          "Other account?",
          [...accountChoices(ledger, accountText as AccountId), { value: "unknown", label: "unknown" }],
          "unknown",
        )
      : undefined;
  if (missing.length > 0) throw new UsageError(`add ${kind} is missing ${missing.join(", ")}`);

  const amount = parsePositiveAmount(amountText!, "--amount");
  if (category !== undefined) requireCategory(ledger, category);
  const periodOverride = periodArgument(ctx, undefined);
  const notes = ctx.str("notes");
  const updated = structuredClone(ledger);

  if (kind === "spouse-expense") {
    const myShare = ctx.bool("my-share") ? amount : undefined;
    const shareBps = ledger.settings.reconciliation.spouse_paid_user_share_bps;
    const fullAmount = myShare === undefined ? amount : fullFromShare(myShare, shareBps);
    const expense: SpouseExpense = {
      id: newId("se"),
      date,
      amount_cents: fullAmount,
      description: description!,
      category: category!,
      budget_period:
        periodOverride ??
        resolveBudgetPeriod(date, ledger.settings.pay_schedules, { extraHolidays: ledger.settings.extra_public_holidays ?? [] }),
      ...(notes !== undefined && { notes }),
    };
    updated.spouse_expenses.push(expense);
    const shareNote = myShare === undefined ? "" : ` (your share ${formatCents(myShare)})`;
    if (ctx.json) printJson(ctx, expense);
    await commit(ctx, updated, [
      `Add spouse expense ${formatCents(fullAmount)}${shareNote} on ${date} (${expense.category}) in ${expense.budget_period}`,
    ]);
    return;
  }

  const accountId = oneOf(accountText!, ACCOUNT_IDS, "account");
  if (!ledger.accounts.some((account) => account.id === accountId)) throw new UsageError(`Account "${accountId}" is not registered`);
  let sign: 1 | -1;
  switch (kind) {
    case "expense":
      sign = ctx.bool("refund") ? 1 : -1;
      break;
    case "income":
      sign = 1;
      break;
    case "settlement":
      sign = ctx.bool("outgoing") ? -1 : 1;
      break;
    case "transfer":
      sign = oneOf(ctx.str("direction") ?? "out", DIRECTIONS, "direction") === "in" ? 1 : -1;
      break;
    default:
      sign = -1;
  }

  const id = newId("m");
  const transaction: Transaction = {
    id,
    account_id: accountId,
    posted_date: date,
    amount_cents: sign * amount,
    description_raw: description!,
    kind,
    budget_period: periodOverride ?? resolveTransactionPeriod({ posted_date: date }, ledger.settings),
    source: "manual",
    ...(category !== undefined && { category }),
    ...(split !== undefined && { split: oneOf(split, SPLITS, "split") }),
    ...(notes !== undefined && { notes }),
  };
  if (kind === "transfer") {
    transaction.transfer_group_id = `tg-${id}`;
    if (counterpartyText !== undefined && counterpartyText !== "unknown") {
      transaction.counterparty_account_id = oneOf(counterpartyText, ACCOUNT_IDS, "counterparty");
    }
  }
  updated.transactions.push(transaction);
  if (ctx.json) printJson(ctx, transaction);
  const detail = [transaction.category, transaction.split, transaction.counterparty_account_id && `↔ ${transaction.counterparty_account_id}`]
    .filter(Boolean)
    .join(", ");
  await commit(ctx, updated, [
    `Add ${kind} ${formatCents(transaction.amount_cents)} on ${date} to ${accountId}${detail ? ` (${detail})` : ""} in ${transaction.budget_period}`,
  ]);
}

async function addValuation(ctx: Context, ledger: Ledger): Promise<void> {
  const holdingId = ctx.positionals[2];
  if (holdingId === undefined) throw new UsageError("add valuation needs a holding id");
  const index = ledger.external_holdings.findIndex((holding) => holding.id === holdingId);
  if (index === -1) throw new UsageError(`Unknown holding "${holdingId}"`);
  const valueText = ctx.str("value") ?? (ctx.interactive ? await ctx.prompter().ask("Value (R)?") : undefined);
  if (valueText === undefined || valueText === "") throw new UsageError("add valuation is missing --value");
  const value = parsePositiveAmount(valueText, "--value");
  const date = parseDate(ctx.str("date") ?? ctx.today, "--date");
  const updated = structuredClone(ledger);
  const holding = updated.external_holdings[index]!;
  if (holding.valuations.some((valuation) => valuation.date === date)) {
    throw new UsageError(`${holding.name} already has a valuation on ${date}`);
  }
  holding.valuations.push({ date, value_cents: value });
  holding.valuations.sort((a, b) => a.date.localeCompare(b.date));
  if (ctx.json) printJson(ctx, { holding_id: holdingId, date, value_cents: value });
  await commit(ctx, updated, [`Value ${holding.name} at ${formatCents(value)} on ${date}`]);
}

const DEFAULT_TRANSACTION_COUNT = 20;

async function runTransactions(ctx: Context): Promise<void> {
  if (ctx.positionals.length > 1) throw new UsageError(`Unexpected argument "${ctx.positionals[1]}"`);
  const ledger = await loadLedger(ctx.ledgerPath);
  const account = ctx.str("account");
  const kind = ctx.str("kind");
  const split = ctx.str("split");
  const category = ctx.str("category");
  const period = periodArgument(ctx, undefined);
  const lastText = ctx.str("last");
  let last: number | undefined;
  if (lastText !== undefined) {
    last = Number(lastText);
    if (!/^\d+$/.test(lastText) || last < 1) throw new UsageError(`Invalid -n "${lastText}", expected a whole number from 1`);
  }
  const matches = findTransactions(ledger, {
    ...(account !== undefined && { account: oneOf(account, ACCOUNT_IDS, "account") }),
    ...(period !== undefined && { period }),
    ...(category !== undefined && { category: requireCategory(ledger, category) }),
    ...(kind !== undefined && { kind: oneOf(kind, TRANSACTION_KINDS, "kind") }),
    ...(split !== undefined && { split: oneOf(split, SPLITS, "split") }),
    ...(ctx.str("search") !== undefined && { search: ctx.str("search")! }),
  });
  const shown = Math.min(matches.length, last ?? (period === undefined ? DEFAULT_TRANSACTION_COUNT : matches.length));
  if (ctx.json) printJson(ctx, matches.slice(0, shown));
  else ctx.out(renderTransactions(matches, shown, ledger, ctx.style));
}

function idArguments(ctx: Context, ledger: Ledger, command: string): string[] {
  const ids = ctx.positionals.slice(1);
  if (ids.length === 0) throw new UsageError(`${command} needs at least one transaction id (see "fiftyeight transactions")`);
  const known = new Set(ledger.transactions.map((transaction) => transaction.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new UsageError(`No transaction with id ${unknown.map((id) => `"${id}"`).join(", ")}`);
  return ids;
}

/** Lists open periods whose amount due differs between `before` and `after`. */
function reportReconciliationChanges(ctx: Context, before: Ledger, after: Ledger, periods: Iterable<PeriodId>): void {
  const settled = new Set(before.reconciliations.filter((r) => r.status === "settled").map((r) => r.period_id));
  for (const period of [...new Set(periods)].sort()) {
    if (settled.has(period)) continue;
    const was = computeReconciliation(before, period);
    const now = computeReconciliation(after, period);
    const [wasDue, nowDue] = [was.due_cents ?? was.delta_cents, now.due_cents ?? now.delta_cents];
    if (wasDue !== nowDue) ctx.info(`${period} (open): amount due ${formatCents(wasDue)} → ${formatCents(nowDue)}`);
  }
}

async function runEdit(ctx: Context): Promise<void> {
  const ledger = await loadLedger(ctx.ledgerPath);
  const ids = idArguments(ctx, ledger, "edit");
  const changes: TransactionChanges = {};
  const kind = ctx.str("kind");
  const category = ctx.str("category");
  const split = ctx.str("split");
  const period = ctx.str("period");
  const notes = ctx.str("notes");
  const counterparty = ctx.str("counterparty");
  const amount = ctx.str("amount");
  const date = ctx.str("date");
  const description = ctx.str("description");
  const saveRule = ctx.str("save-rule");
  if (kind !== undefined) changes.kind = oneOf(kind, TRANSACTION_KINDS, "kind");
  if (category !== undefined) changes.category = requireCategory(ledger, category);
  if (split !== undefined) changes.split = oneOf(split, SPLITS, "split");
  if (period !== undefined) {
    if (period !== "auto" && !isPeriodId(period)) throw new UsageError(`Invalid --period "${period}", expected YYYY-MM or auto`);
    changes.period = period;
  }
  if (notes !== undefined) changes.notes = notes === "none" ? null : notes;
  if (counterparty !== undefined) {
    changes.counterparty = counterparty === "none" ? null : oneOf(counterparty, ACCOUNT_IDS, "counterparty");
  }
  if (amount !== undefined) changes.amount_cents = parsePositiveAmount(amount, "--amount");
  if (date !== undefined) changes.date = parseDate(date, "--date");
  if (description !== undefined) {
    if (description.trim() === "") throw new UsageError("--description can't be empty");
    changes.description = description;
  }
  if (Object.keys(changes).length === 0 && saveRule === undefined) {
    throw new UsageError('edit needs a change, e.g. --category <id> (see "fiftyeight help edit")');
  }
  if (saveRule !== undefined && ids.length !== 1) throw new UsageError("--save-rule works with one transaction id at a time");

  // In a terminal, ask for anything the new kind needs; otherwise editTransactions reports it.
  if (ctx.interactive) {
    const byId = new Map(ledger.transactions.map((transaction) => [transaction.id, transaction]));
    const missing = new Set(ids.flatMap((id) => missingFields(byId.get(id)!, changes)));
    if (missing.has("category")) changes.category = await ctx.prompter().choose("Category?", categoryChoices(ledger));
    if (missing.has("split")) {
      changes.split = await ctx.prompter().choose("Split?", SPLITS.map((value) => ({ value, label: value })), "solo");
    }
  }

  let result;
  try {
    result = editTransactions(ledger, ids, changes);
  } catch (error) {
    if (error instanceof EditError && error.usage) throw new UsageError(error.message);
    throw error;
  }
  const lines = [...result.changes];
  if (saveRule !== undefined) {
    const edited = result.ledger.transactions.find((transaction) => transaction.id === ids[0])!;
    const position = saveRuleFor(result.ledger, edited, saveRule);
    lines.push(`Add rule ${position}: "${saveRule}" → ${edited.kind}${edited.category === undefined ? "" : ` (${edited.category})`}`);
  }
  if (lines.length === 0) {
    ctx.info("Nothing to change: the transaction(s) already have those values.");
    return;
  }
  const periods = ids.flatMap((id) =>
    [ledger, result.ledger].map((l) => l.transactions.find((transaction) => transaction.id === id)!.budget_period),
  );
  reportReconciliationChanges(ctx, ledger, result.ledger, periods);
  if (ctx.json) printJson(ctx, result.ledger.transactions.filter((transaction) => ids.includes(transaction.id)));
  await commit(ctx, result.ledger, lines);
}

async function runRemove(ctx: Context): Promise<void> {
  const ledger = await loadLedger(ctx.ledgerPath);
  const ids = idArguments(ctx, ledger, "remove");
  const result = removeTransactions(ledger, ids);
  const periods = ledger.transactions.filter((transaction) => ids.includes(transaction.id)).map((t) => t.budget_period);
  reportReconciliationChanges(ctx, ledger, result.ledger, periods);
  if (ctx.json) printJson(ctx, { removed: [...new Set(ids)] });
  await commit(ctx, result.ledger, result.changes);
}

async function runTrends(ctx: Context): Promise<void> {
  const yearArg = ctx.positionals[1];
  if (yearArg !== undefined && !/^\d{4}$/.test(yearArg)) throw new UsageError(`Invalid year "${yearArg}", expected YYYY`);
  const year = Number(yearArg ?? ctx.today.slice(0, 4));
  // Without a year, show the Mar–Feb year that contains today.
  const marFebYear = yearArg === undefined && Number(ctx.today.slice(5, 7)) >= 3 ? year + 1 : year;
  const ledger = await loadLedger(ctx.ledgerPath);
  const calendar = trendReport(ledger, { basis: "calendar", from: `${year}-01`, to: `${year}-12` });
  const marFeb = trendReport(ledger, { basis: "tax", from: toPeriodId(marFebYear - 1, 3), to: toPeriodId(marFebYear, 2) });
  const holdings = holdingsReport(ledger, { asOf: ctx.today });
  const unpaired = new Map<string, TransferGroup>();
  for (const group of [...calendar.unpaired_transfers, ...marFeb.unpaired_transfers]) unpaired.set(group.group_id, group);
  const unpairedList = [...unpaired.values()].sort((a, b) => a.date.localeCompare(b.date));

  const trendPeriods = [...new Set([...calendar.years, ...marFeb.years].flatMap((y) => y.months.map((m) => m.period_id)))].sort();
  const debts =
    trendPeriods.length === 0 || ledger.debts.length === 0
      ? undefined
      : debtReport(ledger, { from: trendPeriods[0]!, to: trendPeriods.at(-1)!, asOf: ctx.today });

  if (ctx.json) {
    const debtPeriods = new Set(trendPeriods);
    const debtJson = (debts?.debts ?? []).map((debt) => ({ ...debt, periods: debt.periods.filter((p) => debtPeriods.has(p.period_id)) }));
    printJson(ctx, { calendar_year: calendar, mar_feb_year: marFeb, debts: debtJson, holdings, unpaired_transfers: unpairedList });
    return;
  }
  const debtTrend = debts === undefined ? undefined : renderDebtTrend(debts, trendPeriods, ctx.style);
  ctx.out(
    [
      renderTrends(calendar, "Calendar year", ctx.style),
      renderTrends(marFeb, "Mar–Feb year", ctx.style),
      ...(debtTrend === undefined ? [] : [debtTrend]),
      renderHoldings(holdings, ctx.style),
      renderUnpairedTransfers(unpairedList, ctx.style),
    ].join("\n\n"),
  );
}

// ---------------------------------------------------------------------------
// Config

function parseIndex(text: string | undefined, count: number, what: string): number {
  const index = Number(text);
  if (text === undefined || !Number.isInteger(index) || index < 1 || index > count) {
    throw new UsageError(`Expected a ${what} number from 1 to ${count}${text === undefined ? "" : `, got "${text}"`}`);
  }
  return index - 1;
}

async function runConfig(ctx: Context): Promise<void> {
  const [, section = "show", action, ...rest] = ctx.positionals;
  const ledger = await loadLedger(ctx.ledgerPath);
  const updated = structuredClone(ledger);

  switch (section) {
    case "show":
      if (ctx.json) printJson(ctx, { settings: ledger.settings, accounts: ledger.accounts, categories: ledger.categories });
      else ctx.out(renderConfig(ledger, ctx.style));
      return;

    case "rule":
    case "rules": {
      const rules = updated.settings.categorization_rules;
      switch (action ?? "list") {
        case "list":
          if (ctx.json) printJson(ctx, ledger.settings.categorization_rules);
          else ctx.out(renderRules(ledger));
          return;
        case "add": {
          const match = ctx.str("match");
          const kind = ctx.str("kind");
          if (match === undefined || kind === undefined) throw new UsageError("config rule add needs --match and --kind");
          const rule: CategorizationRule = { match, kind: oneOf(kind, TRANSACTION_KINDS, "kind") };
          const category = ctx.str("category");
          const split = ctx.str("split");
          const direction = ctx.str("direction");
          const counterparty = ctx.str("counterparty");
          if (category !== undefined) rule.category = requireCategory(ledger, category);
          if (split !== undefined) rule.split = oneOf(split, SPLITS, "split");
          if (direction !== undefined) rule.direction = oneOf(direction, DIRECTIONS, "direction");
          if (counterparty !== undefined) rule.counterparty_account_id = oneOf(counterparty, ACCOUNT_IDS, "counterparty");
          rules.push(rule);
          await commit(ctx, updated, [`Add rule ${rules.length}: "${match}" → ${rule.kind}`]);
          return;
        }
        case "remove": {
          const index = parseIndex(rest[0], rules.length, "rule");
          const [removed] = rules.splice(index, 1);
          await commit(ctx, updated, [`Remove rule ${index + 1}: "${removed!.match}"`]);
          return;
        }
        case "move": {
          const from = parseIndex(rest[0], rules.length, "rule");
          const to = parseIndex(rest[1], rules.length, "rule");
          const [moved] = rules.splice(from, 1);
          rules.splice(to, 0, moved!);
          await commit(ctx, updated, [`Move rule "${moved!.match}" from ${from + 1} to ${to + 1}`]);
          return;
        }
        default:
          throw new UsageError(`Unknown rule action "${action}"`);
      }
    }

    case "account": {
      if (action === undefined) throw new UsageError("config account needs an account id");
      const account = updated.accounts.find((candidate) => candidate.id === action);
      if (account === undefined) throw new UsageError(`Unknown account "${action}"`);
      const changes: string[] = [];
      const suffix = ctx.str("suffix");
      if (suffix !== undefined) {
        if (suffix === "none") delete account.number_suffix;
        else if (/^\d{4}$/.test(suffix)) account.number_suffix = suffix;
        else throw new UsageError(`Invalid --suffix "${suffix}", expected 4 digits or "none"`);
        changes.push(`Set ${account.id} number suffix to ${suffix}`);
      }
      const savings = ctx.str("savings");
      if (savings !== undefined) {
        account.counts_toward_savings = oneOf(savings, ["yes", "no"] as const, "--savings") === "yes";
        changes.push(`Set ${account.id} counts toward savings: ${savings}`);
      }
      const status = ctx.str("status");
      if (status !== undefined) {
        account.status = oneOf(status, ACCOUNT_STATUSES, "status");
        changes.push(`Set ${account.id} status to ${status}`);
      }
      const name = ctx.str("name");
      if (name !== undefined) {
        account.name = name;
        changes.push(`Rename ${account.id} to "${name}"`);
      }
      const openingBalance = ctx.str("opening-balance");
      const openingDate = ctx.str("opening-date");
      if (openingBalance !== undefined || openingDate !== undefined) {
        let cents = account.opening_balance_cents;
        if (openingBalance !== undefined) {
          try {
            cents = parseAmountCents(openingBalance);
          } catch {
            throw new UsageError(
              `Invalid --opening-balance "${openingBalance}", expected an amount like 1234.50 (or --opening-balance=-1234.50 when owed)`,
            );
          }
        }
        const date = openingDate === undefined ? account.opening_date : parseDate(openingDate, "--opening-date");
        changes.push(...describeOpening(updated, account.id, cents, date));
      }
      if (changes.length === 0) {
        if (ctx.json) printJson(ctx, account);
        else ctx.out(renderConfig({ ...ledger, accounts: [account] }, ctx.style).split("\n\n")[1]!);
        return;
      }
      await commit(ctx, updated, changes);
      return;
    }

    case "schedule": {
      const schedules = updated.settings.pay_schedules;
      if (action === "add") {
        const source = ctx.str("source");
        const day = ctx.str("payday-day");
        const from = ctx.str("from");
        if (source === undefined || day === undefined || from === undefined) {
          throw new UsageError("config schedule add needs --source, --payday-day and --from");
        }
        const payday = Number(day);
        if (!Number.isInteger(payday) || payday < 1 || payday > 31) throw new UsageError("--payday-day must be 1–31");
        const until = ctx.str("until");
        const overrides = ctx.list("month-override").map((text) => {
          const { month, payday_day } = parseMonthOverride(text, "--month-override");
          if (payday_day === null) throw new UsageError(`--month-override "${text}" needs a day`);
          return { month, payday_day };
        });
        schedules.push({
          source,
          payday_day: payday,
          effective_from: parseDate(from, "--from"),
          ...(until !== undefined && { effective_until: parseDate(until, "--until") }),
          ...(overrides.length > 0 && { month_overrides: overrides }),
        });
        schedules.sort((a, b) => a.effective_from.localeCompare(b.effective_from));
        const overrideText = overrides.length > 0 ? ` (${formatMonthOverrides(overrides)})` : "";
        reportPeriodShifts(ctx, ledger, updated);
        await commit(ctx, updated, [
          `Add pay schedule "${source}" on day ${payday}${overrideText} from ${from}${until ? ` until ${until}` : ""}`,
        ]);
        return;
      }
      if (action === "end") {
        const index = parseIndex(rest[0], schedules.length, "schedule");
        const until = ctx.str("until");
        if (until === undefined) throw new UsageError("config schedule end needs --until");
        schedules[index]!.effective_until = parseDate(until, "--until");
        reportPeriodShifts(ctx, ledger, updated);
        await commit(ctx, updated, [`End pay schedule "${schedules[index]!.source}" on ${until}`]);
        return;
      }
      if (action === "override") {
        const index = parseIndex(rest[0], schedules.length, "schedule");
        if (rest[1] === undefined) throw new UsageError("config schedule override needs <month>=<day> or <month>=none");
        const { month, payday_day } = parseMonthOverride(rest[1], "override");
        const schedule = schedules[index]!;
        const others = (schedule.month_overrides ?? []).filter((override) => override.month !== month);
        const next = payday_day === null ? others : [...others, { month, payday_day }].sort((a, b) => a.month - b.month);
        if (next.length > 0) schedule.month_overrides = next;
        else delete schedule.month_overrides;
        reportPeriodShifts(ctx, ledger, updated);
        await commit(ctx, updated, [
          payday_day === null
            ? `Remove the month ${month} override from pay schedule "${schedule.source}"`
            : `Pay schedule "${schedule.source}" pays on day ${payday_day} in month ${month}`,
        ]);
        return;
      }
      throw new UsageError('config schedule needs "add", "end" or "override"');
    }

    case "budget": {
      if (action === undefined || !isPeriodId(action)) throw new UsageError("config budget needs a period (YYYY-MM)");
      const periods = updated.budget_periods;
      let budget = periods.find((period) => period.id === action);
      const copyFrom = ctx.str("copy-from");
      const income = ctx.str("income");
      const target = ctx.str("target");
      const paydown = ctx.str("paydown");
      const limits = ctx.list("limit");
      if (copyFrom === undefined && income === undefined && target === undefined && paydown === undefined && limits.length === 0) {
        if (budget === undefined) ctx.out(`No budget is set for ${action}.`);
        else if (ctx.json) printJson(ctx, budget);
        else {
          const debtTarget =
            budget.debt_paydown_target_cents === undefined ? "" : `, debt paydown target ${formatCents(budget.debt_paydown_target_cents)}`;
          ctx.out(
            `Budget ${action}: income ${formatCents(budget.income_expected_cents)}, savings target ${formatCents(budget.savings_target_cents)}${debtTarget}`,
          );
          for (const [category, cents] of Object.entries(budget.category_limits)) ctx.out(`  ${category}: ${formatCents(cents)}`);
        }
        return;
      }
      const changes: string[] = [];
      if (budget === undefined) {
        budget = { id: action, income_expected_cents: 0, savings_target_cents: 0, category_limits: {} };
        periods.push(budget);
        periods.sort((a, b) => a.id.localeCompare(b.id));
        changes.push(`Create budget ${action}`);
      }
      if (copyFrom !== undefined) {
        const source = ledger.budget_periods.find((period) => period.id === copyFrom);
        if (source === undefined) throw new UsageError(`No budget to copy from ${copyFrom}`);
        budget.income_expected_cents = source.income_expected_cents;
        budget.savings_target_cents = source.savings_target_cents;
        budget.category_limits = { ...source.category_limits };
        if (source.debt_paydown_target_cents === undefined) delete budget.debt_paydown_target_cents;
        else budget.debt_paydown_target_cents = source.debt_paydown_target_cents;
        changes.push(`Copy income, targets and limits from ${copyFrom}`);
      }
      if (income !== undefined) {
        budget.income_expected_cents = income === "0" ? 0 : parsePositiveAmount(income, "--income");
        changes.push(`Expected income ${formatCents(budget.income_expected_cents)}`);
      }
      if (target !== undefined) {
        budget.savings_target_cents = target === "0" ? 0 : parsePositiveAmount(target, "--target");
        changes.push(`Savings target ${formatCents(budget.savings_target_cents)}`);
      }
      if (paydown !== undefined) {
        if (paydown === "none") {
          delete budget.debt_paydown_target_cents;
          changes.push("Remove debt paydown target");
        } else {
          budget.debt_paydown_target_cents = parsePositiveAmount(paydown, "--paydown");
          changes.push(`Debt paydown target ${formatCents(budget.debt_paydown_target_cents)}`);
        }
      }
      for (const entry of limits) {
        const [category, amount] = entry.split("=");
        if (category === undefined || amount === undefined || category === "") {
          throw new UsageError(`Invalid --limit "${entry}", expected <category>=<amount> or <category>=none`);
        }
        requireCategory(ledger, category);
        if (amount === "none") {
          delete budget.category_limits[category];
          changes.push(`Remove ${category} limit`);
        } else {
          budget.category_limits[category] = parsePositiveAmount(amount, "--limit");
          changes.push(`${category} limit ${formatCents(budget.category_limits[category])}`);
        }
      }
      await commit(ctx, updated, changes);
      return;
    }

    case "debt":
    case "debts": {
      if (action === undefined || action === "list") {
        if (rest.length > 0) throw new UsageError(`Unexpected "${rest[0]}" after config debt list`);
        if (ctx.json) printJson(ctx, ledger.debts);
        else ctx.out(renderDebts(ledger));
        return;
      }
      const adding = action === "add";
      const id = adding ? rest[0] : action;
      if (id === undefined) throw new UsageError("config debt add needs an id, e.g. config debt add card");
      if (rest.length > (adding ? 1 : 0)) throw new UsageError(`Unexpected "${rest.at(-1)}" after config debt`);
      const debts = updated.debts;
      let debt = debts.find((candidate) => candidate.id === id);
      const changes: string[] = [];
      if (adding) {
        if (debt !== undefined) throw new UsageError(`Debt "${id}" already exists; change it with "config debt ${id}"`);
        const name = ctx.str("name");
        const account = ctx.str("account");
        const rate = ctx.str("rate");
        if (name === undefined || account === undefined || rate === undefined) {
          throw new UsageError("config debt add needs --name, --account and --rate");
        }
        const accountId = oneOf(account, ACCOUNT_IDS, "account");
        const linked = updated.accounts.find((candidate) => candidate.id === accountId)!;
        if (debts.some((candidate) => candidate.account_id === accountId)) {
          throw new UsageError(`Account ${accountId} already has a debt record`);
        }
        debt = {
          id,
          name,
          type: "credit_card",
          opening_balance_cents: Math.max(0, -linked.opening_balance_cents),
          interest_rate_bps: parseRate(rate, "--rate"),
          min_payment_cents: 0,
          account_id: accountId,
        };
        debts.push(debt);
        changes.push(`Add debt ${id} (${name}) on ${accountId} at ${formatRate(debt.interest_rate_bps)}`);
      } else {
        if (debt === undefined) throw new UsageError(`Unknown debt "${id}". Add it with "fiftyeight config debt add ${id}"`);
        if (ctx.str("account") !== undefined) throw new UsageError("A debt's account can't change; add a new debt instead");
        const name = ctx.str("name");
        const rate = ctx.str("rate");
        if (name !== undefined) {
          debt.name = name;
          changes.push(`Rename ${id} to "${name}"`);
        }
        if (rate !== undefined) {
          debt.interest_rate_bps = parseRate(rate, "--rate");
          changes.push(`${id} interest rate ${formatRate(debt.interest_rate_bps)}`);
        }
      }
      const target = debt;
      const optional = (
        flag: string,
        field: "credit_limit_cents" | "min_payment_bps" | "statement_day" | "payment_due_day",
        parse: (text: string) => number,
        show: (value: number) => string,
        label: string,
      ) => {
        const text = ctx.str(flag);
        if (text === undefined) return;
        if (text === "none") {
          delete target[field];
          changes.push(`${id}: no ${label}`);
        } else {
          target[field] = parse(text);
          changes.push(`${id} ${label} ${show(target[field])}`);
        }
      };
      const day = (flag: string) => (text: string) => {
        const value = Number(text);
        if (!/^\d{1,2}$/.test(text) || value < 1 || value > 31) throw new UsageError(`Invalid ${flag} "${text}", expected a day from 1 to 31`);
        return value;
      };
      const showDay = (value: number) => (value === 31 ? "the last day of the month" : `day ${value}`);
      optional("credit-limit", "credit_limit_cents", (t) => parsePositiveAmount(t, "--credit-limit"), formatCents, "credit limit");
      optional("min-percent", "min_payment_bps", (t) => parseRate(t, "--min-percent"), formatRate, "minimum payment share");
      optional("statement-day", "statement_day", day("--statement-day"), showDay, "statement on");
      optional("due-day", "payment_due_day", day("--due-day"), showDay, "payment due on");
      const minPayment = ctx.str("min-payment");
      if (minPayment !== undefined) {
        target.min_payment_cents = minPayment === "0" ? 0 : parsePositiveAmount(minPayment, "--min-payment");
        changes.push(`${id} fixed minimum payment ${formatCents(target.min_payment_cents)}`);
      }
      if (target.min_payment_bps !== undefined && target.min_payment_bps > 10_000) {
        throw new UsageError("--min-percent can't be more than 100");
      }
      if ((target.statement_day === undefined) !== (target.payment_due_day === undefined)) {
        ctx.info("Set both --statement-day and --due-day to check whether statements are paid in full.");
      }
      if (changes.length === 0) throw new UsageError(`Nothing to change; see "fiftyeight help config"`);
      await commit(ctx, updated, changes);
      return;
    }

    case "category": {
      if (action !== "add") throw new UsageError('config category needs "add"');
      const id = rest[0];
      const name = ctx.str("name");
      const pillar = ctx.str("pillar");
      if (id === undefined || name === undefined || pillar === undefined) {
        throw new UsageError("config category add needs an id, --name and --pillar");
      }
      if (!/^[a-z][a-z0-9_]*$/.test(id)) throw new UsageError(`Invalid category id "${id}"; use lower_snake_case`);
      updated.categories.push({ id, name, pillar: oneOf<Pillar>(pillar, PILLARS, "pillar") });
      await commit(ctx, updated, [`Add category ${id} (${pillar})`]);
      return;
    }

    case "reconciliation": {
      const roundShare = ctx.str("round-share");
      const roundSettlement = ctx.str("round-settlement");
      if (action !== undefined) throw new UsageError(`Unexpected "${action}" after config reconciliation`);
      if (roundShare === undefined && roundSettlement === undefined) {
        if (ctx.json) printJson(ctx, ledger.settings.reconciliation);
        else ctx.out(renderConfig(ledger, ctx.style).split("\n\n")[0]!);
        return;
      }
      const settings = updated.settings.reconciliation;
      const changes: string[] = [];
      const apply = (
        value: string | undefined,
        flag: string,
        field: "user_part_round_down_cents" | "settlement_round_down_cents",
        describe: string,
      ) => {
        if (value === undefined) return;
        if (value === "none") {
          delete settings[field];
          changes.push(`Stop rounding ${describe}`);
          return;
        }
        settings[field] = parsePositiveAmount(value, flag);
        changes.push(`Round ${describe} down to ${formatRand(settings[field])}`);
      };
      apply(roundShare, "--round-share", "user_part_round_down_cents", "your spouse's part of each category");
      apply(roundSettlement, "--round-settlement", "settlement_round_down_cents", "the amount due (writing off the rest)");
      const settledPeriods = new Set(ledger.reconciliations.filter((r) => r.status === "settled").map((r) => r.period_id));
      for (const period of periodsWithSharedActivity(ledger).filter((p) => !settledPeriods.has(p))) {
        const before = computeReconciliation(ledger, period);
        const after = computeReconciliation(updated, period);
        const [was, now] = [before.due_cents ?? before.delta_cents, after.due_cents ?? after.delta_cents];
        if (was !== now) ctx.info(`${period} (open): amount due ${formatCents(was)} → ${formatCents(now)}`);
      }
      await commit(ctx, updated, changes);
      return;
    }

    case "holiday": {
      if (action !== "add") throw new UsageError('config holiday needs "add"');
      const date = parseDate(rest[0] ?? "", "holiday date");
      const holidays = (updated.settings.extra_public_holidays ??= []);
      holidays.push(date);
      holidays.sort();
      await commit(ctx, updated, [`Add public holiday ${date}`]);
      return;
    }

    default:
      throw new UsageError(`Unknown config section "${section}"`);
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
