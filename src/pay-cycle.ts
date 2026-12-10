/**
 * Pay-cycle rules: effective paydays (preceding business day) and the
 * forward-looking budget period a date belongs to.
 */

import { addDays, addMonths, daysInMonth, isIsoDate, isPeriodId, parseIsoDate, toIsoDate, toPeriodId } from "./dates.ts";
import { getSouthAfricanPublicHolidays, isBusinessDay } from "./holidays.ts";
import type { IsoDate, PaydayOverride, PaySchedule, PeriodId, Settings, Transaction } from "./types.ts";

export class PayScheduleGapError extends Error {
  override name = "PayScheduleGapError";
  readonly date: IsoDate;

  constructor(date: IsoDate) {
    super(`No pay schedule has a payday on or before ${date}; add or extend a schedule in settings.pay_schedules`);
    this.date = date;
  }
}

export interface ResolveBudgetPeriodOptions {
  /** An explicit `YYYY-MM` period, returned unchanged. */
  override?: PeriodId;
  /** One-off public holidays added to the built-in South African calendar. */
  extraHolidays?: Iterable<IsoDate>;
}

/** A pay schedule, or a bare payday that applies to every month. */
interface ScheduleWindow {
  payday_day: number;
  effective_from?: IsoDate;
  effective_until?: IsoDate;
  month_overrides?: readonly PaydayOverride[];
}

/** The schedule's target day for `month` (1–12), taking any month override. */
export function scheduleTargetDay(schedule: ScheduleWindow, month: number): number {
  return schedule.month_overrides?.find((override) => override.month === month)?.payday_day ?? schedule.payday_day;
}

/** The schedule's effective payday in a month, or undefined when it falls outside the schedule's range. */
function schedulePayday(
  schedule: ScheduleWindow,
  year: number,
  month: number,
  extraHolidays: Iterable<IsoDate>,
): IsoDate | undefined {
  const payday = getEffectivePayday(year, month, scheduleTargetDay(schedule, month), extraHolidays);
  if (schedule.effective_from !== undefined && payday < schedule.effective_from) return undefined;
  if (schedule.effective_until !== undefined && payday > schedule.effective_until) return undefined;
  return payday;
}

const MIN_YEAR = 1995;
const MAX_YEAR = 9999;
const saHolidayCache = new Map<number, readonly IsoDate[]>();

function saHolidays(year: number): readonly IsoDate[] {
  let holidays = saHolidayCache.get(year);
  if (holidays === undefined) {
    holidays = getSouthAfricanPublicHolidays(year);
    saHolidayCache.set(year, holidays);
  }
  return holidays;
}

function holidaySet(year: number, extraHolidays: Iterable<IsoDate>): Set<IsoDate> {
  const holidays = new Set<IsoDate>(saHolidays(year));
  // A rollback from early January can cross into the previous year.
  if (year > MIN_YEAR) for (const holiday of saHolidays(year - 1)) holidays.add(holiday);
  for (const holiday of extraHolidays) {
    if (!isIsoDate(holiday)) throw new RangeError(`Invalid extra holiday "${holiday}", expected YYYY-MM-DD`);
    holidays.add(holiday);
  }
  return holidays;
}

/**
 * The day salary actually lands for `targetDay` of `month` (1–12): capped to the
 * month's last day, then rolled back past weekends and public holidays to the
 * preceding business day.
 */
