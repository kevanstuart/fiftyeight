import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addDays, daysInMonth, toIsoDate } from "../src/dates.ts";
import { getSouthAfricanPublicHolidays, isBusinessDay } from "../src/holidays.ts";
import {
  getEffectivePayday,
  getPeriodBounds,
  PeriodBoundsError,
  PayScheduleGapError,
  resolveBudgetPeriod,
  resolveTransactionPeriod,
  scheduleTargetDay,
} from "../src/pay-cycle.ts";
import type { PaySchedule } from "../src/types.ts";

/** The real setup: Deel treated as paid on the last day of the month, then salary on the 25th. */
const SCHEDULES: PaySchedule[] = [
  { source: "Deel Inc", payday_day: 31, effective_from: "2025-01-01", effective_until: "2026-11-30" },
  { source: "Salary", payday_day: 25, effective_from: "2026-12-01" },
];

describe("getEffectivePayday", () => {
  describe("weekend rollback", () => {
    it("rolls Saturday back to Friday", () => {
      assert.equal(getEffectivePayday(2026, 11, 21), "2026-11-20");
      assert.equal(getEffectivePayday(2027, 11, 20), "2027-11-19");
    });

    it("rolls Sunday back to Friday", () => {
      assert.equal(getEffectivePayday(2026, 11, 22), "2026-11-20");
      assert.equal(getEffectivePayday(2027, 4, 25), "2027-04-23");
    });
  });

  describe("weekday paydays", () => {
    it("keeps a weekday payday unchanged", () => {
      assert.equal(getEffectivePayday(2026, 11, 25), "2026-11-25"); // Wednesday
      assert.equal(getEffectivePayday(2027, 1, 25), "2027-01-25"); // Monday
      assert.equal(getEffectivePayday(2026, 11, 20), "2026-11-20"); // Friday
    });
  });

  describe("public holidays", () => {
    it("rolls Christmas 2026 back to Thursday 24 December", () => {
      assert.equal(getEffectivePayday(2026, 12, 25), "2026-12-24");
    });

    it("rolls back over a Monday holiday and the weekend before it", () => {
      assert.equal(getEffectivePayday(2027, 3, 22), "2027-03-19"); // Human Rights Day observed
    });

    it("rolls back over Family Day, the weekend and Good Friday", () => {
      assert.equal(getEffectivePayday(2026, 4, 6), "2026-04-02");
    });

    it("honours extra declared holidays", () => {
      assert.equal(getEffectivePayday(2026, 11, 4), "2026-11-04");
      assert.equal(getEffectivePayday(2026, 11, 4, ["2026-11-04"]), "2026-11-03");
    });

    it("rejects a malformed extra holiday", () => {
      assert.throws(() => getEffectivePayday(2026, 11, 4, ["2026-11-31"]), RangeError);
    });
  });

  describe("month boundaries", () => {
    it("caps day 31 to the month's last day before rolling back", () => {
      assert.equal(getEffectivePayday(2026, 11, 31), "2026-11-30"); // Monday
      assert.equal(getEffectivePayday(2026, 10, 31), "2026-10-30"); // 31 Oct is a Saturday
      assert.equal(getEffectivePayday(2027, 2, 31), "2027-02-26"); // 28 Feb is a Sunday
      assert.equal(getEffectivePayday(2028, 2, 31), "2028-02-29"); // leap year
    });

    it("rolls back across a month boundary", () => {
      assert.equal(getEffectivePayday(2026, 8, 1), "2026-07-31");
    });

    it("rolls back across a year boundary", () => {
      assert.equal(getEffectivePayday(2027, 1, 1), "2026-12-31"); // New Year's Day
    });
  });

  it("always lands on the nearest business day on or before the target", () => {
    for (let year = 2026; year <= 2030; year++) {
      const holidays = new Set([...getSouthAfricanPublicHolidays(year - 1), ...getSouthAfricanPublicHolidays(year)]);
      for (let month = 1; month <= 12; month++) {
        for (let day = 1; day <= 31; day++) {
          const target = toIsoDate(year, month, Math.min(day, daysInMonth(year, month)));
          const payday = getEffectivePayday(year, month, day);
          assert.ok(isBusinessDay(payday, holidays), `${payday} is not a business day`);
          assert.ok(payday <= target, `${payday} is after ${target}`);
          for (let between = addDays(payday, 1); between <= target; between = addDays(between, 1)) {
            assert.ok(!isBusinessDay(between, holidays), `skipped business day ${between} for ${target}`);
          }
        }
      }
    }
  });

  it("rejects invalid input", () => {
    const invalid: [number, number, number][] = [
      [2026, 0, 25],
      [2026, 13, 25],
      [2026, 1, 0],
      [2026, 1, 32],
      [2026, 1, 1.5],
      [1990, 1, 25],
    ];
    for (const [year, month, day] of invalid) {
      assert.throws(() => getEffectivePayday(year, month, day), RangeError, `${year}-${month}-${day}`);
    }
  });
});

