// Beck's weekly extra-time budget: pure logic, unit tested with node:test.
//
// The ledger is a list of intervals { from, to } of budget time. `to` is the planned
// end until the session stops; ending early trims it, which gives the rest back.

import { clockLabel, startOfDay } from "./logic.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
// Budget time can't be used overnight: only from 8am to that night's latest time.
export const EARLIEST = 8 * 60;
export const LEDGER_KEEP_MS = 60 * DAY;
export const REQUEST_TTL_MS = 60 * MIN;
export const ASK_AGAIN_MS = 10 * MIN;

export const BUDGET_DEFAULTS = {
  enabled: false,
  weekly: 90,
  nightly: 30,
  latestSchool: 21 * 60 + 30, // Sun-Thu, minutes after midnight
  latestWeekend: 23 * 60 + 30, // Fri-Sat
};

export function validateBudget(input) {
  const int = (name, min, max) => {
    const n = Number(input?.[name]);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Budget: ${name} must be ${min} to ${max}`);
    return n;
  };
  const budget = {
    enabled: input?.enabled === true,
    weekly: int("weekly", 5, 600),
    nightly: int("nightly", 5, 240),
    latestSchool: int("latestSchool", 12 * 60, 23 * 60 + 55),
    latestWeekend: int("latestWeekend", 12 * 60, 23 * 60 + 55),
  };
  if (budget.nightly > budget.weekly) throw new Error("The nightly maximum can't be more than the weekly budget");
  return budget;
}

function local(ts, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(ts))
      .map((x) => [x.type, x.value]),
  );
  return { minutes: +p.hour * 60 + +p.minute, weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}

/** Midnight at the start of the week (Monday) containing `ts`; `back` whole weeks earlier. */
export function startOfWeek(ts, timeZone, back = 0) {
  const days = ((local(ts, timeZone).weekday + 6) % 7) + back * 7;
  // Step from midday so a daylight-saving change can't land on the wrong date.
  return startOfDay(startOfDay(ts, timeZone) + DAY / 2 - days * DAY, timeZone);
}

/** Whole minutes of budget time that started in [from, to). Rounded up: a used minute counts. */
export function minutesBetween(ledger, from, to) {
  let ms = 0;
  for (const x of ledger) if (x.from >= from && x.from < to) ms += Math.max(0, x.to - x.from);
  return Math.max(0, Math.ceil(ms / MIN - 0.01));
}

/** Where the budget stands. `endsAt`: end of a budget session already running, or null. */
export function budgetState({ budget, ledger, now, timeZone, endsAt = null, lockedUntil = 0 }) {
  const { minutes, weekday } = local(now, timeZone);
  const latest = weekday === 5 || weekday === 6 ? budget.latestWeekend : budget.latestSchool;
  const weekLeft = Math.max(0, budget.weekly - minutesBetween(ledger, startOfWeek(now, timeZone), Infinity));
  const dayLeft = Math.max(0, budget.nightly - minutesBetween(ledger, startOfDay(now, timeZone), Infinity));
  const cutoff = Math.floor(now / MIN) * MIN + (latest - minutes) * MIN;
  const untilCutoff = Math.max(0, Math.floor((cutoff - Math.max(now, endsAt ?? 0)) / MIN));

  let reason = "";
  if (!budget.enabled) reason = "off";
  else if (lockedUntil > now) reason = "locked";
  else if (minutes < EARLIEST) reason = "early";
  else if (!weekLeft) reason = "week";
  else if (!dayLeft) reason = "night";
  else if (!untilCutoff) reason = "late";
  return {
    enabled: budget.enabled,
    weekly: budget.weekly,
    nightly: budget.nightly,
    weekLeft,
    dayLeft,
    latest: clockLabel(latest),
    available: reason ? 0 : Math.min(weekLeft, dayLeft, untilCutoff),
    reason,
  };
}

/** Stops budget time at `now`: running intervals are trimmed, ones that haven't begun dropped. */
export function trimLedger(ledger, now) {
  return ledger.filter((x) => x.from < now).map((x) => (x.to > now ? { ...x, to: now } : x));
}

/** Budget minutes used in each of the last `weeks` weeks, newest first. */
export function weeklyHistory(ledger, now, timeZone, weeks = 5) {
  const out = [];
  let end = Infinity;
  for (let i = 0; i < weeks; i++) {
    const start = startOfWeek(now, timeZone, i);
    out.push({ start, minutes: minutesBetween(ledger, start, end) });
    end = start;
  }
  return out;
}

export function validateRequest(input) {
  const kind = input?.kind;
  if (kind !== "extend" && kind !== "homework") throw new Error("Pick what the time is for");
  const minutes = Number(input?.minutes);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) throw new Error("Ask for 5 to 120 minutes");
  const reason = String(input?.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (!reason) throw new Error("Say what it's for");
  return { kind, minutes, reason };
}

/** A pending request goes stale after an hour, so an old one can't be approved by accident. */
export function currentRequest(request, now) {
  if (request?.status === "pending" && now - request.ts > REQUEST_TTL_MS) return { ...request, status: "expired" };
  return request ?? null;
}
