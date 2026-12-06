/**
 * South African public holidays (Public Holidays Act 36 of 1994).
 *
 * One-off holidays the President declares (e.g. election days) are not
 * predictable, so they belong in the ledger's `settings.extra_public_holidays`.
 */

import { addDays, dayOfWeek, toIsoDate } from "./dates.ts";
import type { IsoDate } from "./types.ts";

const FIXED_HOLIDAYS: readonly [month: number, day: number][] = [
  [1, 1], // New Year's Day
  [3, 21], // Human Rights Day
  [4, 27], // Freedom Day
  [5, 1], // Workers' Day
  [6, 16], // Youth Day
  [8, 9], // National Women's Day
  [9, 24], // Heritage Day
  [12, 16], // Day of Reconciliation
  [12, 25], // Christmas Day
  [12, 26], // Day of Goodwill
];

const SUNDAY = 0;
const SATURDAY = 6;

/** Easter Sunday in the Gregorian calendar (anonymous Gregorian algorithm). */
export function getEasterSunday(year: number): IsoDate {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return toIsoDate(year, month, day);
}

/**
 * All public holidays observed in `year`, sorted. A holiday falling on a
 * Sunday is also observed on the following Monday.
 */
export function getSouthAfricanPublicHolidays(year: number): IsoDate[] {
  if (!Number.isInteger(year) || year < 1995 || year > 9999) {
    throw new RangeError(`Year must be an integer from 1995 (the first year under the current Act), got ${year}`);
  }
  const easter = getEasterSunday(year);
  const holidays = new Set<IsoDate>([
    ...FIXED_HOLIDAYS.map(([month, day]) => toIsoDate(year, month, day)),
    addDays(easter, -2), // Good Friday
    addDays(easter, 1), // Family Day
  ]);
  for (const holiday of [...holidays]) {
    if (dayOfWeek(holiday) === SUNDAY) holidays.add(addDays(holiday, 1));
  }
  return [...holidays].sort();
}

/** A weekday that is not a public holiday. */
export function isBusinessDay(date: IsoDate, holidays: ReadonlySet<IsoDate>): boolean {
  const weekday = dayOfWeek(date);
  return weekday !== SATURDAY && weekday !== SUNDAY && !holidays.has(date);
}