export function getEffectivePayday(
  year: number,
  month: number,
  targetDay: number,
  extraHolidays: Iterable<IsoDate> = [],
): IsoDate {
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) {
    throw new RangeError(`Year must be an integer from ${MIN_YEAR} to ${MAX_YEAR}, got ${year}`);
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Month must be an integer from 1 to 12, got ${month}`);
  }
  if (!Number.isInteger(targetDay) || targetDay < 1 || targetDay > 31) {
    throw new RangeError(`Target day must be an integer from 1 to 31, got ${targetDay}`);
  }

  const holidays = holidaySet(year, extraHolidays);
  let payday = toIsoDate(year, month, Math.min(targetDay, daysInMonth(year, month)));
  while (!isBusinessDay(payday, holidays)) payday = addDays(payday, -1);
  return payday;
}

/**
 * The budget period `dateStr` belongs to: the month after the most recent
 * effective payday on or before it. Money arriving on or after payday funds
 * next month, so spending from payday onwards counts against next month too.
 *
 * `targetPayday` is a day of the month, or pay schedules for pay structures
 * that change over time. A schedule only produces paydays that fall within its
 * `effective_from`…`effective_until` range, and uses its `month_overrides`
 * target day in those months.
 */
export function resolveBudgetPeriod(
  dateStr: IsoDate,
  targetPayday: number | readonly PaySchedule[],
  options: ResolveBudgetPeriodOptions = {},
): PeriodId {
  if (options.override !== undefined) {
    if (!isPeriodId(options.override)) {
      throw new RangeError(`Invalid budget period override "${options.override}", expected YYYY-MM`);
    }
    return options.override;
  }

  const { year, month } = parseIsoDate(dateStr);
  const schedules: readonly ScheduleWindow[] =
    typeof targetPayday === "number" ? [{ payday_day: targetPayday }] : targetPayday;
  const extraHolidays = [...(options.extraHolidays ?? [])];

  let latest: { payday: IsoDate; year: number; month: number } | undefined;
  for (const offset of [-1, 0, 1]) {
    const candidate = addMonths(year, month, offset);
    for (const schedule of schedules) {
      const payday = schedulePayday(schedule, candidate.year, candidate.month, extraHolidays);
      if (payday === undefined) continue;
      if (payday <= dateStr && (latest === undefined || payday > latest.payday)) {
        latest = { payday, ...candidate };
      }
    }
  }

  if (latest === undefined) throw new PayScheduleGapError(dateStr);
  const funded = addMonths(latest.year, latest.month, 1);
  return toPeriodId(funded.year, funded.month);
}

/**
 * The default budget period for a ledger transaction, using the actual
 * transaction date when known and the bank's posting date otherwise.
 */
export function resolveTransactionPeriod(
  transaction: Pick<Transaction, "posted_date" | "transaction_date">,
  settings: Pick<Settings, "pay_schedules" | "extra_public_holidays">,
): PeriodId {
  return resolveBudgetPeriod(transaction.transaction_date ?? transaction.posted_date, settings.pay_schedules, {
    extraHolidays: settings.extra_public_holidays ?? [],
  });
}

export class PeriodBoundsError extends Error {
  override name = "PeriodBoundsError";
  readonly periodId: PeriodId;

  constructor(periodId: PeriodId, message: string) {
    super(message);
    this.periodId = periodId;
  }
}

export interface PeriodBounds {
  /** The effective payday that funds the period. */
  start: IsoDate;
  /** The day before the next effective payday. */
  end: IsoDate;
}

/**
 * The first and last day of a budget period: from the payday in the previous
 * month up to the day before the payday in the period's own month. Every date
 * from `start` to `end` resolves to `periodId` with `resolveBudgetPeriod`.
 */
export function getPeriodBounds(
  periodId: PeriodId,
  settings: Pick<Settings, "pay_schedules" | "extra_public_holidays">,
): PeriodBounds {
  if (!isPeriodId(periodId)) throw new RangeError(`Invalid budget period "${periodId}", expected YYYY-MM`);
  const [year, month] = periodId.split("-").map(Number) as [number, number];
  const extraHolidays = settings.extra_public_holidays ?? [];

  const earliestPayday = (y: number, m: number): IsoDate | undefined => {
    let earliest: IsoDate | undefined;
    for (const schedule of settings.pay_schedules) {
      const payday = schedulePayday(schedule, y, m, extraHolidays);
      if (payday === undefined) continue;
      if (earliest === undefined || payday < earliest) earliest = payday;
    }
    return earliest;
  };

  const previous = addMonths(year, month, -1);
  const start = earliestPayday(previous.year, previous.month);
  if (start === undefined) {
    throw new PeriodBoundsError(
      periodId,
      `No pay schedule has a payday in ${toPeriodId(previous.year, previous.month)} to fund ${periodId}`,
    );
  }
  const next = earliestPayday(year, month);
  if (next === undefined) {
    throw new PeriodBoundsError(periodId, `No pay schedule has a payday in ${periodId} to end the period`);
  }
  return { start, end: addDays(next, -1) };
}
