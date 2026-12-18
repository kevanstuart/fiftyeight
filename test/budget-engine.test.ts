import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyseTransfers,
  applyBps,
  checkStatementBalance,
  computeSavingsFlow,
  deriveAccountBalance,
  divideRounded,
  findPeriodMismatches,
  findTransactions,
  getPeriodStatus,
  listPeriods,
  ratioBps,
  setAccountOpening,
} from "../src/budget-engine.ts";
import { validateLedger } from "../src/ledger.ts";
import { engineLedger, makeTransaction } from "./helpers.ts";

describe("money helpers", () => {
  it("rounds halves away from zero", () => {
    assert.equal(divideRounded(5, 10), 1);
    assert.equal(divideRounded(-5, 10), -1);
    assert.equal(divideRounded(4, 10), 0);
    assert.equal(divideRounded(-4, 10), 0);
    assert.equal(divideRounded(15, -10), -2);
  });

  it("applies basis points to cents", () => {
    assert.equal(applyBps(180_000, 5800), 104_400);
    assert.equal(applyBps(25, 4200), 11); // 10.5
    assert.equal(applyBps(-1, 5000), -1); // -0.5
  });

  it("gives ratios in basis points, or null without a positive whole", () => {
    assert.equal(ratioBps(950_000, 6_000_000), 1583);
    assert.equal(ratioBps(1, 0), null);
    assert.equal(ratioBps(1, -5), null);
  });

  it("refuses inexact division", () => {
    assert.throws(() => divideRounded(1.5, 2), RangeError);
    assert.throws(() => divideRounded(1, 0), RangeError);
  });
});

describe("engineLedger fixture", () => {
  it("passes ledger validation", async () => {
    const result = await validateLedger(engineLedger());
    assert.equal(result.ok, true, JSON.stringify(result));
  });
});

describe("findTransactions", () => {
  const ids = (filter: Parameters<typeof findTransactions>[1] = {}, ledger = engineLedger()) =>
    findTransactions(ledger, filter).map((transaction) => transaction.id);

  it("lists newest first by posted date, then the latest added", () => {
    assert.deepEqual(ids(), [
      "settlement",
      "card-payment-in",
      "groceries-refund",
      "home-withdrawal",
      "card-payment-out",
      "sweep",
      "retirement",
      "fee",
      "levy",
      "streaming",
      "petrol",
      "groceries",
      "salary",
    ]);
  });

  it("filters by account, kind, category and split, combined", () => {
    assert.deepEqual(ids({ account: "credit_card" }), ["card-payment-in", "groceries-refund", "streaming", "groceries"]);
    assert.deepEqual(ids({ kind: "transfer", account: "cheque" }), ["home-withdrawal", "card-payment-out", "sweep"]);
    assert.deepEqual(ids({ category: "groceries", split: "shared" }), ["groceries-refund", "groceries"]);
    assert.deepEqual(ids({ split: "solo", account: "cheque" }), ["petrol"]);
  });

  it("filters by stored period", () => {
    const ledger = engineLedger();
    ledger.transactions.find((transaction) => transaction.id === "salary")!.budget_period = "2026-12";
    assert.deepEqual(ids({ period: "2026-12" }, ledger), ["salary"]);
    assert.equal(ids({ period: "2027-01" }, ledger).length, 12);
    assert.deepEqual(ids({ period: "2027-02" }, ledger), []);
  });

  it("searches type, description and notes, ignoring case and spacing", () => {
    const ledger = engineLedger();
    const levy = ledger.transactions.find((transaction) => transaction.id === "levy")!;
    levy.tx_type = "DEBIT   ORDER";
    levy.notes = "Body corporate";
    assert.deepEqual(ids({ search: "card-payment" }, ledger), ["card-payment-in", "card-payment-out"]);
    assert.deepEqual(ids({ search: "debit order" }, ledger), ["levy"]);
    assert.deepEqual(ids({ search: "BODY corporate" }, ledger), ["levy"]);
    assert.equal(ids({ search: "  " }, ledger).length, 13);
  });
});

