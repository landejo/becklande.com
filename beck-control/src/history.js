// Extra-time history: how much time the limits were off each day, and who it came from.
// Pure logic, unit tested with node:test.

import { startOfWeek } from "./budget.js";
import { startOfDay } from "./logic.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
export const HISTORY_KEEP_MS = 90 * DAY;

function overlap(intervals, from, to, now) {
  let ms = 0;
  for (const x of intervals) ms += Math.max(0, Math.min(x.to ?? now, now, to) - Math.max(x.from, from));
  return ms;
}

/**
 * Weeks (Monday first), newest first, back to the first one with anything in it.
 * extra:  limits-off stretches { from, to, kind }; `to: null` means still off.
 * ledger: Beck's budget intervals. They're part of `extra`, so "given" is what's left over.
 * asks:   Beck's requests { ts, status }.
 */
export function historyWeeks({ extra, ledger, asks, now, timeZone, max = 13 }) {
  const homework = extra.filter((x) => x.kind === "homework");
  const free = extra.filter((x) => x.kind !== "homework");
  const first = Math.min(now, ...extra.map((x) => x.from), ...asks.map((a) => a.ts));
  const weeks = [];
  for (let i = 0; i < max; i++) {
    const start = startOfWeek(now, timeZone, i);
    const days = [];
    for (let d = 0, from = start; d < 7 && from <= now; d++) {
      // From midday, so a daylight-saving change can't skip or repeat a date.
      const to = startOfDay(from + DAY * 1.5, timeZone);
      const budgetMs = overlap(ledger, from, to, now);
      days.push({
        start: from,
        budget: Math.round(budgetMs / MIN),
        given: Math.round(Math.max(0, overlap(free, from, to, now) - budgetMs) / MIN),
        homework: Math.round(overlap(homework, from, to, now) / MIN),
      });
      from = to;
    }
    const end = i ? weeks[i - 1].start : Infinity;
    const asked = asks.filter((a) => a.ts >= start && a.ts < end);
    const sum = (key) => days.reduce((n, day) => n + day[key], 0);
    weeks.push({
      start,
      days,
      budget: sum("budget"),
      given: sum("given"),
      homework: sum("homework"),
      nights: days.filter((day) => day.budget + day.given + day.homework > 0).length,
      asked: asked.length,
      approved: asked.filter((a) => a.status === "approved").length,
    });
    if (start <= first) break;
  }
  return weeks;
}

// --- Limits left off ---------------------------------------------------------

// Long enough not to nag about a quick change in the Firewalla app.
export const LEFT_OFF_AFTER_MS = 25 * MIN;
const REMIND_MS = DAY;

/**
 * Limit rules that are paused although this app didn't pause them, e.g. switched off in
 * the Firewalla app and forgotten. `known` is what an earlier check found, by rule id:
 * { since, notifiedAt, ignored }. Rules that are back on drop out, so the next time counts afresh.
 */
export function trackLeftOff({ known, rules, config, session, now }) {
  const ours = new Set((session?.changes ?? []).map((c) => c.id));
  const next = {};
  for (const r of rules) {
    if (!config.limitRuleIds.includes(r.id) || r.status !== "paused" || ours.has(r.id)) continue;
    // Paused in Firewalla with an end time: it comes back by itself.
    if (r.resumeTs && r.resumeTs * (r.resumeTs < 1e12 ? 1000 : 1) > now) continue;
    next[r.id] = known[r.id] ?? { since: now, notifiedAt: null, ignored: false };
  }
  return next;
}

/**
 * Ids worth telling the parents about. None while Limits off or Homework runs: the limits
 * are meant to be off then, and turning one back on would cut that session short.
 */
export function leftOffIds(known, now, session = null) {
  if (session && session.kind !== "block") return [];
  return Object.keys(known).filter((id) => !known[id].ignored && now - known[id].since >= LEFT_OFF_AFTER_MS);
}

/** Of those, the ones to send a notification for now: the first time, then once a day. */
export function leftOffToNotify(known, now, session = null) {
  return leftOffIds(known, now, session).filter((id) => !known[id].notifiedAt || now - known[id].notifiedAt >= REMIND_MS);
}
