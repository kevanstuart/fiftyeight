/**
 * Terminal formatting and prompts. Render functions return strings and never
 * write anything themselves, so they can be tested directly.
 */

import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import type { BucketStatus, PeriodStatus, SpendingBucket, StatementBalanceCheck, TransferGroup } from "./budget-engine.ts";
import { matchText } from "./csv-import.ts";
import type { ImportRow, ImportSummary } from "./csv-import.ts";
import { parseIsoDate } from "./dates.ts";
import type { DebtReport, DebtSummary, HoldingsReport, StatementCheck, TrendFigures, TrendReport } from "./reporting.ts";
import type { BasisPoints, Cents, IsoDate, Ledger, Reconciliation, Transaction } from "./types.ts";

// ---------------------------------------------------------------------------
// Style

export interface Style {
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
}

export function createStyle(enabled: boolean): Style {
  const wrap = (code: number) => (text: string) => (enabled ? `\x1b[${code}m${text}\x1b[0m` : text);
  return { bold: wrap(1), dim: wrap(2), red: wrap(31), green: wrap(32), yellow: wrap(33), cyan: wrap(36) };
}

const ANSI = /\x1b\[[0-9;]*m/g;

function visibleLength(text: string): number {
  return text.replace(ANSI, "").length;
}

// ---------------------------------------------------------------------------
// Values

/** `R1,234.56`, or `-R1,234.56` when negative. */
export function formatCents(cents: Cents): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const rand = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}R${rand}.${String(abs % 100).padStart(2, "0")}`;
}

/** `R1`, `R1,000` or `R12.50`: rands without the cents when they are zero. */
export function formatRand(cents: Cents): string {
  return cents % 100 === 0 ? formatCents(cents).slice(0, -3) : formatCents(cents);
}

/** `12,250` or `-1,022.50`: no currency sign, cents only when there are some. */
export function formatPlainAmount(cents: Cents): string {
  return formatRand(cents).replace("R", "");
}

/** `15.8%`, or `–` when unknown. */
export function formatPercent(bps: BasisPoints | null): string {
  return bps === null ? "–" : `${(bps / 100).toFixed(1)}%`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** An interest rate or share to two decimals, dropping trailing zeros: `17.16%`, `5%`. */
export function formatRate(bps: BasisPoints): string {
  return `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
}