describe("getPeriodStatus", () => {
  const status = getPeriodStatus(engineLedger(), "2027-01", { asOf: "2027-01-08" });
  const category = (id: string) => status.categories.find((entry) => entry.category_id === id);

  it("counts income rows only, not settlements or transfers", () => {
    assert.equal(status.income_cents, 6_000_000);
    assert.equal(status.income_expected_cents, 6_000_000);
  });

  it("counts your share of shared groceries, net of the refund, plus half of what your spouse paid", () => {
    assert.deepEqual(category("groceries"), {
      bucket: "variable",
      category_id: "groceries",
      name: "Groceries",
      cash_cents: 180_000,
      spouse_part_cents: 75_600, // 42% of 180 000
      spouse_paid_cents: 40_000,
      spent_cents: 124_400, // 58% of 180 000 + 50% of 40 000
      display_spent_cents: 124_400,
      limit_cents: 300_000,
      remaining_cents: 175_600,
      over_limit: false,
    });
  });

  it("gives your spouse's part only of shared costs you paid, not solo ones", () => {
    assert.equal(category("shared_fixed")?.spouse_part_cents, 42_000); // 42% of 100 000
    assert.equal(category("pharmacy")?.spouse_part_cents, 0); // paid by your spouse
    assert.equal(category("bank_fees")?.spouse_part_cents, 0);
    assert.equal(status.buckets.fixed.spouse_part_cents, 42_000);
  });

  it("buckets spouse-paid costs by their category's pillar", () => {
    assert.equal(category("pharmacy")?.bucket, "variable");
    assert.equal(category("pharmacy")?.spent_cents, 30_000);
    assert.equal(category("pharmacy")?.cash_cents, 0);
  });

  it("lists categories that have a limit but no spending", () => {
    assert.equal(category("parking")?.spent_cents, 0);
    assert.equal(category("parking")?.remaining_cents, 20_000);
  });

  it("totals buckets by pillar, with fees separate", () => {
    assert.deepEqual(status.buckets.variable, {
      cash_cents: 260_000,
      spouse_part_cents: 75_600,
      spent_cents: 234_400,
      display_spent_cents: 234_400,
      limit_cents: 420_000,
      remaining_cents: 185_600,
    });
    assert.equal(status.buckets.fixed.spent_cents, 88_000); // 30 000 solo + 58% of 100 000
    assert.equal(status.buckets.fixed.cash_cents, 130_000);
    assert.equal(status.buckets.fees.spent_cents, 7_500);
    assert.equal(category("bank_fees")?.bucket, "fees");
    assert.equal(status.buckets.debt.spent_cents, 0);
    assert.equal(status.spending_cents, 329_900);
    assert.equal(status.spending_cash_cents, 397_500);
  });

  it("counts retirement contributions and net sweeps as savings", () => {
    assert.equal(status.savings.contributions_cents, 550_000);
    assert.equal(status.savings.sweeps_in_cents, 500_000);
    assert.equal(status.savings.withdrawals_cents, 100_000);
    assert.equal(status.savings.total_cents, 950_000);
    assert.equal(status.savings.progress_bps, 9500);
  });

  it("works out surplus and savings rate", () => {
    assert.equal(status.surplus_cents, 6_000_000 - 329_900 - 950_000);
    assert.equal(status.savings_rate_bps, 1583);
  });

  it("tracks paired and unpaired transfers", () => {
    assert.equal(status.transfers.paired_count, 1);
    assert.deepEqual(
      status.transfers.unpaired.map((group) => [group.group_id, group.status]),
      [
        ["g-home", "awaiting_import"],
        ["g-sweep", "awaiting_import"],
      ],
    );
  });

  it("has no warnings for a fully budgeted period", () => assert.deepEqual(status.warnings, []));

  it("warns when the period has no budget", () => {
    const empty = getPeriodStatus(engineLedger(), "2027-02", { asOf: "2027-02-01" });
    assert.equal(empty.buckets.variable.limit_cents, null);
    assert.equal(empty.savings.target_cents, null);
    assert.match(empty.warnings[0] ?? "", /No budget is set for 2027-02/);
  });

  it("keeps net-negative spending signed but clamps the display at zero", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("parking-refund", { amount_cents: 5_000, kind: "expense", category: "parking", split: "solo" }),
    );
    const parking = getPeriodStatus(ledger, "2027-01", { asOf: "2027-01-08" }).categories.find(
      (entry) => entry.category_id === "parking",
    );
    assert.equal(parking?.spent_cents, -5_000);
    assert.equal(parking?.display_spent_cents, 0);
    assert.equal(parking?.remaining_cents, 25_000);
  });

  it("flags categories over their limit", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("petrol-2", { amount_cents: -30_000, kind: "expense", category: "petrol", split: "solo" }),
    );
    const petrol = getPeriodStatus(ledger, "2027-01", { asOf: "2027-01-08" }).categories.find(
      (entry) => entry.category_id === "petrol",
    );
    assert.equal(petrol?.over_limit, true);
    assert.equal(petrol?.remaining_cents, -10_000);
  });

  it("warns instead of failing when no pay schedule bounds the period", () => {
    const early = getPeriodStatus(engineLedger(), "2025-01", { asOf: "2025-01-10" });
    assert.equal(early.burn, null);
    assert.equal(early.bounds, null);
    assert.ok(early.warnings.some((warning) => warning.includes("burn velocity is unavailable")));
  });
});

