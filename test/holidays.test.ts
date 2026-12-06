import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getEasterSunday, getSouthAfricanPublicHolidays, isBusinessDay } from "../src/holidays.ts";

describe("getEasterSunday", () => {
  const known: [number, string][] = [
    [2019, "2019-04-21"],
    [2024, "2024-03-31"],
    [2025, "2025-04-20"],
    [2026, "2026-04-05"],
    [2027, "2027-03-28"],
    [2028, "2028-04-16"],
    [2038, "2038-04-25"], // latest possible date
    [2285, "2285-03-22"], // earliest possible date
  ];
  for (const [year, easter] of known) {
    it(`finds Easter ${year}`, () => assert.equal(getEasterSunday(year), easter));
  }
});

describe("getSouthAfricanPublicHolidays", () => {
  it("lists 2026, observing Women's Day (a Sunday) on the Monday", () => {
    assert.deepEqual(getSouthAfricanPublicHolidays(2026), [
      "2026-01-01",
      "2026-03-21",
      "2026-04-03", // Good Friday
      "2026-04-06", // Family Day
      "2026-04-27",
      "2026-05-01",
      "2026-06-16",
      "2026-08-09",
      "2026-08-10", // Women's Day observed
      "2026-09-24",
      "2026-12-16",
      "2026-12-25",
      "2026-12-26",
    ]);
  });

  it("lists 2027, observing Human Rights Day and Day of Goodwill on the Monday", () => {
    assert.deepEqual(getSouthAfricanPublicHolidays(2027), [
      "2027-01-01",
      "2027-03-21",
      "2027-03-22", // Human Rights Day observed
      "2027-03-26", // Good Friday
      "2027-03-29", // Family Day
      "2027-04-27",
      "2027-05-01",
      "2027-06-16",
      "2027-08-09",
      "2027-09-24",
      "2027-12-16",
      "2027-12-25",
      "2027-12-26",
      "2027-12-27", // Day of Goodwill observed
    ]);
  });

  it("adds no extra day when Christmas is a Sunday and the Monday is already a holiday", () => {
    const holidays = getSouthAfricanPublicHolidays(2022);
    assert.ok(holidays.includes("2022-12-26"));
    assert.ok(!holidays.includes("2022-12-27"));
  });

  it("rejects years outside the supported range", () => {
    for (const year of [1994, 2026.5, 10000]) {
      assert.throws(() => getSouthAfricanPublicHolidays(year), RangeError);
    }
  });
});

describe("isBusinessDay", () => {
  const holidays = new Set(getSouthAfricanPublicHolidays(2026));

  it("accepts an ordinary weekday", () => assert.equal(isBusinessDay("2026-11-25", holidays), true));
  it("rejects Saturday and Sunday", () => {
    assert.equal(isBusinessDay("2026-11-21", holidays), false);
    assert.equal(isBusinessDay("2026-11-22", holidays), false);
  });
  it("rejects a weekday public holiday", () => assert.equal(isBusinessDay("2026-12-25", holidays), false));
});