/** `24 Dec 2026`. */
export function formatDate(date: IsoDate): string {
  const { year, month, day } = parseIsoDate(date);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** Month overrides as "Dec: 18, Jun: 20". */
export function formatMonthOverrides(overrides: readonly { month: number; payday_day: number }[]): string {
  return [...overrides]
    .sort((a, b) => a.month - b.month)
    .map((override) => `${MONTHS[override.month - 1]}: ${override.payday_day}`)
    .join(", ");
}

/** A progress bar clamped to 0–100%, with `!` when over the limit. */
export function bar(value: Cents, limit: Cents | null, width = 20): string {
  if (limit === null || limit <= 0) return "";
  const ratio = Math.max(0, value) / limit;
  const filled = Math.min(width, Math.round(ratio * width));
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}]${ratio > 1 ? "!" : ""}`;
}

// ---------------------------------------------------------------------------
// Tables

export interface Column {
  header: string;
  align?: "left" | "right";
}

export function table(columns: readonly Column[], rows: readonly (readonly string[])[]): string {
  const widths = columns.map((column, i) =>
    Math.max(visibleLength(column.header), ...rows.map((row) => visibleLength(row[i] ?? ""))),
  );
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, i) => {
        const pad = " ".repeat(Math.max(0, widths[i]! - visibleLength(cell)));
        return columns[i]?.align === "right" ? pad + cell : cell + pad;
      })
      .join("  ")
      .trimEnd();
  return [line(columns.map((column) => column.header)), ...rows.map(line)].join("\n");
}

function indent(text: string, spaces = 2): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? line : " ".repeat(spaces) + line))
    .join("\n");
}

// ---------------------------------------------------------------------------
// Transfers

const TRANSFER_STATUS_TEXT: Record<TransferGroup["status"], string> = {
  paired: "paired",
  awaiting_import: "awaiting import",
  missing_leg: "missing leg",
  unknown_counterparty: "unknown counterparty",
};

const TRANSFER_STATUS_HINT: Record<TransferGroup["status"], string> = {
  paired: "",
  awaiting_import: "the other account's statements aren't imported (expected for savings accounts)",
  missing_leg: "the other account is imported but the matching row is missing",
  unknown_counterparty: "the statement doesn't say which account the money went to or came from",
};

export function renderUnpairedTransfers(groups: readonly TransferGroup[], style: Style): string {
  if (groups.length === 0) return `${style.bold("Unpaired transfers")}\n  All transfers are paired.`;
  const sections: string[] = [style.bold("Unpaired transfers")];
  for (const status of ["missing_leg", "unknown_counterparty", "awaiting_import"] as const) {
    const members = groups.filter((group) => group.status === status);
    if (members.length === 0) continue;
    const colour = status === "awaiting_import" ? style.dim : style.yellow;
    sections.push(indent(`${colour(`${TRANSFER_STATUS_TEXT[status]} (${members.length})`)}: ${TRANSFER_STATUS_HINT[status]}`));
    sections.push(
      indent(
        table(
          [{ header: "Date" }, { header: "Amount", align: "right" }, { header: "From" }, { header: "To" }, { header: "Group" }],
          members.map((group) => [
            group.date,
            formatCents(group.amount_cents),
            group.from_account ?? "?",
            group.to_account ?? "?",
            group.group_id,
          ]),
        ),
        4,
      ),
    );
  }
  return sections.join("\n");
}

// ---------------------------------------------------------------------------
// Status

const BUCKET_TITLES: Record<SpendingBucket, string> = {
  fixed: "Fixed obligations",
  variable: "Variable pool",
  debt: "Debt",
  other: "Other",
  fees: "Bank fees",
};

function renderBucket(bucket: SpendingBucket, status: PeriodStatus, style: Style): string | undefined {
  const categories = status.categories.filter((category) => category.bucket === bucket);
  const totals: BucketStatus = status.buckets[bucket];
  if (categories.length === 0) return undefined;
  const left = (remaining: Cents | null) =>
    remaining === null ? "" : remaining < 0 ? style.red(formatCents(remaining)) : formatCents(remaining);
  const rows = categories.map((category) => [
    category.name,
    formatCents(category.cash_cents),
    category.spouse_part_cents === 0 ? "" : formatCents(category.spouse_part_cents),
    category.spouse_paid_cents === 0 ? "" : formatCents(category.spouse_paid_cents),
    formatCents(category.display_spent_cents),
    category.limit_cents === null ? "" : formatCents(category.limit_cents),
    bar(category.spent_cents, category.limit_cents, 12),
    left(category.remaining_cents),
  ]);
  rows.push([
    style.bold("Total"),
    style.bold(formatCents(totals.cash_cents)),
    totals.spouse_part_cents === 0 ? "" : style.bold(formatCents(totals.spouse_part_cents)),
    "",
    style.bold(formatCents(totals.display_spent_cents)),
    totals.limit_cents === null ? "" : style.bold(formatCents(totals.limit_cents)),
    bar(totals.spent_cents, totals.limit_cents, 12),
    left(totals.remaining_cents),
  ]);
  return [
    style.bold(BUCKET_TITLES[bucket]),
    indent(
      table(
        [
          { header: "Category" },
          { header: "Cash paid", align: "right" },
          { header: "Spouse's part", align: "right" },
          { header: "Spouse paid", align: "right" },
          { header: "Your share", align: "right" },
          { header: "Limit", align: "right" },
          { header: "" },
          { header: "Left", align: "right" },
        ],
        rows,
      ),
    ),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Debt

function shortDate(date: IsoDate): string {
  return formatDate(date).replace(/ \d{4}$/, "");
}

function renderStatement(check: StatementCheck, style: Style): string {
  const head = `${formatCents(check.balance_cents)} on ${shortDate(check.statement_date)}, due ${shortDate(check.due_date)}`;
  switch (check.state) {
    case "nothing_due":
      return `${head} · nothing due`;
    case "paid_in_full":
      return `${head} · ${style.green("✓ paid in full, no interest on purchases")}`;
    case "due":
      return `${head} · paid ${formatCents(check.paid_cents)} · ${formatCents(check.remaining_cents)} still to pay`;
    case "short":
      return `${head} · ${style.red(`✗ ${formatCents(check.remaining_cents)} short: interest is charged on purchases`)}`;
  }
}

/** The Debt section of `status`: each debt's position, then the paydown target and payoff estimate. */
export function renderDebtStatus(summary: DebtSummary, style: Style): string | undefined {
  if (summary.debts.length === 0) return undefined;
  const sections = summary.debts.map((debt) => {
    const terms = [formatRate(debt.interest_rate_bps)];
    if (debt.credit_limit_cents !== null) terms.push(`limit ${formatCents(debt.credit_limit_cents)}`);
    const rows: string[][] = [];
    const usage =
      debt.credit_limit_cents === null
        ? ""
        : `  (${formatPercent(debt.utilisation_bps)} of limit, ${formatCents(debt.available_cents ?? 0)} available)`;
    rows.push(["Owed", `${formatCents(debt.owed_cents)}${usage}`]);
    if (debt.statement !== null) rows.push(["Last statement", renderStatement(debt.statement, style)]);
    const net = debt.net_paydown_cents;
    const direction = net > 0 ? `down ${formatCents(net)}` : net < 0 ? style.red(`up ${formatCents(-net)}`) : "no change";
    rows.push(["This period", `charged ${formatCents(debt.charges_cents)} · paid ${formatCents(debt.paydowns_cents)} · ${direction}`]);
    if (debt.minimum_due_cents > 0) {
      rows.push(["Minimum due", `${formatCents(debt.minimum_due_cents)} ${debt.minimum_met ? style.green("✓ paid") : "not paid yet"}`]);
    }
    if (debt.interest_charged_cents > 0) {
      rows.push(["Interest", style.red(`${formatCents(debt.interest_charged_cents)} charged this period`)]);
    }
    if (debt.cash_advance_fee_count > 0) {
      const fees = debt.cash_advance_fee_count === 1 ? "1 cash advance fee" : `${debt.cash_advance_fee_count} cash advance fees`;
      rows.push(["Cash advances", style.yellow(`${fees}: those transactions accrue interest from the day they're made`)]);
    }
    const lines = [`${style.bold(debt.name)}  ·  ${terms.join(" · ")}`, indent(table([{ header: "" }, { header: "" }], rows).replace(/^\s*\n/, ""))];
    if (debt.warnings.length > 0) lines.push(...debt.warnings.map((warning) => `  ${style.yellow(warning)}`));
    return lines.join("\n");
  });
  if (summary.paydown_target_cents !== null) {
    const met = summary.net_paydown_cents >= summary.paydown_target_cents;
    const progress = `${formatCents(Math.max(0, summary.net_paydown_cents))} of ${formatCents(summary.paydown_target_cents)}`;
    sections.push(`${style.bold("Paydown target")}: ${progress} ${met ? style.green("✓") : bar(Math.max(0, summary.net_paydown_cents), summary.paydown_target_cents, 12)}`);
  }
  if (summary.payoff_period !== null) sections.push(`At this period's paydown, clear by ${summary.payoff_period}`);
  return sections.join("\n");
}