describe("burn velocity", () => {
  const burnOn = (asOf: string) => getPeriodStatus(engineLedger(), "2027-01", { asOf }).burn!;

  it("covers the period from payday to the day before the next payday", () => {
    const burn = burnOn("2027-01-08");
    assert.equal(burn.start, "2026-12-24");
    assert.equal(burn.end, "2027-01-24");
    assert.equal(burn.days_total, 32);
  });

  it("works out burn, projection and allowance mid-period", () => {
    assert.deepEqual(burnOn("2027-01-08"), {
      start: "2026-12-24",
      end: "2027-01-24",
      as_of: "2027-01-08",
      days_total: 32,
      days_elapsed: 16,
      days_remaining: 16,
      spent_cents: 234_400,
      limit_cents: 420_000,
      daily_burn_cents: 14_650,
      projected_cents: 468_800,
      remaining_cents: 185_600,
      daily_allowance_cents: 10_918, // 185 600 over today and 16 more days
    });
  });

  it("spreads the whole allowance before the period starts", () => {
    const burn = burnOn("2026-12-20");
    assert.equal(burn.as_of, "2026-12-24");
    assert.equal(burn.days_elapsed, 0);
    assert.equal(burn.daily_burn_cents, 0);
    assert.equal(burn.projected_cents, 0);
    assert.equal(burn.daily_allowance_cents, 5_800);
  });

  it("leaves the whole remainder for the last day", () => {
    const burn = burnOn("2027-01-24");
    assert.equal(burn.days_remaining, 0);
    assert.equal(burn.daily_allowance_cents, 185_600);
  });

  it("stops the allowance once the period is over", () => {
    const burn = burnOn("2027-02-03");
    assert.equal(burn.as_of, "2027-01-24");
    assert.equal(burn.days_elapsed, 32);
    assert.equal(burn.daily_burn_cents, 7_325);
    assert.equal(burn.projected_cents, 234_400);
    assert.equal(burn.daily_allowance_cents, null);
  });
});

describe("analyseTransfers", () => {
  it("marks a single leg as missing when the other account's statements are imported", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("orphan-card", {
        amount_cents: -40_000,
        kind: "transfer",
        transfer_group_id: "g-orphan",
        counterparty_account_id: "credit_card",
      }),
    );
    const group = analyseTransfers(ledger).find((entry) => entry.group_id === "g-orphan");
    assert.equal(group?.status, "missing_leg");
    assert.equal(group?.from_account, "cheque");
    assert.equal(group?.to_account, "credit_card");
  });

  it("marks a single leg with no counterparty as unknown", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("mystery", { amount_cents: 12_000, kind: "transfer", transfer_group_id: "g-mystery" }),
    );
    const group = analyseTransfers(ledger).find((entry) => entry.group_id === "g-mystery");
    assert.equal(group?.status, "unknown_counterparty");
    assert.equal(group?.from_account, null);
    assert.equal(group?.to_account, "cheque");
  });

  it("dates and periods a paired group from its outflow leg", () => {
    const group = analyseTransfers(engineLedger()).find((entry) => entry.group_id === "g-card");
    assert.equal(group?.status, "paired");
    assert.equal(group?.date, "2027-01-05");
    assert.equal(group?.amount_cents, 300_000);
  });
});

