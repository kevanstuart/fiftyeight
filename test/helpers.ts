import { readFile } from "node:fs/promises";
import { createLedger } from "../src/ledger.ts";
import type { Ledger, PaySchedule, Transaction } from "../src/types.ts";

const FIXTURE_URL = new URL("./fixtures/valid-ledger.json", import.meta.url);

/** A fresh copy of the made-up valid ledger fixture. */
export async function loadFixture(): Promise<Ledger> {
  return JSON.parse(await readFile(FIXTURE_URL, "utf8")) as Ledger;
}

// Mutations deliberately break the Ledger type, so they work on untyped JSON.
type Json = any;

export interface BrokenLedgerCase {
  name: string;
  /** Mutates a fresh copy of the valid fixture in place. */
  breakLedger: (ledger: Json) => void;
  /** JSON Pointer the validation issue must point at. */
  expectedPath: string;
}

/** Each case breaks one rule written in the JSON schema. */
export const SCHEMA_RULE_CASES: BrokenLedgerCase[] = [
  {
    name: "wrong schema version",
    breakLedger: (l) => (l.schema_version = 2),
    expectedPath: "/schema_version",
  },
  {
    name: "non-integer amount",
    breakLedger: (l) => (l.transactions[0].amount_cents = 12.5),
    expectedPath: "/transactions/0/amount_cents",
  },
  {
    name: "unknown account id",
    breakLedger: (l) => (l.transactions[0].account_id = "savings_pocket"),
    expectedPath: "/transactions/0/account_id",
  },
  {
    name: "unknown field",
    breakLedger: (l) => (l.transactions[0].memo = "not in the schema"),
    expectedPath: "/transactions/0",
  },
  {
    name: "expense without a split",
    breakLedger: (l) => delete l.transactions[1].split,
    expectedPath: "/transactions/1",
  },
  {
    name: "split on a non-expense",
    breakLedger: (l) => (l.transactions[0].split = "solo"),
    expectedPath: "/transactions/0",
  },
  {
    name: "income without a category",
    breakLedger: (l) => delete l.transactions[0].category,
    expectedPath: "/transactions/0",
  },
  {
    name: "transfer without a group",
    breakLedger: (l) => delete l.transactions[5].transfer_group_id,
    expectedPath: "/transactions/5",
  },
  {
    name: "transfer group on a non-transfer",
    breakLedger: (l) => (l.transactions[0].transfer_group_id = "g9"),
    expectedPath: "/transactions/0",
  },
  {
    name: "dedupe hash without an occurrence",
    breakLedger: (l) => delete l.transactions[1].dedupe_occurrence,
    expectedPath: "/transactions/1",
  },
  {
    name: "malformed dedupe hash",
    breakLedger: (l) => (l.transactions[1].dedupe_hash = "ABC123"),
    expectedPath: "/transactions/1/dedupe_hash",
  },
  {
    name: "date that does not exist",
    breakLedger: (l) => (l.transactions[0].posted_date = "2026-02-30"),
    expectedPath: "/transactions/0/posted_date",
  },
  {
    name: "invalid budget period",
    breakLedger: (l) => (l.budget_periods[0].id = "2026-13"),
    expectedPath: "/budget_periods/0/id",
  },
  {
    name: "negative category limit",
    breakLedger: (l) => (l.budget_periods[0].category_limits.groceries = -1),
    expectedPath: "/budget_periods/0/category_limits/groceries",
  },
  {
    name: "split share above 100%",
    breakLedger: (l) => (l.settings.reconciliation.user_share_bps = 10001),
    expectedPath: "/settings/reconciliation/user_share_bps",
  },
  {
    name: "settled reconciliation without finalized_at",
    breakLedger: (l) => delete l.reconciliations[0].finalized_at,
    expectedPath: "/reconciliations/0",
  },
  {
    name: "counterparty on a non-transfer",
    breakLedger: (l) => (l.transactions[0].counterparty_account_id = "mm_general"),
    expectedPath: "/transactions/0",
  },
  {
    name: "malformed account number suffix",
    breakLedger: (l) => (l.accounts[0].number_suffix = "45"),
    expectedPath: "/accounts/0/number_suffix",
  },
  {
    name: "expense rule without a split",
    breakLedger: (l) => delete l.settings.categorization_rules[1].split,
    expectedPath: "/settings/categorization_rules/1",
  },
  {
    name: "rule with an unknown direction",
    breakLedger: (l) => (l.settings.categorization_rules[0].direction = "sideways"),
    expectedPath: "/settings/categorization_rules/0/direction",
  },
  {
    name: "malformed extra public holiday",
    breakLedger: (l) => (l.settings.extra_public_holidays = ["2026-11-31"]),
    expectedPath: "/settings/extra_public_holidays/0",
  },
  {
    name: "missing top-level collection",
    breakLedger: (l) => delete l.external_holdings,
    expectedPath: "",
  },
];

