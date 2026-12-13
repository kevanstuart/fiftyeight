import { readFile } from "node:fs/promises";
import { createLedger } from "../src/ledger.ts";
import type { CategorizationRule, Ledger, PaySchedule, Transaction } from "../src/types.ts";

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
    name: "pay schedule month override outside 1–12",
    breakLedger: (l) => (l.settings.pay_schedules[0].month_overrides = [{ month: 13, payday_day: 18 }]),
    expectedPath: "/settings/pay_schedules/0/month_overrides/0/month",
  },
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
    name: "two overrides for the same month",
    breakLedger: (l) =>
      (l.settings.pay_schedules[0].month_overrides = [
        { month: 12, payday_day: 18 },
        { month: 12, payday_day: 20 },
      ]),
    expectedPath: "/settings/pay_schedules/0/month_overrides/1/month",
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

/**
 * engineLedger with whole-rand and R1,000 reconciliation rounding, and made-up
 * 2027-01 shared costs: four categories you paid, R20,210 your spouse paid and
 * a R7,000 settlement. Your spouse's parts round down to R12,250, R3,153,
 * R1,587 and R1,022 (R18,012); the delta is R7,907 and R7,000 is due.
 */
export function roundingLedger(): Ledger {
  const ledger = engineLedger();
  ledger.settings.reconciliation.user_part_round_down_cents = 100;
  ledger.settings.reconciliation.settlement_round_down_cents = 100_000;
  ledger.categories.push(
    { id: "home_loan", name: "Home loan", pillar: "debt" },
    { id: "car", name: "Car", pillar: "debt" },
    { id: "insurance", name: "Insurance", pillar: "fixed" },
    { id: "utilities", name: "Utilities", pillar: "fixed" },
  );
  ledger.transactions = ledger.transactions.filter((transaction) => transaction.split !== "shared" && transaction.kind !== "settlement");
  const shared = (id: string, category: string, cents: number): Transaction =>
    makeTransaction(id, { amount_cents: -cents, kind: "expense", category, split: "shared" });
  ledger.transactions.push(
    shared("bond", "home_loan", 2_916_821),
    shared("car-finance", "car", 750_741),
    shared("cover", "insurance", 243_519),
    shared("rates", "utilities", 278_043),
    shared("power", "utilities", 100_000),
    makeTransaction("payment", { amount_cents: 700_000, kind: "settlement", posted_date: "2027-01-09" }),
  );
  ledger.spouse_expenses = [
    { id: "sp-medical", date: "2027-01-04", amount_cents: 1_372_000, description: "Medical aid", category: "pharmacy", budget_period: "2027-01" },
    { id: "sp-care", date: "2027-01-04", amount_cents: 649_000, description: "Childcare", category: "groceries", budget_period: "2027-01" },
  ];
  return ledger;
}

// Made-up statements in the real Standard Bank export layouts.
export const CHEQUE_CSV = [
  "0,999,BRANCH,0,,TEST BRANCH,0,0",
  ",123451111,ACC-NO,0,,,0,0",
  ",0,OPEN,10000,OPEN BALANCE,,0,0",
  "HIST,20261102,,1300,IB PAYMENT FROM,JANELLE BOLTON,00379,0",
  "HIST,20261102,,-5500,INSURANCE PREMIUM,OLDMUTCOL    12345678901234567,00381,0",
  "HIST,20261103,,-4000,IB TRANSFER TO,*****9992222   19H39 *****2222,00378,0",
  "HIST,20261103,##,-1.6,FEE: ELECTRICITY PURCHASE,,01931,0",
  "HIST,20261104,,-500,AUTOBANK CASH WITHDRAWAL AT,12345678 2026-11-03T10:22:33 1234*2222,00499,0",
  "HIST,20261127,,-200,IB PAYMENT TO,SAMURAI CLAREMONT KARATE,00377,0",
  "HIST,20261127,,-200,IB PAYMENT TO,SAMURAI CLAREMONT KARATE,00377,0",
  "HIST,20261130,,25000,PAYSHAP PAYMENT FROM,Deel Inc payment,00379,0",
  "HIST,20261201,,-3000,IB Transfer to,*****9993333   08H31 *****2222,00378,0",
  "HIST,20261202,,-1104,DEBIT TRANSFER,VODACOM 0821234567 I1234567,1930,0",
  ",0,CLOSE,21794.4,CLOSE BALANCE,,0,0",
].join("\n");

export const CARD_CSV = [
  "0,7505,BRANCH,0,,CARD DIVISION,0,0",
  ",4000000000002222,ACC-NO,0,,,0,0",
  ",0,OPEN,-1000.00,OPEN BALANCE,,0,0",
  "HIST,20261102,,-24.00,'+#CARD FEE,'+#CARD FEE,D,0",
  "HIST,20261103,,-295.80,WOOLWORTHS               CAPE,WOOLWORTHS               CAPE,D,0",
  "HIST,20261104,,4000.00,FUND TRANSFERS           MARSH,FUND TRANSFERS           MARSH,C,0",
  "HIST,20261105,,-50.00,#INTERNATIONAL TXN FEE,#INTERNATIONAL TXN FEE,D,0",
  "HIST,20261106,,80.80,DL*Uber Eats             Parkt,DL*Uber Eats             Parkt,C,0",
  "HIST,20261203,,-106.80,OUTS AUTH Vida E Caffe Mo,OUTS AUTH Vida E Caffe Mo,D,0",
  ",0,CLOSE,2604.20,CLOSE BALANCE,,0,0",
].join("\n");

export const RULES: CategorizationRule[] = [
  { match: "JANELLE BOLTON", kind: "settlement", direction: "in" },
  { match: "OLDMUTCOL", kind: "savings", category: "retirement", direction: "out" },
  { match: "IB TRANSFER", kind: "transfer" },
  { match: "FUND TRANSFERS", kind: "transfer", direction: "in" },
  { match: "KARATE", kind: "expense", category: "solo_fixed", split: "solo" },
  { match: "CASH WITHDRAWAL", kind: "expense", category: "groceries", split: "shared" },
  { match: "WOOLWORTHS", kind: "expense", category: "groceries", split: "shared" },
  { match: "DEEL INC", kind: "income", category: "salary", direction: "in" },
];

const SUFFIXES: Partial<Record<string, string>> = {
  cheque: "1111",
  credit_card: "2222",
  mm_general: "3333",
  mm_home: "4444",
  notice_education: "5555",
};

/** A fresh ledger with fake account suffixes and the import rules. */
export function importLedger(): Ledger {
  const ledger = createLedger({ openingDate: "2026-10-01" });
  for (const account of ledger.accounts) {
    const suffix = SUFFIXES[account.id];
    if (suffix !== undefined) account.number_suffix = suffix;
  }
  ledger.settings.pay_schedules = [
    { source: "Deel Inc", payday_day: 31, effective_from: "2025-01-01", effective_until: "2026-11-30" },
    { source: "Salary", payday_day: 25, effective_from: "2026-12-01" },
  ];
  ledger.settings.categorization_rules = structuredClone(RULES);
  return ledger;
}