describe("computeSavingsFlow", () => {
  it("counts a sweep once when both legs are imported", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("sweep-in", {
        account_id: "mm_general",
        amount_cents: 500_000,
        kind: "transfer",
        transfer_group_id: "g-sweep",
        counterparty_account_id: "cheque",
      }),
    );
    const flow = computeSavingsFlow(ledger, "2027-01");
    assert.equal(flow.sweeps_in_cents, 500_000);
    assert.equal(flow.total_cents, 950_000);
  });

  it("counts a sweep seen only from the savings side", () => {
    const ledger = engineLedger();
    ledger.transactions = ledger.transactions.filter((transaction) => transaction.id !== "sweep");
    ledger.transactions.push(
      makeTransaction("sweep-in", {
        account_id: "mm_general",
        amount_cents: 500_000,
        kind: "transfer",
        transfer_group_id: "g-sweep",
        counterparty_account_id: "cheque",
      }),
    );
    assert.equal(computeSavingsFlow(ledger, "2027-01").sweeps_in_cents, 500_000);
  });

  it("ignores moves between two savings accounts", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("between", {
        account_id: "mm_general",
        amount_cents: -250_000,
        kind: "transfer",
        transfer_group_id: "g-between",
        counterparty_account_id: "mm_home",
      }),
    );
    assert.equal(computeSavingsFlow(ledger, "2027-01").total_cents, 950_000);
  });

  it("breaks the flow down by account and category", () => {
    const flow = computeSavingsFlow(engineLedger(), "2027-01");
    assert.deepEqual(flow.by_account, [
      { account_id: "mm_general", in_cents: 500_000, out_cents: 0, net_cents: 500_000 },
      { account_id: "mm_home", in_cents: 0, out_cents: 100_000, net_cents: -100_000 },
    ]);
    assert.deepEqual(flow.contributions_by_category, [{ category_id: "retirement", cents: 550_000 }]);
  });
});

describe("deriveAccountBalance", () => {
  it("adds single-leg transfers that name a never-imported account", () => {
    const ledger = engineLedger();
    assert.equal(deriveAccountBalance(ledger, "mm_general", "2027-01-31"), 2_500_000);
    assert.equal(deriveAccountBalance(ledger, "mm_home", "2027-01-31"), 700_000);
    assert.equal(deriveAccountBalance(ledger, "mm_general", "2027-01-04"), 2_000_000);
  });

  it("sums an account's own transactions", () => {
    // -320 000 opening, -200 000 groceries, +20 000 refund, -30 000 streaming, +300 000 payment
    assert.equal(deriveAccountBalance(engineLedger(), "credit_card", "2027-01-31"), -230_000);
  });

  it("ignores transactions and single-leg transfers before the opening date", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("old-card-spend", {
        account_id: "credit_card",
        posted_date: "2026-10-20",
        amount_cents: -50_000,
        kind: "expense",
        category: "groceries",
        split: "solo",
      }),
      makeTransaction("old-sweep", {
        posted_date: "2026-10-20",
        amount_cents: -10_000,
        kind: "transfer",
        transfer_group_id: "g-old",
        counterparty_account_id: "mm_general",
      }),
    );
    assert.equal(deriveAccountBalance(ledger, "credit_card", "2027-01-31"), -230_000);
    assert.equal(deriveAccountBalance(ledger, "mm_general", "2027-01-31"), 2_500_000);

    // Before the opening date only the opening counts.
    assert.equal(deriveAccountBalance(ledger, "credit_card", "2026-10-31"), -320_000);
  });
});

