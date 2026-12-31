import * as z from "zod";

const MAX_RANGE_DAYS = 31;

export const DAY_MS = 86_400_000;

export const DATE_RANGE_MESSAGE = `Use a date range in order, covering at most ${MAX_RANGE_DAYS} calendar days. Split larger requests.`;

export const calendarDate = z.iso.date().describe("Calendar date as YYYY-MM-DD.");

export function isBoundedDateRange(start: string | undefined, end: string | undefined): boolean {
  if (start === undefined || end === undefined) {
    return true;
  }

  const days = (Date.parse(end) - Date.parse(start)) / DAY_MS;

  return days >= 0 && days < MAX_RANGE_DAYS;
}

/** Every calendar date from `startDate` to `endDate`, inclusive. */
export function calendarDates(startDate: string, endDate: string): string[] {
  const dates: string[] = [];

  // Calendar labels only: UTC arithmetic cannot skip or repeat a day at a clock change.
  for (let day = Date.parse(startDate); day <= Date.parse(endDate); day += DAY_MS) {
    dates.push(new Date(day).toISOString().slice(0, 10));
  }

  return dates;
}
