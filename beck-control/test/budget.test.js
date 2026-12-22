import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUDGET_DEFAULTS, budgetState, currentRequest, minutesBetween, startOfWeek, trimLedger, validateBudget, validateRequest, weeklyHistory,
} from "../src/budget.js";
import { createVapidKeys, sendPush, validEndpoint } from "../src/push.js";

const TZ = "America/Los_Angeles";
const MIN = 60_000;
// Tue Jan 12 2027 h:m PST; `day` shifts the date.
const at = (h, m = 0, day = 12) => Date.UTC(2027, 0, day, h + 8, m);
const budget = { ...BUDGET_DEFAULTS, enabled: true };
const used = (from, mins) => ({ from, to: from + mins * MIN });
const state = (o) => budgetState({ budget, ledger: [], timeZone: TZ, ...o });

test("a fresh week offers the nightly maximum", () => {
  const s = state({ now: at(20, 25) });
  assert.deepEqual([s.weekLeft, s.dayLeft, s.available, s.latest, s.reason], [90, 30, 30, "9:30pm", ""]);
});

test("never past the latest time", () => {
  assert.equal(state({ now: at(21, 10) }).available, 20);
  assert.equal(state({ now: at(21, 10) + 30_000 }).available, 19); // mid-minute rounds down
  assert.equal(state({ now: at(21, 30) }).reason, "late");
  assert.equal(state({ now: at(23, 0) }).reason, "late");
  // Extending a running session counts from its end.
  assert.equal(state({ now: at(21, 0), endsAt: at(21, 15), ledger: [used(at(21, 0), 15)] }).available, 15);
});

test("Friday and Saturday use the weekend time; Sunday is a school night", () => {
  assert.equal(state({ now: at(22, 0, 15) }).available, 30);
  assert.equal(state({ now: at(22, 0, 16) }).available, 30);
  assert.equal(state({ now: at(22, 0, 17) }).reason, "late");
});

test("not overnight, not when off, not when a parent ended it", () => {
  assert.equal(state({ now: at(0, 5) }).reason, "early");
  assert.equal(state({ now: at(7, 59) }).reason, "early");
  assert.equal(budgetState({ budget: BUDGET_DEFAULTS, ledger: [], now: at(20), timeZone: TZ }).reason, "off");
  assert.equal(state({ now: at(20), lockedUntil: at(0, 0, 13) }).reason, "locked");
  assert.equal(state({ now: at(20, 0, 13), lockedUntil: at(0, 0, 13) }).available, 30);
});

test("weekly and nightly limits, and the Monday reset", () => {
  const three = [used(at(20, 0, 11), 30), used(at(20, 0, 12), 30), used(at(20, 0, 13), 30)];
  assert.equal(state({ now: at(20, 0, 14), ledger: three }).reason, "week");
  assert.equal(state({ now: at(21, 0), ledger: [used(at(20), 30)] }).reason, "night");
  assert.equal(state({ now: at(20, 0, 18), ledger: three }).available, 30); // next Monday
  assert.equal(state({ now: at(20, 0, 17), ledger: three }).weekLeft, 0); // Sunday is still this week
});

test("startOfWeek is Monday midnight, across daylight-saving changes too", () => {
  assert.equal(startOfWeek(at(20), TZ), at(0, 0, 11));
  assert.equal(startOfWeek(at(0, 0, 11), TZ), at(0, 0, 11));
  // Mar 14 2027 is the spring change; Mon Mar 8 is PST, Mon Mar 15 is PDT.
  assert.equal(startOfWeek(Date.UTC(2027, 2, 17, 12), TZ), Date.UTC(2027, 2, 15, 7));
  assert.equal(startOfWeek(Date.UTC(2027, 2, 17, 12), TZ, 1), Date.UTC(2027, 2, 8, 8));
});

test("stopping early gives the rest back", () => {
  const ledger = trimLedger([used(at(20), 15), used(at(20, 15), 15)], at(20, 10));
  assert.equal(minutesBetween(ledger, 0, Infinity), 10);
  assert.equal(state({ now: at(20, 10), ledger }).available, 20);
});

test("weeklyHistory, newest first", () => {
  const h = weeklyHistory([used(at(20, 0, 12), 30), used(at(20, 0, 6), 25)], at(21), TZ, 3);
  assert.deepEqual(h.map((w) => w.minutes), [30, 25, 0]);
});

test("validation", () => {
  assert.equal(validateBudget({ ...budget, enabled: "yes" }).enabled, false);
  assert.throws(() => validateBudget({ ...budget, weekly: 20 }), /nightly/);
  assert.throws(() => validateBudget({ ...budget, latestSchool: 24 * 60 }));
  assert.throws(() => validateRequest({ kind: "block", minutes: 30, reason: "x" }));
  assert.throws(() => validateRequest({ kind: "extend", minutes: 500, reason: "x" }));
  assert.throws(() => validateRequest({ kind: "extend", minutes: 30, reason: "  " }));
  assert.equal(validateRequest({ kind: "homework", minutes: 30, reason: " math \n quiz " }).reason, "math quiz");
});

test("an unanswered request expires after an hour", () => {
  const r = { status: "pending", ts: at(20) };
  assert.equal(currentRequest(r, at(20, 59)).status, "pending");
  assert.equal(currentRequest(r, at(21, 1)).status, "expired");
  assert.equal(currentRequest(undefined, at(20)), null);
});

test("push: only real push services, and a signature that verifies", async () => {
  assert.ok(validEndpoint("https://web.push.apple.com/abc"));
  for (const bad of ["http://web.push.apple.com/a", "https://evil.com/", "https://web.push.apple.com.evil.com/", "nope"]) assert.ok(!validEndpoint(bad));
  const keys = await createVapidKeys();
  let sent;
  const status = await sendPush("https://web.push.apple.com/abc", keys, "https://becklande.com", async (url, init) => {
    sent = init;
    return new Response(null, { status: 201 });
  });
  assert.equal(status, 201);
  const [, jwt, k] = sent.headers.Authorization.match(/^vapid t=(.+), k=(.+)$/);
  assert.equal(k, keys.publicKey);
  const [h, p, sig] = jwt.split(".");
  assert.equal(JSON.parse(Buffer.from(p, "base64url")).aud, "https://web.push.apple.com");
  const pub = await crypto.subtle.importKey("raw", Buffer.from(k, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, Buffer.from(sig, "base64url"), new TextEncoder().encode(`${h}.${p}`)));
});