describe("setAccountOpening", () => {
  it("sets the opening and keeps a linked debt in step", () => {
    const ledger = engineLedger();
    assert.deepEqual(setAccountOpening(ledger, "credit_card", -123_450, "2026-10-15"), ["card"]);
    const card = ledger.accounts.find((account) => account.id === "credit_card")!;
    assert.deepEqual([card.opening_balance_cents, card.opening_date], [-123_450, "2026-10-15"]);
    assert.equal(ledger.debts[0]?.opening_balance_cents, 123_450);
  });

  it("owes nothing when the card opens in credit, and leaves unchanged debts out", () => {
    const ledger = engineLedger();
    assert.deepEqual(setAccountOpening(ledger, "credit_card", 5_000, "2026-11-01"), ["card"]);
    assert.equal(ledger.debts[0]?.opening_balance_cents, 0);
    assert.deepEqual(setAccountOpening(ledger, "credit_card", 7_000, "2026-11-01"), []);
    assert.deepEqual(setAccountOpening(ledger, "cheque", 1, "2026-11-01"), []);
    assert.throws(() => setAccountOpening(ledger, "savings_pot" as never, 0, "2026-11-01"), RangeError);
  });
});

describe("checkStatementBalance", () => {
  // The card opens at -R3,200 on 1 Nov 2026 and is at -R2,300 by 31 Jan 2027.
  const statement = {
    opening_cents: -320_000,
    closing_cents: -240_000,
    first_date: "2026-11-01",
    last_date: "2027-01-31",
    pending_cents: -10_000,
    left_out_cents: 0,
  };

  it("matches the closing balance less pending rows", () => {
    const check = checkStatementBalance(engineLedger(), "credit_card", statement);
    assert.deepEqual(check.opening, { date: "2026-11-01", statement_cents: -320_000, ledger_cents: -320_000, difference_cents: 0 });
    assert.deepEqual(check.closing, { date: "2027-01-31", statement_cents: -230_000, ledger_cents: -230_000, difference_cents: 0 });
    assert.equal(check.matches, true);
    assert.equal(check.explained_by_left_out, false);
  });

  it("explains a gap that is exactly the rows left out", () => {
    const check = checkStatementBalance(engineLedger(), "credit_card", {
      ...statement,
      closing_cents: -260_000,
      left_out_cents: -20_000,
    });
    assert.equal(check.closing.difference_cents, 20_000);
    assert.equal(check.matches, false);
    assert.equal(check.explained_by_left_out, true);
  });

  it("shows a gap that is already there when the statement starts", () => {
    const check = checkStatementBalance(engineLedger(), "credit_card", {
      ...statement,
      opening_cents: -300_000,
      closing_cents: -220_000,
      left_out_cents: -20_000,
    });
    assert.equal(check.opening.difference_cents, -20_000);
    assert.equal(check.explained_by_left_out, false);
  });
});

describe("period helpers", () => {
  it("lists every period with activity or a budget", () => {
    const ledger = engineLedger();
    ledger.spouse_expenses.push({
      id: "sp-dec",
      date: "2026-12-10",
      amount_cents: 1_000,
      description: "Coffee",
      category: "groceries",
      budget_period: "2026-12",
    });
    assert.deepEqual(listPeriods(ledger), ["2026-12", "2027-01"]);
  });

  it("finds transactions whose stored period differs from the resolver", () => {
    const ledger = engineLedger();
    // Paid after the 25 Jan payday but kept in 2027-01 by hand.
    ledger.transactions.push(
      makeTransaction("late-settlement", { posted_date: "2027-01-26", amount_cents: 10_000, kind: "settlement" }),
      makeTransaction("ancient", { posted_date: "2024-06-01", amount_cents: -100, kind: "fee", category: "bank_fees" }),
    );
    assert.deepEqual(findPeriodMismatches(ledger), [
      { transaction_id: "late-settlement", stored: "2027-01", resolved: "2027-02" },
      { transaction_id: "ancient", stored: "2027-01", resolved: null },
    ]);
  });
});