describe("resolveBudgetPeriod", () => {
  describe("with a single payday", () => {
    it("keeps dates before payday in the current month", () => {
      assert.equal(resolveBudgetPeriod("2026-11-01", 25), "2026-11");
      assert.equal(resolveBudgetPeriod("2026-11-24", 25), "2026-11");
    });

    it("moves payday and later to the next month", () => {
      assert.equal(resolveBudgetPeriod("2026-11-25", 25), "2026-12");
      assert.equal(resolveBudgetPeriod("2026-11-30", 25), "2026-12");
    });

    it("uses the effective payday, not the target day", () => {
      assert.equal(resolveBudgetPeriod("2026-11-19", 21), "2026-11");
      assert.equal(resolveBudgetPeriod("2026-11-20", 21), "2026-12"); // 21st is a Saturday
    });

    it("rolls December paydays into January of the next year", () => {
      assert.equal(resolveBudgetPeriod("2026-12-23", 25), "2026-12");
      assert.equal(resolveBudgetPeriod("2026-12-24", 25), "2027-01"); // 25 Dec is Christmas
      assert.equal(resolveBudgetPeriod("2026-12-25", 25), "2027-01");
      assert.equal(resolveBudgetPeriod("2026-12-31", 25), "2027-01");
      assert.equal(resolveBudgetPeriod("2027-12-24", 25), "2028-01"); // 25 Dec 2027 is a Saturday
    });

    it("handles a payday that rolled back into the previous month", () => {
      assert.equal(resolveBudgetPeriod("2026-12-30", 1), "2027-01");
      assert.equal(resolveBudgetPeriod("2026-12-31", 1), "2027-02"); // January's payday landed on 31 Dec
    });

    it("honours extra declared holidays", () => {
      assert.equal(resolveBudgetPeriod("2026-11-24", 25), "2026-11");
      assert.equal(resolveBudgetPeriod("2026-11-24", 25, { extraHolidays: ["2026-11-25"] }), "2026-12");
    });
  });

  describe("with the Deel-to-salary transition", () => {
    const cases: [string, string][] = [
      ["2026-10-29", "2026-10"],
      ["2026-10-30", "2026-11"], // 31 Oct is a Saturday
      ["2026-11-29", "2026-11"],
      ["2026-11-30", "2026-12"], // last Deel payday
      ["2026-12-01", "2026-12"],
      ["2026-12-23", "2026-12"],
      ["2026-12-24", "2027-01"], // first salary, rolled back from Christmas
      ["2026-12-31", "2027-01"],
      ["2027-01-22", "2027-01"],
      ["2027-01-25", "2027-02"],
    ];
    for (const [date, period] of cases) {
      it(`puts ${date} in ${period}`, () => assert.equal(resolveBudgetPeriod(date, SCHEDULES), period));
    }

    it("throws PayScheduleGapError when no schedule has a payday on or before the date", () => {
      assert.throws(() => resolveBudgetPeriod("2025-01-15", SCHEDULES), PayScheduleGapError);
      assert.throws(() => resolveBudgetPeriod("2026-01-15", []), PayScheduleGapError);
    });
  });

  describe("overrides", () => {
    it("returns a valid override unchanged", () => {
      assert.equal(resolveBudgetPeriod("2026-12-24", 25, { override: "2026-12" }), "2026-12");
      assert.equal(resolveBudgetPeriod("2026-12-24", [], { override: "2027-03" }), "2027-03");
    });

    it("rejects a malformed override", () => {
      for (const override of ["2026-13", "2026-1", "2026-12-01"]) {
        assert.throws(() => resolveBudgetPeriod("2026-12-24", 25, { override }), RangeError, override);
      }
    });
  });

  it("rejects an invalid date", () => {
    for (const date of ["2026-02-30", "26-12-01", "2026/12/01", ""]) {
      assert.throws(() => resolveBudgetPeriod(date, 25), RangeError, date);
    }
  });
});

describe("resolveTransactionPeriod", () => {
  const settings = { pay_schedules: SCHEDULES };

  it("prefers the actual transaction date over the posting date", () => {
    const transaction = { posted_date: "2026-12-28", transaction_date: "2026-12-23" };
    assert.equal(resolveTransactionPeriod(transaction, settings), "2026-12");
  });

  it("falls back to the posting date", () => {
    assert.equal(resolveTransactionPeriod({ posted_date: "2026-12-28" }, settings), "2027-01");
  });

  it("applies the ledger's extra public holidays", () => {
    const withHoliday = {
      pay_schedules: [{ source: "Salary", payday_day: 25, effective_from: "2026-01-01" }],
      extra_public_holidays: ["2026-11-25"],
    };
    assert.equal(resolveTransactionPeriod({ posted_date: "2026-11-24" }, withHoliday), "2026-12");
  });
});