/** Month-by-month debt movements for `trends`, limited to `periods`. */
export function renderDebtTrend(report: DebtReport, periods: readonly string[], style: Style): string | undefined {
  const wanted = new Set(periods);
  const tables = report.debts.map((debt) => {
    const rows = debt.periods
      .filter((period) => wanted.has(period.period_id))
      .map((period) => [
        period.period_id,
        formatCents(period.charges_cents),
        formatCents(period.paydowns_cents),
        period.net_change_cents > 0 ? style.red(formatCents(period.net_change_cents)) : formatCents(period.net_change_cents),
        period.owed_end_cents === null ? "–" : formatCents(period.owed_end_cents),
      ]);
    if (rows.length === 0) return undefined;
    return [
      `${style.bold(debt.name)} ${style.dim("(net change: positive means the debt grew)")}`,
      indent(
        table(
          [
            { header: "Period" },
            { header: "Charged", align: "right" },
            { header: "Paid", align: "right" },
            { header: "Net change", align: "right" },
            { header: "Owed at end", align: "right" },
          ],
          rows,
        ),
      ),
    ].join("\n");
  });
  const present = tables.filter((text): text is string => text !== undefined);
  return present.length === 0 ? undefined : present.join("\n\n");
}

export function renderStatus(status: PeriodStatus, style: Style, debts?: DebtSummary): string {
  const lines: string[] = [];
  const header = [style.bold(`Budget period ${status.period_id}`)];
  if (status.bounds !== null) {
    header.push(`${formatDate(status.bounds.start)} – ${formatDate(status.bounds.end)}`);
    if (status.burn !== null) header.push(`day ${status.burn.days_elapsed} of ${status.burn.days_total}`);
  }
  lines.push(header.join("  ·  "));
  const expected = status.income_expected_cents === null ? "" : ` of ${formatCents(status.income_expected_cents)} expected`;
  lines.push(`Income: ${formatCents(status.income_cents)}${expected}`);
  lines.push(
    `Spending (your share): ${formatCents(status.spending_cents)}  ·  cash out of your accounts: ${formatCents(status.spending_cash_cents)}`,
  );

  for (const bucket of ["fixed", "variable", "debt", "fees", "other"] as const) {
    const section = renderBucket(bucket, status, style);
    if (section !== undefined) lines.push("", section);
  }

  if (status.burn !== null) {
    const burn = status.burn;
    const parts = [`${formatCents(burn.daily_burn_cents)}/day`, `projected ${formatCents(burn.projected_cents)}`];
    if (burn.daily_allowance_cents !== null) {
      const days = burn.days_remaining + (burn.days_elapsed === 0 ? 0 : 1);
      const allowance = formatCents(burn.daily_allowance_cents);
      parts.push(
        burn.daily_allowance_cents < 0
          ? style.red(`over by ${formatCents(-(burn.remaining_cents ?? 0))}`)
          : `${allowance}/day left for ${days} day${days === 1 ? "" : "s"}`,
      );
    } else if (burn.remaining_cents !== null) {
      parts.push(`ended with ${formatCents(burn.remaining_cents)} left`);
    }
    lines.push("", `${style.bold("Variable burn")}: ${parts.join("  ·  ")}`);
  }

  const savings = status.savings;
  const target =
    savings.target_cents === null
      ? "no target set"
      : `${formatCents(savings.total_cents)} of ${formatCents(savings.target_cents)} (${formatPercent(savings.progress_bps)}) ${bar(savings.total_cents, savings.target_cents, 12)}`;
  lines.push("", `${style.bold("Savings")}: ${target}`);
  const savingsRows: string[][] = [];
  for (const { category_id, cents } of savings.contributions_by_category) {
    savingsRows.push([`Contributions (${category_id})`, formatCents(cents)]);
  }
  for (const account of savings.by_account) {
    if (account.in_cents !== 0) savingsRows.push([`Transfers to ${account.account_id}`, formatCents(account.in_cents)]);
    if (account.out_cents !== 0) savingsRows.push([`Withdrawals from ${account.account_id}`, formatCents(-account.out_cents)]);
  }
  if (savingsRows.length > 0) lines.push(indent(table([{ header: "" }, { header: "", align: "right" }], savingsRows).replace(/^\s*\n/, "")));

  const debtSection = debts === undefined ? undefined : renderDebtStatus(debts, style);
  if (debtSection !== undefined) lines.push("", debtSection);

  const surplus = status.surplus_cents < 0 ? style.red(formatCents(status.surplus_cents)) : style.green(formatCents(status.surplus_cents));
  lines.push("", `${style.bold("Surplus")}: ${surplus}  ·  savings rate ${formatPercent(status.savings_rate_bps)}`);
  lines.push(
    "",
    `Transfers: ${status.transfers.paired_count} paired, ${status.transfers.unpaired.length} unpaired`,
  );
  if (status.transfers.unpaired.length > 0) lines.push(renderUnpairedTransfers(status.transfers.unpaired, style));
  if (status.warnings.length > 0) {
    lines.push("", style.yellow("Warnings"), ...status.warnings.map((warning) => `  - ${warning}`));
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Reconciliation

export function renderReconciliation(
  reconciliation: Reconciliation,
  settings: Ledger["settings"]["reconciliation"],
  style: Style,
): string {
  const spouseShare = 10_000 - settings.user_share_bps;
  const userPart = reconciliation.user_part_cents ?? Math.round((reconciliation.user_paid_shared_cents * spouseShare) / 10_000);
  const spousePart =
    reconciliation.spouse_part_cents ??
    Math.round((reconciliation.spouse_paid_shared_cents * settings.spouse_paid_user_share_bps) / 10_000);
  const writtenOff = reconciliation.written_off_cents ?? 0;
  const due = reconciliation.due_cents ?? reconciliation.delta_cents;
  const settlementRounding = settings.settlement_round_down_cents;
  const state =
    reconciliation.status === "settled"
      ? style.green(`settled ${reconciliation.finalized_at?.slice(0, 10) ?? ""}`.trim())
      : style.yellow("open");
  const rows = [
    ["Shared costs you paid", formatCents(reconciliation.user_paid_shared_cents), `× ${formatPercent(spouseShare)}`, formatCents(userPart)],
    [
      "Shared costs your spouse paid",
      formatCents(reconciliation.spouse_paid_shared_cents),
      `× ${formatPercent(settings.spouse_paid_user_share_bps)}`,
      formatCents(-spousePart),
    ],
    ["Brought forward", "", "", formatCents(reconciliation.brought_forward_cents)],
    [style.bold("Delta"), "", "", style.bold(formatCents(reconciliation.delta_cents))],
  ];
  if (settlementRounding !== undefined || writtenOff !== 0) {
    const label = settlementRounding === undefined ? "Due" : `Due (rounded down to ${formatRand(settlementRounding)})`;
    rows.push([style.bold(label), "", "", style.bold(formatCents(due))]);
    rows.push(["Written off", "", "", formatCents(writtenOff)]);
  }
  if (reconciliation.status === "settled") {
    rows.push(["Settled", "", "", formatCents(reconciliation.settled_cents)]);
    rows.push([style.bold("Carried forward"), "", "", style.bold(formatCents(reconciliation.carried_forward_cents))]);
  }
  const outcome = reconciliation.status === "settled" ? reconciliation.carried_forward_cents : due;
  const verdict =
    outcome > 0
      ? `Your spouse owes you ${formatCents(outcome)}`
      : outcome < 0
        ? `You owe your spouse ${formatCents(-outcome)}`
        : "All square";
  return [
    `${style.bold(`Reconciliation ${reconciliation.period_id}`)}  (${state})`,
    style.dim(
      `Delta = you paid × ${spouseShare / 100}%` +
        (settings.user_part_round_down_cents === undefined
          ? ""
          : ` (each category rounded down to ${formatRand(settings.user_part_round_down_cents)})`) +
        ` − spouse paid × ${settings.spouse_paid_user_share_bps / 100}% + brought forward`,
    ),
    indent(
      table(
        [{ header: "" }, { header: "Amount", align: "right" }, { header: "Share" }, { header: "Owed to you", align: "right" }],
        rows,
      ),
    ),
    reconciliation.status === "settled" ? `${verdict}, carried into the next period.` : `${verdict}.`,
  ].join("\n");
}

/**
 * Plain text to paste into a chat: your spouse's part of each category of
 * shared costs you paid, the total, and the amount due as DIFF (negative when
 * you owe your spouse). Whole rands print without cents.
 */
export function renderWhatsApp(reconciliation: Reconciliation, ledger: Pick<Ledger, "categories" | "settings">): string {
  const names = new Map(ledger.categories.map((category) => [category.id, category.name]));
  const spouseShare = 10_000 - ledger.settings.reconciliation.user_share_bps;
  const userPart = reconciliation.user_part_cents ?? Math.round((reconciliation.user_paid_shared_cents * spouseShare) / 10_000);
  const lines = reconciliation.user_part_lines ?? [{ category: "Shared costs", paid_cents: reconciliation.user_paid_shared_cents, part_cents: userPart }];
  return [
    "Monthly:",
    ...lines.map((line) => `${names.get(line.category) ?? line.category}: ${formatPlainAmount(line.part_cents)}`),
    `TOTAL: ${formatPlainAmount(userPart)}`,
    `DIFF: ${formatPlainAmount(reconciliation.due_cents ?? reconciliation.delta_cents)}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Transactions

const DESCRIPTION_WIDTH = 48;

/** Type and description without times and account masks, as rules see them. */
function transactionText(transaction: Transaction): string {
  const text = matchText({ tx_type: transaction.tx_type ?? "", description: transaction.description_raw }) || "–";
  return text.length > DESCRIPTION_WIDTH ? `${text.slice(0, DESCRIPTION_WIDTH - 1)}…` : text;
}

/**
 * The newest-first list from `findTransactions`, showing the first `shown`.
 * The footer counts and totals every match, not just the rows shown.
 */
export function renderTransactions(
  matches: readonly Transaction[],
  shown: number,
  ledger: Pick<Ledger, "categories">,
  style: Style,
): string {
  if (matches.length === 0) return "No matching transactions.";
  const names = new Map(ledger.categories.map((category) => [category.id, category.name]));
  const rows = matches.slice(0, shown).map((transaction) => {
    const amount = formatCents(transaction.amount_cents);
    return [
      transaction.posted_date,
      transaction.account_id,
      transaction.amount_cents < 0 ? amount : style.green(amount),
      transaction.kind,
      transaction.category === undefined ? "" : (names.get(transaction.category) ?? transaction.category),
      transaction.split ?? "",
      transaction.budget_period,
      transactionText(transaction) + (transaction.source === "manual" ? ` ${style.yellow("(manual)")}` : ""),
      style.dim(transaction.id),
    ];
  });
  const total = formatCents(matches.reduce((sum, transaction) => sum + transaction.amount_cents, 0));
  const count = matches.length === 1 ? "1 transaction" : `${matches.length} transactions`;
  const footer =
    shown < matches.length
      ? `Showing the newest ${shown} of ${count}; total of all ${matches.length}: ${total}`
      : `${count}, total ${total}`;
  return [
    table(
      [
        { header: "Posted" },
        { header: "Account" },
        { header: "Amount", align: "right" },
        { header: "Kind" },
        { header: "Category" },
        { header: "Split" },
        { header: "Period" },
        { header: "Description" },
        { header: "Id" },
      ],
      rows,
    ),
    "",
    footer,
  ].join("\n");
}

export function renderSettlementChoices(settlements: readonly Transaction[]): string {
  if (settlements.length === 0) return "No unassigned settlement payments.";
  return [
    "Unassigned settlement payments:",
    indent(
      table(
        [{ header: "#" }, { header: "Date" }, { header: "Amount", align: "right" }, { header: "Period" }, { header: "Description" }, { header: "Id" }],
        settlements.map((transaction, i) => [
          String(i + 1),
          transaction.posted_date,
          formatCents(transaction.amount_cents),
          transaction.budget_period,
          transaction.description_raw,
          transaction.id,
        ]),
      ),
    ),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Import

export function describeRow(row: Pick<ImportRow, "posted_date" | "amount_cents" | "tx_type" | "description">): string {
  const text = row.tx_type === row.description ? row.tx_type : `${row.tx_type} ${row.description}`.trim();
  return `${row.posted_date}  ${formatCents(row.amount_cents)}  ${text.replace(/\s+/g, " ")}`;
}

export function renderImportSummary(summary: ImportSummary, unpaired: readonly TransferGroup[], style: Style): string {
  const lines = [
    style.bold(`Import into ${summary.account_id}`) +
      (summary.balance_checked
        ? style.green("  (balance check passed)")
        : summary.stated_opening_balance_cents !== undefined
          ? style.yellow("  (opening taken from the closing balance)")
          : style.yellow("  (no balance check)")),
  ];
  if (summary.stated_opening_balance_cents !== undefined && summary.opening_balance_cents !== undefined) {
    lines.push(
      `  Opening balance ${formatCents(summary.opening_balance_cents)} (closing balance less every row); ` +
        `the file says ${formatCents(summary.stated_opening_balance_cents)}.`,
    );
  }
  const rows: string[][] = [
    ["Statement rows", String(summary.rows)],
    ["Imported", String(summary.imported)],
    ["Already in the ledger", String(summary.already_imported)],
    ["Pending (not imported)", `${summary.pending_skipped.count} (${formatCents(summary.pending_skipped.total_cents)})`],
    ["Repeats kept", String(summary.duplicates_kept.length)],
    ["Repeats skipped", String(summary.duplicates_skipped.length)],
    ["Skipped by you", String(summary.skipped.length)],
    ["Unclassified (not imported)", String(summary.unclassified.length)],
    ["Transfers paired", String(summary.transfers_paired)],
    ["Transfers unpaired", String(summary.transfers_unpaired)],
  ];
  lines.push(indent(table([{ header: "" }, { header: "", align: "right" }], rows).replace(/^\s*\n/, "")));
  if (summary.unclassified.length > 0) {
    lines.push("", style.yellow("Unclassified rows (add a rule with `fiftyeight config rule add`, then import again):"));
    lines.push(...summary.unclassified.map((row) => `  ${describeRow(row)}`));
  }
  if (unpaired.length > 0) lines.push("", renderUnpairedTransfers(unpaired, style));
  return lines.join("\n");
}

/** The ledger balance against the statement's, with the likeliest cause of a gap. */
export function renderBalanceCheck(check: StatementBalanceCheck, leftOut: number, style: Style): string {
  const { opening, closing } = check;
  if (check.matches) {
    return style.green(`Balance matches the statement: ${formatCents(closing.ledger_cents)} on ${formatDate(closing.date)}`);
  }
  const lines = [
    style.yellow(
      `Balance differs from the statement on ${formatDate(closing.date)}: ledger ${formatCents(closing.ledger_cents)}, ` +
        `statement ${formatCents(closing.statement_cents)} (${formatCents(closing.difference_cents)})`,
    ),
  ];
  if (check.explained_by_left_out) {
    lines.push(`  The difference is the ${leftOut} row(s) left out of this import.`);
  } else if (opening.difference_cents !== 0) {
    lines.push(
      `  The ledger is already off when the statement starts: ${formatCents(opening.ledger_cents)} against ` +
        `${formatCents(opening.statement_cents)} on ${formatDate(opening.date)}. ` +
        "Is a statement missing, or the opening balance wrong?",
    );
  } else {
    lines.push("  Look for rows from another statement on the same dates, or a transfer counted twice.");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Trends and holdings

const TREND_COLUMNS: Column[] = [
  { header: "Period" },
  { header: "Income", align: "right" },
  { header: "Fixed", align: "right" },
  { header: "Variable", align: "right" },
  { header: "Debt", align: "right" },
  { header: "Fees", align: "right" },
  { header: "Spending", align: "right" },
  { header: "Savings", align: "right" },
  { header: "Surplus", align: "right" },
  { header: "Rate", align: "right" },
];

function trendRow(label: string, figures: TrendFigures): string[] {
  return [
    label,
    formatCents(figures.income_cents),
    formatCents(figures.fixed_cents),
    formatCents(figures.variable_cents),
    formatCents(figures.debt_cents),
    formatCents(figures.fees_cents),
    formatCents(figures.spending_cents),
    formatCents(figures.savings_cents),
    formatCents(figures.surplus_cents),
    formatPercent(figures.savings_rate_bps),
  ];
}

export function renderTrends(report: TrendReport, title: string, style: Style): string {
  if (report.years.length === 0) return `${style.bold(title)}\n  No data.`;
  return report.years
    .map((year) => {
      const rows = year.months.map((month) => trendRow(month.period_id, month));
      rows.push(trendRow(style.bold("Total"), year.totals), trendRow("Avg/month", year.monthly_average));
      return `${style.bold(`${title} ${year.year}`)}  ${style.dim(`(${year.first_period} – ${year.last_period})`)}\n${indent(table(TREND_COLUMNS, rows))}`;
    })
    .join("\n\n");
}

export function renderHoldings(report: HoldingsReport, style: Style): string {
  const lines = [style.bold(`Balances on ${formatDate(report.as_of)}`)];
  lines.push(
    indent(
      table(
        [{ header: "Account" }, { header: "Type" }, { header: "Balance", align: "right" }],
        [
          ...report.accounts.map((account) => [account.name, account.type, formatCents(account.balance_cents)]),
          ["Liquid assets", "", formatCents(report.liquid_assets_cents)],
          ["Credit cards", "", formatCents(report.card_balance_cents)],
          [style.bold("Net liquid"), "", style.bold(formatCents(report.net_liquid_cents))],
        ],
      ),
    ),
  );
  if (report.holdings.length > 0) {
    lines.push("", `${style.bold("External holdings")} ${style.dim("(locked, never counted as liquid)")}`);
    lines.push(
      indent(
        table(
          [
            { header: "Holding" },
            { header: "Value", align: "right" },
            { header: "Valued" },
            { header: "Change", align: "right" },
            { header: "Unlocks" },
          ],
          report.holdings.map((holding) => [
            `${holding.name} (${holding.provider})`,
            holding.value_cents === null ? "–" : formatCents(holding.value_cents),
            holding.valued_on ?? "–",
            holding.change_cents === null ? "" : formatCents(holding.change_cents),
            holding.locked_until === null
              ? ""
              : holding.locked
                ? `${holding.locked_until} (${holding.months_until_unlock} months)`
                : `${holding.locked_until} (unlocked)`,
          ]),
        ),
      ),
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Config

export function renderConfig(ledger: Ledger, style: Style): string {
  const { settings } = ledger;
  const sections: string[] = [];
  sections.push(
    `${style.bold("Reconciliation")}: you pay ${formatPercent(settings.reconciliation.user_share_bps)} of shared costs you paid, ` +
      `${formatPercent(settings.reconciliation.spouse_paid_user_share_bps)} of those your spouse paid` +
      (settings.reconciliation.user_part_round_down_cents === undefined
        ? ""
        : `; your spouse's part rounded down to ${formatRand(settings.reconciliation.user_part_round_down_cents)} per category`) +
      (settings.reconciliation.settlement_round_down_cents === undefined
        ? ""
        : `; amount due rounded down to ${formatRand(settings.reconciliation.settlement_round_down_cents)}, the rest written off`),
  );
  sections.push(
    `${style.bold("Accounts")}\n${indent(
      table(
        [
          { header: "Id" },
          { header: "Name" },
          { header: "Type" },
          { header: "Status" },
          { header: "Suffix" },
          { header: "Savings" },
          { header: "Opening", align: "right" },
          { header: "Opened" },
        ],
        ledger.accounts.map((account) => [
          account.id,
          account.name,
          account.type,
          account.status,
          account.number_suffix ?? "",
          account.counts_toward_savings ? "yes" : "no",
          formatCents(account.opening_balance_cents),
          account.opening_date,
        ]),
      ),
    )}`,
  );
  sections.push(
    `${style.bold("Pay schedules")}\n${
      settings.pay_schedules.length === 0
        ? "  None. Add one with `fiftyeight config schedule add`."
        : indent(
            table(
              [
                { header: "#" },
                { header: "Source" },
                { header: "Day" },
                { header: "From" },
                { header: "Until" },
                { header: "Month overrides" },
              ],
              settings.pay_schedules.map((schedule, i) => [
                String(i + 1),
                schedule.source,
                String(schedule.payday_day),
                schedule.effective_from,
                schedule.effective_until ?? "",
                formatMonthOverrides(schedule.month_overrides ?? []),
              ]),
            ),
          )
    }`,
  );
  const holidays = settings.extra_public_holidays ?? [];
  sections.push(`${style.bold("Extra public holidays")}: ${holidays.length === 0 ? "none" : holidays.join(", ")}`);
  sections.push(
    `${style.bold("Categories")}\n${indent(
      table(
        [{ header: "Id" }, { header: "Name" }, { header: "Pillar" }],
        ledger.categories.map((category) => [category.id, category.name, category.pillar]),
      ),
    )}`,
  );
  sections.push(`${style.bold("Debts")}\n${renderDebts(ledger)}`);
  sections.push(`${style.bold("Categorization rules")} ${style.dim("(first match wins)")}\n${renderRules(ledger)}`);
  return sections.join("\n\n");
}

/** Debt records and their terms, for `config debt` and `config show`. */
export function renderDebts(ledger: Pick<Ledger, "debts">): string {
  if (ledger.debts.length === 0) return "  None. Add one with `fiftyeight config debt add`.";
  const day = (value: number | undefined) => (value === undefined ? "" : value === 31 ? "last" : String(value));
  return indent(
    table(
      [
        { header: "Id" },
        { header: "Name" },
        { header: "Account" },
        { header: "Rate", align: "right" },
        { header: "Limit", align: "right" },
        { header: "Minimum" },
        { header: "Statement" },
        { header: "Due" },
      ],
      ledger.debts.map((debt) => {
        const minimum = [
          debt.min_payment_bps === undefined ? undefined : formatRate(debt.min_payment_bps),
          debt.min_payment_cents > 0 || debt.min_payment_bps === undefined ? formatCents(debt.min_payment_cents) : undefined,
        ].filter(Boolean);
        return [
          debt.id,
          debt.name,
          debt.account_id ?? "",
          formatRate(debt.interest_rate_bps),
          debt.credit_limit_cents === undefined ? "" : formatCents(debt.credit_limit_cents),
          minimum.join(", at least "),
          day(debt.statement_day),
          day(debt.payment_due_day),
        ];
      }),
    ),
  );
}

export function renderRules(ledger: Ledger): string {
  const rules = ledger.settings.categorization_rules;
  if (rules.length === 0) return "  None. Add one with `fiftyeight config rule add`.";
  return indent(
    table(
      [{ header: "#" }, { header: "Match" }, { header: "Kind" }, { header: "Category" }, { header: "Split" }, { header: "Direction" }, { header: "Counterparty" }],
      rules.map((rule, i) => [
        String(i + 1),
        rule.match,
        rule.kind,
        rule.category ?? "",
        rule.split ?? "",
        rule.direction ?? "",
        rule.counterparty_account_id ?? "",
      ]),
    ),
  );
}

// ---------------------------------------------------------------------------
// Prompts

export interface Choice<T extends string = string> {
  value: T;
  label: string;
}

export interface Prompter {
  ask(question: string, defaultValue?: string): Promise<string>;
  confirm(question: string, defaultValue: boolean): Promise<boolean>;
  choose<T extends string>(question: string, choices: readonly Choice<T>[], defaultValue?: T): Promise<T>;
  /** Several choices by number (`1,3`), or none. */
  chooseMany<T extends string>(question: string, choices: readonly Choice<T>[]): Promise<T[]>;
  close(): void;
}

/** Turns an answer into a choice: its number, or its value typed out. */
export function matchChoice<T extends string>(answer: string, choices: readonly Choice<T>[]): T | undefined {
  const trimmed = answer.trim();
  const index = Number(trimmed);
  if (Number.isInteger(index) && index >= 1 && index <= choices.length) return choices[index - 1]!.value;
  return choices.find((choice) => choice.value.toLowerCase() === trimmed.toLowerCase())?.value;
}

/** Prompts on a terminal with `node:readline/promises`. */
export function createTerminalPrompter(input: Readable, output: Writable): Prompter {
  const rl = createInterface({ input, output });
  const write = (text: string) => output.write(`${text}\n`);
  const ask = async (question: string, defaultValue?: string): Promise<string> => {
    const answer = (await rl.question(defaultValue === undefined ? `${question} ` : `${question} [${defaultValue}] `)).trim();
    return answer === "" ? (defaultValue ?? "") : answer;
  };
  const list = (choices: readonly Choice[]) => choices.forEach((choice, i) => write(`  ${i + 1}. ${choice.label}`));

  return {
    ask,
    async confirm(question, defaultValue) {
      for (;;) {
        const answer = (await rl.question(`${question} ${defaultValue ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
        if (answer === "") return defaultValue;
        if (answer === "y" || answer === "yes") return true;
        if (answer === "n" || answer === "no") return false;
      }
    },
    async choose(question, choices, defaultValue) {
      write(question);
      list(choices);
      for (;;) {
        const answer = await ask(">", defaultValue);
        const value = matchChoice(answer, choices);
        if (value !== undefined) return value;
        write(`Choose 1–${choices.length}.`);
      }
    },
    async chooseMany(question, choices) {
      write(question);
      list(choices);
      for (;;) {
        const answer = (await rl.question("Numbers separated by commas (blank for none): ")).trim();
        if (answer === "") return [];
        const values = answer.split(/[\s,]+/).map((part) => matchChoice(part, choices));
        if (values.every((value) => value !== undefined)) return [...new Set(values as (typeof choices)[number]["value"][])];
        write(`Choose numbers from 1–${choices.length}.`);
      }
    },
    close: () => rl.close(),
  };
}
