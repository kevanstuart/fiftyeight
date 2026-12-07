import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { debtReport, holdingsReport, periodRange, savingsReport, trendReport, trendYear } from "../src/reporting.ts";
import { engineLedger, makeTransaction } from "./helpers.ts";

describe("periodRange", () => {
  it("lists every period across a year boundary", () => {
    assert.deepEqual(periodRange("2026-11", "2027-02"), ["2026-11", "2026-12", "2027-01", "2027-02"]);
    assert.deepEqual(periodRange("2027-01", "2027-01"), ["2027-01"]);
  });

  it("rejects malformed or backwards ranges", () => {
    assert.throws(() => periodRange("2027-02", "2027-01"), RangeError);
    assert.throws(() => periodRange("2027-13", "2028-01"), RangeError);
  });
});

describe("savingsReport", () => {
  const report = savingsReport(engineLedger(), { from: "2026-12", to: "2027-01", asOf: "2027-01-15" });

  it("reports each period's flow", () => {
    assert.deepEqual(
      report.periods.map(({ period_id, flow }) => [period_id, flow.total_cents, flow.target_cents]),
      [
        ["2026-12", 0, null],
        ["2027-01", 950_000, 1_000_000],
      ],
    );
  });

  it("totals the range against the targets that were set", () => {
    assert.deepEqual(report.totals, {
      contributions_cents: 550_000,
      sweeps_in_cents: 500_000,
      withdrawals_cents: 100_000,
      liquid_net_cents: 400_000,
      total_cents: 950_000,
      target_cents: 1_000_000,
      progress_bps: 9500,
    });
  });

  it("tracks goals against their account's balance", () => {
    assert.deepEqual(report.goals, [
      {
        goal_id: "education",
        name: "Education fund",
        account_id: "notice_education",
        target_cents: 10_000_000,
        balance_cents: 5_000_000,
        progress_bps: 5000,
        remaining_cents: 5_000_000,
        target_date: "2030-01-15",
        months_left: 36,
        monthly_required_cents: 138_889,
      },
    ]);
  });

  it("shows a goal's balance growing from sweeps seen only on the cheque side", () => {
    const ledger = engineLedger();
    ledger.savings_goals.push({ id: "general", name: "General", target_cents: 5_000_000, account_id: "mm_general" });
    const goal = savingsReport(ledger, { from: "2027-01", to: "2027-01", asOf: "2027-01-15" }).goals[1];
    assert.equal(goal?.balance_cents, 2_500_000);
    assert.equal(goal?.months_left, null);
    assert.equal(goal?.monthly_required_cents, null);
  });

  it("surfaces unpaired transfers", () => {
    assert.deepEqual(
      report.unpaired_transfers.map((group) => group.group_id),
      ["g-home", "g-sweep"],
    );
  });
});

describe("debtReport", () => {
  it("reports the balance owed and each period's charges and paydowns", () => {
    const report = debtReport(engineLedger(), { from: "2027-01", to: "2027-02", asOf: "2027-01-31" });
    const card = report.debts[0]!;
    assert.equal(card.balance_owed_cents, 230_000);
    assert.equal(report.total_owed_cents, 230_000);
    assert.deepEqual(card.periods, [
      {
        period_id: "2027-01",
        charges_cents: 230_000,
        paydowns_cents: 320_000, // 300 000 payment + 20 000 refund
        net_change_cents: -90_000,
        min_payment_met: true,
      },
      { period_id: "2027-02", charges_cents: 0, paydowns_cents: 0, net_change_cents: 0, min_payment_met: false },
    ]);
    assert.deepEqual(card.totals, { charges_cents: 230_000, paydowns_cents: 320_000 });
    assert.deepEqual(card.warnings, []);
  });

  it("counts a card payment seen only on the cheque side, and flags its missing leg", () => {
    const ledger = engineLedger();
    ledger.transactions.push(
      makeTransaction("feb-payment", {
        posted_date: "2027-01-26",
        budget_period: "2027-02",
        amount_cents: -100_000,
        kind: "transfer",
        transfer_group_id: "g-feb",
        counterparty_account_id: "credit_card",
      }),
    );
    const report = debtReport(ledger, { from: "2027-02", to: "2027-02", asOf: "2027-01-31" });
    assert.equal(report.debts[0]?.periods[0]?.paydowns_cents, 100_000);
    assert.equal(report.debts[0]?.balance_owed_cents, 130_000);
    assert.deepEqual(
      report.unpaired_transfers.map((group) => [group.group_id, group.status]),
      [["g-feb", "missing_leg"]],
    );
  });

  it("warns when the debt and its account disagree on the opening balance", () => {
    const ledger = engineLedger();
    ledger.debts[0]!.opening_balance_cents = 300_000;
    const warnings = debtReport(ledger, { from: "2027-01", to: "2027-01" }).debts[0]?.warnings ?? [];
    assert.match(warnings[0] ?? "", /opens at 300000 cents owed but account "credit_card" opens at -320000/);
  });

  it("falls back to the opening balance without a linked account", () => {
    const ledger = engineLedger();
    delete ledger.debts[0]!.account_id;
    const card = debtReport(ledger, { from: "2027-01", to: "2027-01" }).debts[0]!;
    assert.equal(card.balance_owed_cents, 320_000);
    assert.equal(card.periods[0]?.paydowns_cents, 0);
    assert.match(card.warnings[0] ?? "", /no linked account/);
  });
});