describe("getPeriodBounds", () => {
  const settings = { pay_schedules: SCHEDULES };

  it("runs from the funding payday to the day before the next one", () => {
    assert.deepEqual(getPeriodBounds("2026-11", settings), { start: "2026-10-30", end: "2026-11-29" });
    assert.deepEqual(getPeriodBounds("2026-12", settings), { start: "2026-11-30", end: "2026-12-23" });
    assert.deepEqual(getPeriodBounds("2027-01", settings), { start: "2026-12-24", end: "2027-01-24" });
  });

  it("agrees with resolveBudgetPeriod on every day", () => {
    for (const period of ["2025-03", "2025-12", "2026-06", "2026-11", "2026-12", "2027-01", "2027-04", "2028-01"]) {
      const { start, end } = getPeriodBounds(period, settings);
      assert.notEqual(resolveBudgetPeriod(addDays(start, -1), SCHEDULES), period, `day before ${period}`);
      assert.notEqual(resolveBudgetPeriod(addDays(end, 1), SCHEDULES), period, `day after ${period}`);
      for (let date = start; date <= end; date = addDays(date, 1)) {
        assert.equal(resolveBudgetPeriod(date, SCHEDULES), period, date);
      }
    }
  });

  it("applies the ledger's extra public holidays", () => {
    const withHoliday = { ...settings, extra_public_holidays: ["2027-01-25"] };
    assert.deepEqual(getPeriodBounds("2027-01", withHoliday), { start: "2026-12-24", end: "2027-01-21" });
  });

  it("throws PeriodBoundsError when no payday funds or ends the period", () => {
    assert.throws(() => getPeriodBounds("2025-01", settings), PeriodBoundsError);
    const ended = { pay_schedules: [{ source: "Old job", payday_day: 25, effective_from: "2026-01-01", effective_until: "2026-06-30" }] };
    assert.throws(() => getPeriodBounds("2026-07", ended), /No pay schedule has a payday in 2026-07/);
  });

  it("rejects a malformed period", () => {
    assert.throws(() => getPeriodBounds("2027-13", settings), RangeError);
  });
});

describe("month overrides", () => {
  // Contractor payouts to 30 Nov 2026, then a salary on the 25th that is paid on the 18th every December.
  const schedules: PaySchedule[] = [
    { source: "Contractor payouts", payday_day: 31, effective_from: "2026-01-01", effective_until: "2026-11-30" },
    { source: "Salary", payday_day: 25, effective_from: "2026-12-01", month_overrides: [{ month: 12, payday_day: 18 }] },
  ];
  const settings = { pay_schedules: schedules };

  it("uses the override day in its month only", () => {
    assert.equal(scheduleTargetDay(schedules[1]!, 12), 18);
    assert.equal(scheduleTargetDay(schedules[1]!, 1), 25);
    assert.equal(scheduleTargetDay(schedules[0]!, 12), 31);
  });

  it("starts the next period on the early December payday", () => {
    assert.equal(resolveBudgetPeriod("2026-12-17", schedules), "2026-12");
    assert.equal(resolveBudgetPeriod("2026-12-18", schedules), "2027-01");
    assert.equal(resolveBudgetPeriod("2026-12-24", schedules), "2027-01");
    assert.equal(resolveBudgetPeriod("2027-01-25", schedules), "2027-02");
    assert.deepEqual(getPeriodBounds("2026-12", settings), { start: "2026-11-30", end: "2026-12-17" });
    assert.deepEqual(getPeriodBounds("2027-01", settings), { start: "2026-12-18", end: "2027-01-24" });
  });

  it("still moves back from a weekend", () => {
    // 18 Dec 2027 is a Saturday.
    assert.equal(resolveBudgetPeriod("2027-12-16", schedules), "2027-12");
    assert.equal(resolveBudgetPeriod("2027-12-17", schedules), "2028-01");
    assert.deepEqual(getPeriodBounds("2028-01", settings), { start: "2027-12-17", end: "2028-01-24" });
  });

  it("ignores an override payday outside the schedule's range", () => {
    const late: PaySchedule[] = [
      { source: "Contractor payouts", payday_day: 31, effective_from: "2026-01-01", effective_until: "2026-12-19" },
      { source: "Salary", payday_day: 25, effective_from: "2026-12-20", month_overrides: [{ month: 12, payday_day: 18 }] },
    ];
    // Neither schedule pays in December 2026: the 18th is before the salary starts,
    // and the 31st is after the payouts end.
    assert.equal(resolveBudgetPeriod("2026-12-31", late), "2026-12");
    assert.equal(resolveBudgetPeriod("2027-01-25", late), "2027-02");
  });
});