/** Each case passes the JSON schema but breaks a cross-record ledger rule. */
export const LEDGER_RULE_CASES: BrokenLedgerCase[] = [
  {
    name: "duplicate transaction id",
    breakLedger: (l) => (l.transactions[2].id = "t1"),
    expectedPath: "/transactions/2/id",
  },
  {
    name: "duplicate reconciliation period",
    breakLedger: (l) => l.reconciliations.push(structuredClone(l.reconciliations[0])),
    expectedPath: "/reconciliations/1/period_id",
  },
  {
    name: "pay schedule ending before it starts",
    breakLedger: (l) => (l.settings.pay_schedules[0].effective_until = "2024-12-31"),
    expectedPath: "/settings/pay_schedules/0/effective_until",
  },
  {
    name: "overlapping pay schedules",
    breakLedger: (l) => (l.settings.pay_schedules[0].effective_until = "2026-12-01"),
    expectedPath: "/settings/pay_schedules/1/effective_from",
  },
  {
    name: "open-ended pay schedule followed by another",
    breakLedger: (l) => delete l.settings.pay_schedules[0].effective_until,
    expectedPath: "/settings/pay_schedules/1/effective_from",
  },
  {
    name: "duplicate extra public holiday",
    breakLedger: (l) => l.settings.extra_public_holidays.push("2026-11-04"),
    expectedPath: "/settings/extra_public_holidays/1",
  },
  {
    name: "unknown transaction category",
    breakLedger: (l) => (l.transactions[2].category = "takeaways"),
    expectedPath: "/transactions/2/category",
  },
  {
    name: "unknown category in budget limits",
    breakLedger: (l) => (l.budget_periods[0].category_limits.takeaways = 1000),
    expectedPath: "/budget_periods/0/category_limits/takeaways",
  },
  {
    name: "unknown spouse expense category",
    breakLedger: (l) => (l.spouse_expenses[0].category = "takeaways"),
    expectedPath: "/spouse_expenses/0/category",
  },
  {
    name: "unregistered account",
    breakLedger: (l) => {
      l.accounts = l.accounts.filter((account: Json) => account.id !== "mm_home");
      l.savings_goals[0].account_id = "mm_home";
    },
    expectedPath: "/savings_goals/0/account_id",
  },
  {
    name: "transfer group with three legs",
    breakLedger: (l) => l.transactions.push({ ...structuredClone(l.transactions[6]), id: "t9", account_id: "mm_home" }),
    expectedPath: "/transactions/5/transfer_group_id",
  },
  {
    name: "duplicate account number suffix",
    breakLedger: (l) => (l.accounts[1].number_suffix = l.accounts[0].number_suffix),
    expectedPath: "/accounts/1/number_suffix",
  },
  {
    name: "counterparty that is the transaction's own account",
    breakLedger: (l) => (l.transactions[5].counterparty_account_id = "cheque"),
    expectedPath: "/transactions/5/counterparty_account_id",
  },
  {
    name: "counterparty that disagrees with the paired leg",
    breakLedger: (l) => (l.transactions[5].counterparty_account_id = "mm_home"),
    expectedPath: "/transactions/5/counterparty_account_id",
  },
  {
    name: "rule counterparty that is not registered",
    breakLedger: (l) => {
      l.accounts = l.accounts.filter((account: Json) => account.id !== "virtual_card");
      l.settings.categorization_rules.push({ match: "VIRTUAL CARD", kind: "transfer", counterparty_account_id: "virtual_card" });
    },
    expectedPath: "/settings/categorization_rules/2/counterparty_account_id",
  },
  {
    name: "transfer legs of different sizes",
    breakLedger: (l) => (l.transactions[6].amount_cents = 499999),
    expectedPath: "/transactions/5/transfer_group_id",
  },
  {
    name: "transfer with two outflows",
    breakLedger: (l) => (l.transactions[6].amount_cents = -500000),
    expectedPath: "/transactions/5/transfer_group_id",
  },
  {
    name: "transfer within one account",
    breakLedger: (l) => (l.transactions[6].account_id = "cheque"),
    expectedPath: "/transactions/5/transfer_group_id",
  },
  {
    name: "repeated dedupe hash and occurrence",
    breakLedger: (l) => (l.transactions[3].dedupe_hash = l.transactions[1].dedupe_hash),
    expectedPath: "/transactions/3/dedupe_occurrence",
  },
  {
    name: "settlement link to a non-settlement",
    breakLedger: (l) => (l.reconciliations[0].settlement_transaction_ids = ["t1"]),
    expectedPath: "/reconciliations/0/settlement_transaction_ids/0",
  },
  {
    name: "settlement link to a missing transaction",
    breakLedger: (l) => (l.reconciliations[0].settlement_transaction_ids = ["t99"]),
    expectedPath: "/reconciliations/0/settlement_transaction_ids/0",
  },
];

/** Contractor payouts treated as paid on the last day, then a salary on the 25th. */
export const ENGINE_SCHEDULES: PaySchedule[] = [
  { source: "Contractor payouts", payday_day: 31, effective_from: "2025-01-01", effective_until: "2026-11-30" },
  { source: "Monthly salary", payday_day: 25, effective_from: "2026-12-01" },
];