describe("holdingsReport", () => {
  const report = holdingsReport(engineLedger(), { asOf: "2027-01-15" });

  it("works out liquid balances, with the card as a liability", () => {
    assert.deepEqual(
      report.accounts.map((account) => [account.account_id, account.balance_cents]),
      [
        ["cheque", 5_562_500], // the 20 Jan settlement is after asOf
        ["credit_card", -230_000],
        ["virtual_card", 0],
        ["notice_education", 5_000_000],
        ["mm_home", 700_000],
        ["mm_general", 2_500_000],
      ],
    );
    assert.equal(report.liquid_assets_cents, 13_762_500);
    assert.equal(report.card_balance_cents, -230_000);
    assert.equal(report.net_liquid_cents, 13_532_500);
  });

  it("reports the retirement fund as locked and never liquid", () => {
    assert.deepEqual(report.holdings, [
      {
        holding_id: "retirement_fund",
        name: "Retirement annuity",
        provider: "Test Provider",
        value_cents: 86_000_000,
        valued_on: "2026-12-31",
        previous_value_cents: 85_000_000,
        change_cents: 1_000_000,
        locked_until: "2055-06-30",
        locked: true,
        months_until_unlock: 341,
        liquid: false,
      },
    ]);
    assert.equal(report.locked_holdings_cents, 86_000_000);
  });

  it("ignores valuations after asOf", () => {
    const earlier = holdingsReport(engineLedger(), { asOf: "2026-12-15" }).holdings[0]!;
    assert.equal(earlier.value_cents, 85_000_000);
    assert.equal(earlier.change_cents, 5_000_000);
  });

  it("leaves closed accounts out", () => {
    const ledger = engineLedger();
    ledger.accounts.find((account) => account.id === "virtual_card")!.status = "closed";
    assert.ok(!holdingsReport(ledger, { asOf: "2027-01-15" }).accounts.some((a) => a.account_id === "virtual_card"));
  });
});

describe("trendYear", () => {
  it("groups calendar years by the period's year", () => {
    assert.deepEqual(trendYear("2026-12", "calendar"), { year: "2026", first: "2026-01", last: "2026-12" });
  });

  it("names tax years (Mar–Feb) for the year they end in", () => {
    assert.deepEqual(trendYear("2026-12", "tax"), { year: "2027", first: "2026-03", last: "2027-02" });
    assert.deepEqual(trendYear("2027-02", "tax"), { year: "2027", first: "2026-03", last: "2027-02" });
    assert.deepEqual(trendYear("2027-03", "tax"), { year: "2028", first: "2027-03", last: "2028-02" });
  });
});

describe("trendReport", () => {
  const ledger = engineLedger();
  ledger.transactions.push(
    makeTransaction("salary-feb", {
      posted_date: "2027-01-25",
      budget_period: "2027-02",
      amount_cents: 6_000_000,
      kind: "income",
      category: "salary",
    }),
    makeTransaction("salary-mar", {
      posted_date: "2027-02-25",
      budget_period: "2027-03",
      amount_cents: 6_000_000,
      kind: "income",
      category: "salary",
    }),
  );

  it("totals and averages calendar years", () => {
    const report = trendReport(ledger, { basis: "calendar" });
    assert.equal(report.years.length, 1);
    const year = report.years[0]!;
    assert.equal(year.year, "2027");
    assert.deepEqual(
      year.months.map((month) => [month.period_id, month.income_cents, month.spending_cents]),
      [
        ["2027-01", 6_000_000, 329_900],
        ["2027-02", 6_000_000, 0],
        ["2027-03", 6_000_000, 0],
      ],
    );
    assert.deepEqual(year.totals, {
      income_cents: 18_000_000,
      fixed_cents: 88_000,
      variable_cents: 234_400,
      debt_cents: 0,
      other_cents: 0,
      fees_cents: 7_500,
      spending_cents: 329_900,
      savings_cents: 950_000,
      surplus_cents: 16_720_100,
      savings_rate_bps: 528,
    });
    assert.equal(year.monthly_average.income_cents, 6_000_000);
    assert.equal(year.monthly_average.spending_cents, 109_967);
    assert.deepEqual(report.unpaired_transfers.map((group) => group.group_id), ["g-home", "g-sweep"]);
  });

  it("splits tax years at March", () => {
    const report = trendReport(ledger, { basis: "tax" });
    assert.deepEqual(
      report.years.map((year) => [year.year, year.first_period, year.last_period, year.months.map((m) => m.period_id)]),
      [
        ["2027", "2026-03", "2027-02", ["2027-01", "2027-02"]],
        ["2028", "2027-03", "2028-02", ["2027-03"]],
      ],
    );
  });

  it("limits the report to a period range", () => {
    const report = trendReport(ledger, { basis: "calendar", from: "2027-02", to: "2027-03" });
    assert.deepEqual(report.years[0]?.months.map((month) => month.period_id), ["2027-02", "2027-03"]);
    assert.deepEqual(report.unpaired_transfers, []);
  });
});
