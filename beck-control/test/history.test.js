import { test } from "node:test";
import assert from "node:assert/strict";
import { historyWeeks, leftOffIds, leftOffToNotify, trackLeftOff } from "../src/history.js";

const TZ = "America/Los_Angeles";
const MIN = 60_000;
// Tue Jan 12 2027 h:m PST; `day` shifts the date.
const at = (h, m = 0, day = 12) => Date.UTC(2027, 0, day, h + 8, m);
const span = (from, mins, kind) => ({ from, to: from + mins * MIN, kind });
const weeks = (o) => historyWeeks({ extra: [], ledger: [], asks: [], timeZone: TZ, now: at(21), ...o });

test("budget time is separated from time the parents gave", () => {
  // 30 min of budget, then a parent added 15: one 45-minute stretch.
  const [w] = weeks({ extra: [span(at(20), 45, "extend"), span(at(18), 20, "homework")], ledger: [span(at(20), 30)] });
  assert.equal(w.days.length, 2); // Monday and today
  assert.deepEqual([w.days[1].budget, w.days[1].given, w.days[1].homework], [30, 15, 20]);
  assert.deepEqual([w.budget, w.given, w.homework, w.nights], [30, 15, 20, 1]);
});

test("a running stretch counts up to now, not to its planned end", () => {
  const [w] = weeks({ now: at(20, 10), extra: [{ from: at(20), to: null, kind: "extend" }], ledger: [span(at(20), 30)] });
  assert.deepEqual([w.budget, w.given], [10, 0]);
});

test("time across midnight is split between the days", () => {
  const [w] = weeks({ now: at(12, 0, 13), extra: [span(at(23, 30), 60, "extend")] });
  assert.deepEqual(w.days.map((d) => d.given), [0, 30, 30]);
});

test("weeks go back to the first record, and requests are counted in theirs", () => {
  const w = weeks({
    extra: [span(at(20, 0, -3), 15, "extend")], // Mon Dec 28
    asks: [{ ts: at(20), status: "approved" }, { ts: at(20, 30), status: "denied" }, { ts: at(20, 0, 5), status: "pending" }],
  });
  assert.equal(w.length, 3);
  assert.deepEqual(w.map((x) => [x.asked, x.approved, x.given]), [[2, 1, 0], [1, 0, 0], [0, 0, 15]]);
  assert.equal(w[1].days.length, 7);
  assert.equal(weeks({}).length, 1);
});

test("a daylight-saving week still has seven different days", () => {
  const [, w] = historyWeeks({ extra: [span(Date.UTC(2027, 2, 9, 4), 10)], ledger: [], asks: [], now: Date.UTC(2027, 2, 17, 12), timeZone: TZ });
  assert.equal(new Set(w.days.map((d) => new Date(d.start).toLocaleDateString("en-US", { timeZone: TZ }))).size, 7);
});

const config = { limitRuleIds: ["bed", "quota"], homeworkRuleIds: ["games"] };
const rules = (bed, extra = {}) => [{ id: "bed", status: bed, ...extra }, { id: "quota", status: "active" }, { id: "games", status: "paused" }];
const track = (o) => trackLeftOff({ known: {}, rules: rules("paused"), config, session: null, now: at(20), ...o });

test("a limit paused elsewhere is reported after 25 minutes", () => {
  const known = track({});
  assert.deepEqual(Object.keys(known), ["bed"]); // paused block rules are normal
  assert.deepEqual(leftOffToNotify(known, at(20, 10)), []);
  assert.deepEqual(leftOffToNotify(known, at(20, 30)), ["bed"]);
  // Quiet while the limits are meant to be off, but not during Block fun.
  assert.deepEqual(leftOffToNotify(known, at(20, 30), { kind: "homework" }), []);
  assert.deepEqual(leftOffToNotify(known, at(20, 30), { kind: "block" }), ["bed"]);
  assert.equal(track({ known, now: at(20, 30) }).bed.since, at(20)); // keeps when it was first seen
});

test("our own sessions and Firewalla's timed pauses are not reported", () => {
  assert.deepEqual(track({ session: { changes: [{ id: "bed", did: "paused" }] } }), {});
  assert.deepEqual(track({ rules: rules("paused", { resumeTs: at(21) / 1000 }) }), {});
  assert.deepEqual(Object.keys(track({ rules: rules("paused", { resumeTs: at(19) / 1000 }) })), ["bed"]);
});

test("one reminder a day, none once ignored, and a fresh start after it was back on", () => {
  const known = { bed: { since: at(18), notifiedAt: at(18, 30), ignored: false } };
  assert.deepEqual(leftOffToNotify(known, at(21)), []);
  assert.deepEqual(leftOffIds(known, at(21)), ["bed"]);
  assert.deepEqual(leftOffToNotify(known, at(18, 30, 13)), ["bed"]);
  known.bed.ignored = true;
  assert.deepEqual(leftOffIds(known, at(18, 30, 13)), []);
  assert.deepEqual(track({ known, rules: rules("active") }), {});
});