type TransactionFields = Omit<Partial<Transaction>, "id"> & Pick<Transaction, "amount_cents" | "kind">;

/** A manual transaction in period 2027-01 unless told otherwise. */
export function makeTransaction(id: string, fields: TransactionFields): Transaction {
  return {
    id,
    account_id: "cheque",
    posted_date: "2027-01-05",
    description_raw: id.toUpperCase(),
    budget_period: "2027-01",
    source: "manual",
    ...fields,
  };
}

/**
 * Made-up ledger for the engine tests. Period 2027-01 runs from 24 Dec 2026
 * (the salary payday, rolled back from Christmas) to 24 Jan 2027.
 */
export function engineLedger(): Ledger {
  const ledger = createLedger({ openingDate: "2026-11-01" });
  ledger.settings.pay_schedules = structuredClone(ENGINE_SCHEDULES);
  ledger.categories.push({ id: "pharmacy", name: "Pharmacy", pillar: "variable" });
  for (const account of ledger.accounts) {
    if (account.id === "cheque") account.opening_balance_cents = 1_000_000;
    if (account.id === "credit_card") account.opening_balance_cents = -320_000;
    if (account.id === "notice_education") account.opening_balance_cents = 5_000_000;
    if (account.id === "mm_home") account.opening_balance_cents = 800_000;
    if (account.id === "mm_general") account.opening_balance_cents = 2_000_000;
  }
  ledger.budget_periods.push({
    id: "2027-01",
    income_expected_cents: 6_000_000,
    savings_target_cents: 1_000_000,
    category_limits: { groceries: 300_000, petrol: 100_000, parking: 20_000, solo_fixed: 50_000 },
  });
  ledger.transactions.push(
    makeTransaction("salary", { posted_date: "2026-12-24", amount_cents: 6_000_000, kind: "income", category: "salary" }),
    makeTransaction("groceries", {
      account_id: "credit_card",
      amount_cents: -200_000,
      kind: "expense",
      category: "groceries",
      split: "shared",
    }),
    makeTransaction("groceries-refund", {
      account_id: "credit_card",
      posted_date: "2027-01-06",
      amount_cents: 20_000,
      kind: "expense",
      category: "groceries",
      split: "shared",
    }),
    makeTransaction("petrol", { amount_cents: -80_000, kind: "expense", category: "petrol", split: "solo" }),
    makeTransaction("streaming", {
      account_id: "credit_card",
      amount_cents: -30_000,
      kind: "expense",
      category: "solo_fixed",
      split: "solo",
    }),
    makeTransaction("levy", { amount_cents: -100_000, kind: "expense", category: "shared_fixed", split: "shared" }),
    makeTransaction("fee", { amount_cents: -7_500, kind: "fee", category: "bank_fees" }),
    makeTransaction("retirement", { amount_cents: -550_000, kind: "savings", category: "retirement" }),
    makeTransaction("sweep", {
      amount_cents: -500_000,
      kind: "transfer",
      transfer_group_id: "g-sweep",
      counterparty_account_id: "mm_general",
    }),
    makeTransaction("card-payment-out", {
      amount_cents: -300_000,
      kind: "transfer",
      transfer_group_id: "g-card",
      counterparty_account_id: "credit_card",
    }),
    makeTransaction("card-payment-in", {
      account_id: "credit_card",
      posted_date: "2027-01-06",
      amount_cents: 300_000,
      kind: "transfer",
      transfer_group_id: "g-card",
      counterparty_account_id: "cheque",
    }),
    makeTransaction("home-withdrawal", {
      amount_cents: 100_000,
      kind: "transfer",
      transfer_group_id: "g-home",
      counterparty_account_id: "mm_home",
    }),
    makeTransaction("settlement", { posted_date: "2027-01-20", amount_cents: 50_000, kind: "settlement" }),
  );
  ledger.spouse_expenses.push(
    { id: "sp-pharmacy", date: "2027-01-10", amount_cents: 60_000, description: "Pharmacy", category: "pharmacy", budget_period: "2027-01" },
    { id: "sp-groceries", date: "2027-01-12", amount_cents: 40_000, description: "Groceries", category: "groceries", budget_period: "2027-01" },
  );
  ledger.savings_goals.push({
    id: "education",
    name: "Education fund",
    target_cents: 10_000_000,
    target_date: "2030-01-15",
    account_id: "notice_education",
  });
  ledger.debts.push({
    id: "card",
    name: "Credit card",
    type: "credit_card",
    opening_balance_cents: 320_000,
    interest_rate_bps: 2075,
    min_payment_cents: 50_000,
    account_id: "credit_card",
  });
  ledger.external_holdings.push({
    id: "retirement_fund",
    name: "Retirement annuity",
    provider: "Test Provider",
    locked_until: "2055-06-30",
    valuations: [
      { date: "2026-06-30", value_cents: 80_000_000 },
      { date: "2026-09-30", value_cents: 85_000_000 },
      { date: "2026-12-31", value_cents: 86_000_000 },
    ],
  });
  return ledger;
}
