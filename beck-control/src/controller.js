import { DurableObject } from "cloudflare:workers";
import { Firewalla } from "./firewalla.js";
import {
  bedtimeInfo,
  musicWanted,
  planMusic,
  MAX_BLOCK_MINUTES,
  MAX_MINUTES,
  extraMinutesToday,
  formatMinutes,
  nextExtraSince,
  planRevert,
  planStart,
  ruleLabel,
  startOfDay,
  validateConfig,
  validateMinutes,
} from "./logic.js";
import {
  ASK_AGAIN_MS,
  BUDGET_DEFAULTS,
  budgetState,
  currentRequest,
  trimLedger,
  validateBudget,
  validateRequest,
} from "./budget.js";
import { HISTORY_KEEP_MS, historyWeeks, leftOffIds, leftOffToNotify, trackLeftOff } from "./history.js";
import { createVapidKeys, sendPush, validEndpoint } from "./push.js";

const RETRY_MS = 2 * 60 * 1000;
const LOG_LIMIT = 100;
const LOGIN_MAX_FAILURES = 5;
// Tidal's domains (Firewalla domain rules also match subdomains).
export const MUSIC_DOMAINS = ["tidal.com", "tidalhifi.com", "wimpmusic.com"];
// Bedtime music window: every night 8:30pm-8am covers both bedtime schedules.
const BEDTIME_MUSIC_SCHEDULE = { cronTime: "30 20 * * *", duration: 11.5 * 60 * 60 };
const LOGIN_LOCK_MS = 15 * 60 * 1000;
// Beck's page may poll while it waits for an answer; it reads rules at most this often.
const RULES_CACHE_MS = 60 * 1000;
const MAX_SUBSCRIPTIONS = 10;

// Block targets the setup screen offers (the first four are pre-ticked) (Firewalla rule target types/values).
export const HOMEWORK_TARGETS = [
  { type: "category", value: "games", label: "Games (category)" },
  { type: "app", value: "youtube", label: "YouTube" },
  { type: "app", value: "discord", label: "Discord" },
  { type: "category", value: "video", label: "Video (category)" },
  { type: "app", value: "roblox", label: "Roblox" },
  { type: "app", value: "fortnite", label: "Fortnite" },
  { type: "app", value: "twitch", label: "Twitch" },
  { type: "category", value: "social", label: "Social (category)" },
];

// One instance ("main") holds all state: config, the active session, the log and
// login throttling. Its alarm is what ends a session on time.
export class Controller extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.queue = Promise.resolve();
  }

  // Serialize mutating operations: they interleave external API calls.
  exclusive(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  tz() {
    return this.env.TIMEZONE || "America/Los_Angeles";
  }

  fw() {
    return new Firewalla(this.env.MSP_DOMAIN, this.env.MSP_TOKEN);
  }

  async config() {
    return { limitRuleIds: [], homeworkRuleIds: [], musicRuleIds: [], ...((await this.ctx.storage.get("config")) ?? {}) };
  }

  // "Unblock music" timer and the music rules this app switched on.
  async music() {
    return { endsAt: null, owned: [], retry: false, ...((await this.ctx.storage.get("music")) ?? {}) };
  }

  // Switches the music (allow) rules on while Homework mode or an "Unblock music"
  // timer runs, and back off afterwards (only the ones this app turned on).
  async syncMusic() {
    const [config, session, music] = await Promise.all([this.config(), this.session(), this.music()]);
    if (!config.musicRuleIds.length && !music.owned.length) return;
    const want = musicWanted(session, music, Date.now());
    const fw = this.fw();
    const plan = planMusic({ want, config, rules: await fw.listRules(), owned: music.owned });
    const failed = plan.ops.length ? await this.apply(fw, plan.ops) : [];
    // A rule that failed to switch on isn't ours; one that failed to switch off stays ours (retried).
    music.owned = want
      ? plan.owned.filter((id) => !failed.some((f) => f.id === id))
      : failed.map((f) => f.id);
    music.retry = failed.length > 0;
    await this.ctx.storage.put("music", music);
    for (const f of failed) await this.log(`Music: ${f.error}`, "error");
  }

  // One alarm serves both timers (mode and music) plus retries.
  async armAlarm() {
    const [session, music] = await Promise.all([this.session(), this.music()]);
    const now = Date.now();
    const times = [];
    if (session) times.push(session.reverting ? now + RETRY_MS : session.endsAt);
    if (music.endsAt != null) times.push(music.endsAt);
    if (music.retry) times.push(now + RETRY_MS);
    if (times.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...times), now + 1000));
    else await this.ctx.storage.deleteAlarm();
  }

  startMusic(minutes, by = "web") {
    return this.exclusive(async () => {
      const mins = validateMinutes(minutes, "extend");
      const config = await this.config();
      if (!config.musicRuleIds.length) throw new Error("Create the music rules in Settings first");
      const music = await this.music();
      music.endsAt = Date.now() + mins * 60_000;
      await this.ctx.storage.put("music", music);
      await this.log(`Music unblocked · ${formatMinutes(mins)}${via(by)}`);
      await this.syncMusic();
      await this.armAlarm();
      return this.music();
    });
  }

  endMusic(by = "web") {
    return this.exclusive(async () => {
      const music = await this.music();
      if (music.endsAt == null) return music;
      music.endsAt = null;
      await this.ctx.storage.put("music", music);
      await this.log(`Music blocked again${via(by)}`);
      await this.syncMusic();
      await this.armAlarm();
      return this.music();
    });
  }

  async session() {
    return (await this.ctx.storage.get("session")) ?? null;
  }

  async log(message, level = "info") {
    const log = (await this.ctx.storage.get("log")) ?? [];
    log.unshift({ ts: Date.now(), level, message });
    await this.ctx.storage.put("log", log.slice(0, LOG_LIMIT));
  }

  // Records a finished stretch of "limits off" time (Limits off / Homework mode).
  async closeExtra({ extraSince: from, kind }, to) {
    const extra = ((await this.ctx.storage.get("extra")) ?? []).filter((x) => x.to > to - HISTORY_KEEP_MS);
    extra.push({ from, to, kind });
    await this.ctx.storage.put("extra", extra);
  }

  async status() {
    const [config, session, log, extra, music, budget, known] = await Promise.all([
      this.config(),
      this.session(),
      this.ctx.storage.get("log"),
      this.ctx.storage.get("extra"),
      this.music(),
      this.parentBudget(),
      this.leftOff(),
    ]);
    const now = Date.now();
    const open = session?.extraSince ? [{ from: session.extraSince, to: null }] : [];
    const extraToday = extraMinutesToday([...(extra ?? []), ...open], now, this.env.TIMEZONE || "America/Los_Angeles");
    let rules = [];
    let error = null;
    try {
      rules = await this.fw().listRules();
    } catch (e) {
      error = e.message;
    }
    const byId = new Map(rules.map((r) => [r.id, r]));
    const tz = this.env.TIMEZONE || "America/Los_Angeles";
    const describe = (id) => {
      const r = byId.get(id);
      return {
        id,
        label: ruleLabel(r),
        status: r ? r.status ?? "active" : "missing",
        action: r?.action,
        timeUsage: r?.timeUsage ?? null,
        // Scheduled block (bedtime): its hours and whether it's in effect right now.
        bedtime: r && !r.timeUsage ? bedtimeInfo(r.schedule, now, tz) : null,
      };
    };
    // Limits that were off at the last check and still are.
    const leftOff = leftOffIds(known, now, session)
      .filter((id) => byId.get(id)?.status === "paused")
      .map((id) => ({ label: ruleLabel(byId.get(id)), since: known[id].since }));
    return {
      now,
      leftOff,
      ...budget,
      extraToday,
      session,
      config,
      limits: config.limitRuleIds.map(describe),
      homework: config.homeworkRuleIds.map(describe),
      musicRules: config.musicRuleIds.map(describe),
      music: { endsAt: music.endsAt, on: musicWanted(session, music, now) },
      // Scheduled bedtime allow rules the app created ("Tidal at bedtime").
      bedtimeMusic: rules.some((r) => (r.notes ?? "").startsWith("Beck Control allow at bedtime") && (r.status ?? "active") === "active"),
      log: (log ?? []).slice(0, 30),
      error,
    };
  }

  async rules() {
    const rules = await this.fw().listRules();
    return {
      rules: rules.map((r) => ({
        id: r.id,
        gid: r.gid,
        label: ruleLabel(r),
        action: r.action,
        status: r.status ?? "active",
        target: r.target,
        scope: r.scope ?? null,
        schedule: r.schedule ?? null,
        timeUsage: r.timeUsage ?? null,
        notes: r.notes ?? "",
      })),
      config: await this.config(),
      homeworkTargets: HOMEWORK_TARGETS,
    };
  }

  saveConfig(input) {
    return this.exclusive(async () => {
      const session = await this.session();
      if (session) throw new Error("Go back to normal before changing settings");
      if ((await this.music()).owned.length) throw new Error("Stop music before changing settings");
      const config = validateConfig(input);
      await this.ctx.storage.put("config", config);
      await this.log(`Settings saved · ${config.limitRuleIds.length} limit, ${config.homeworkRuleIds.length} block, ${config.musicRuleIds.length} music rules`);
      return config;
    });
  }

  start(kind, minutes, by = "web") {
    return this.exclusive(() => this.startNow(kind, minutes, by));
  }

  // The body of start(); callers must already be inside exclusive().
  async startNow(kind, minutes, by) {
    const mins = validateMinutes(minutes, kind);
    const config = await this.config();
    if (kind !== "block" && !config.limitRuleIds.length) throw new Error("Pick the limit rules in Settings first");
    if (kind !== "extend" && !config.homeworkRuleIds.length) {
      throw new Error("Pick or create the block rules in Settings first");
    }
    const fw = this.fw();
    const current = await this.session();
    const rules = await fw.listRules();
    const plan = planStart({ kind, config, rules, changes: current?.changes ?? [] });

    // Record intent before calling the API, so a crash midway still gets reverted.
    // Reverting a change that never landed is harmless: pause/resume are idempotent
    // and the revert only restores each rule's original state.
    const now = Date.now();
    const session = {
      kind,
      by,
      startedAt: current?.startedAt ?? now,
      endsAt: now + mins * 60_000,
      extraSince: nextExtraSince(current, kind, now),
      changes: plan.changes,
      errors: [],
    };
    // Switching modes ends the limits-off stretch so far (Block fun turns the limits back on).
    if (current?.extraSince && session.extraSince !== current.extraSince) await this.closeExtra(current, now);
    // A parent's mode replaces Beck's own time: what he hadn't used yet goes back.
    if (by !== "beck") await this.trimBudget(now);
    await this.ctx.storage.put("session", session);
    await this.ctx.storage.setAlarm(session.endsAt);

    const failed = await this.apply(fw, plan.ops);
    if (failed.length) {
      // A change the plan dropped (homework block re-paused on switching to a plain
      // extension) that failed must stay tracked, or it would never be undone.
      for (const f of failed) {
        const prior = current?.changes.find((c) => c.id === f.id);
        if (prior && !session.changes.some((c) => c.id === f.id)) session.changes.push(prior);
      }
      session.errors = failed.map((f) => f.error);
      await this.ctx.storage.put("session", session);
    }

    const what = { extend: "Limits off", homework: "Homework mode", block: "Fun blocked" }[kind];
    await this.log(`${what} · ${formatMinutes(mins)}${via(by)}`);
    if (plan.missing.length) {
      const n = plan.missing.length;
      await this.log(`${n} rule${n > 1 ? "s" : ""} no longer in Firewalla; open Settings to fix`, "warn");
    }
    for (const e of session.errors) await this.log(e, "error");
    await this.syncMusic();
    await this.armAlarm();
    return session;
  }

  addTime(minutes, by = "web") {
    return this.exclusive(() => this.addNow(minutes, by));
  }

  async addNow(minutes, by) {
    const session = await this.session();
    if (!session) throw new Error("No active session");
    if (session.reverting) throw new Error("Limits are being restored. Try again in a few minutes.");
    const mins = validateMinutes(minutes, session.kind);
    const now = Date.now();
    const endsAt = Math.max(session.endsAt, now) + mins * 60_000;
    const max = session.kind === "block" ? MAX_BLOCK_MINUTES : MAX_MINUTES;
    if (endsAt - now > max * 60_000) throw new Error(`That would leave more than ${formatMinutes(max)} on the clock`);
    session.endsAt = endsAt;
    await this.ctx.storage.put("session", session);
    await this.armAlarm();
    await this.log(`Added ${formatMinutes(mins)}${via(by)}`);
    return session;
  }

  end(by = "web") {
    return this.exclusive(async () => {
      const session = await this.session();
      const now = Date.now();
      // A parent ending Beck's own time means "not tonight": otherwise he could just start it again.
      if (session?.by === "beck" && by !== "beck") {
        await this.ctx.storage.put("budgetLockedUntil", startOfDay(startOfDay(now, this.tz()) + 36 * 3600_000, this.tz()));
        await this.log("Beck's budget is off until tomorrow");
      }
      await this.trimBudget(now);
      const result = await this.revert(`Back to normal${via(by)}`);
      await this.syncMusic();
      await this.armAlarm();
      return result;
    });
  }

  async alarm() {
    await this.exclusive(async () => {
      const now = Date.now();
      const session = await this.session();
      if (session && now >= session.endsAt) await this.revert("Time's up · back to normal");
      const music = await this.music();
      if (music.endsAt != null && now >= music.endsAt) {
        music.endsAt = null;
        await this.ctx.storage.put("music", music);
        await this.log("Music time's up");
      }
      await this.syncMusic();
      await this.armAlarm();
    });
  }

  // Cron, every 30 minutes: make sure an active session still has its alarm, then look
  // for limits someone switched off in the Firewalla app and forgot.
  async tick() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.armAlarm();
    const notify = await this.exclusive(async () => {
      const now = Date.now();
      const rules = await this.fw().listRules();
      const [known, config, session] = await Promise.all([this.leftOff(), this.config(), this.session()]);
      const next = trackLeftOff({ known, rules, config, session, now });
      const ids = leftOffToNotify(next, now, session);
      for (const id of ids) next[id].notifiedAt = now;
      await this.ctx.storage.put("leftOff", next);
      return ids.map((id) => ruleLabel(rules.find((r) => r.id === id)));
    });
    if (!notify.length) return;
    await this.log(`Still off in Firewalla: ${notify.join(", ")}`, "warn");
    await this.notifyParents({
      title: notify.length > 1 ? "Some of Beck's limits are still off" : "One of Beck's limits is still off",
      body: `${notify.join(", ")}. Open to turn ${notify.length > 1 ? "them" : "it"} back on.`,
      tag: "left-off",
    });
  }

  async leftOff() {
    return (await this.ctx.storage.get("leftOff")) ?? {};
  }

  // Answers the "still off" card: turn those limits back on, or leave them off without
  // more reminders (until they've been back on once).
  answerLeftOff(turnOn, by = "web") {
    return this.exclusive(async () => {
      const known = await this.leftOff();
      const ids = leftOffIds(known, Date.now(), await this.session());
      if (!ids.length) return { ok: true };
      if (turnOn) {
        const failed = await this.apply(this.fw(), ids.map((id) => ({ id, op: "resume" })));
        for (const id of ids) if (!failed.some((f) => f.id === id)) delete known[id];
        await this.ctx.storage.put("leftOff", known);
        if (failed.length) throw new Error(failed.map((f) => f.error).join("\n"));
        await this.log(`Limits turned back on${via(by)}`);
      } else {
        for (const id of ids) known[id].ignored = true;
        await this.ctx.storage.put("leftOff", known);
        await this.log(`Limits left off; no more reminders${via(by)}`);
      }
      return { ok: true };
    });
  }

  async history() {
    const [session, extra, ledger, asks] = await Promise.all([
      this.session(),
      this.ctx.storage.get("extra"),
      this.ledger(),
      this.ctx.storage.get("asks"),
    ]);
    const open = session?.extraSince ? [{ from: session.extraSince, to: null, kind: session.kind }] : [];
    const weeks = historyWeeks({ extra: [...(extra ?? []), ...open], ledger, asks: asks ?? [], now: Date.now(), timeZone: this.tz() });
    return { weeks, timeZone: this.tz() };
  }

  async revert(reason) {
    const session = await this.session();
    if (!session) return null;
    const ops = planRevert(session.changes);
    const failed = await this.apply(this.fw(), ops);
    if (failed.length) {
      // Keep only what still needs undoing and try again shortly.
      session.changes = session.changes.filter((c) => failed.some((f) => f.id === c.id));
      session.endsAt = Math.min(session.endsAt, Date.now());
      session.errors = failed.map((f) => f.error);
      session.reverting = true;
      await this.ctx.storage.put("session", session);
      await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
      for (const f of failed) await this.log(`Restore failed, retrying: ${f.error}`, "error");
      return session;
    }
    if (session.extraSince) await this.closeExtra(session, Date.now());
    await this.ctx.storage.delete("session");
    await this.log(reason);
    return null;
  }

  async apply(fw, ops) {
    const failed = [];
    for (const { id, op } of ops) {
      try {
        await (op === "pause" ? fw.pause(id) : fw.resume(id));
      } catch (e) {
        failed.push({ id, op, error: `${op} ${id}: ${e.message}` });
      }
    }
    return failed;
  }

  // Creates allow rules for Tidal, scoped like an existing rule (Beck's devices):
  // one paused set the app switches on (Homework mode, Unblock music) and one set
  // scheduled every night for bedtime.
  createMusicRules(templateRuleId) {
    return this.exclusive(async () => {
      const session = await this.session();
      if (session) throw new Error("Go back to normal before changing settings");
      const fw = this.fw();
      const template = (await fw.listRules()).find((r) => r.id === templateRuleId);
      if (!template) throw new Error("Template rule not found");
      if (!template.scope) throw new Error("Template rule has no scope; it would affect every device");
      const base = {
        action: "allow",
        direction: "bidirection",
        ...(template.gid ? { gid: template.gid } : {}),
        scope: template.scope,
      };
      const created = [];
      const bedtime = [];
      for (const domain of MUSIC_DOMAINS) {
        const rule = await fw.createRule({ ...base, target: { type: "domain", value: domain }, notes: `Beck Control allow: Tidal (${domain})` });
        if (!rule?.id) throw new Error(`Firewalla did not return an id for ${domain}`);
        await fw.pause(rule.id);
        created.push(rule.id);
        const night = await fw.createRule({
          ...base,
          target: { type: "domain", value: domain },
          schedule: BEDTIME_MUSIC_SCHEDULE,
          notes: `Beck Control allow at bedtime: Tidal (${domain})`,
        });
        if (night?.id) bedtime.push(night.id);
      }
      const config = await this.config();
      const next = validateConfig({ ...config, musicRuleIds: [...config.musicRuleIds, ...created] });
      await this.ctx.storage.put("config", next);
      await this.log(`Created Tidal rules · ${created.length} music, ${bedtime.length} bedtime`);
      return { created, bedtime, config: next };
    });
  }

  // An always-on allow rule for this site, scoped like an existing rule (Beck's devices).
  // Without it, bedtime and a used-up daily limit would block his page too.
  allowBeckPage(templateRuleId, host) {
    return this.exclusive(async () => {
      const fw = this.fw();
      const rules = await fw.listRules();
      const template = rules.find((r) => r.id === templateRuleId);
      if (!template) throw new Error("Template rule not found");
      if (!template.scope) throw new Error("Template rule has no scope; it would affect every device");
      const same = (r) => r.action === "allow" && r.target?.value === host && r.scope?.value === template.scope.value;
      const existing = rules.find(same);
      if (existing) {
        if (existing.status === "paused") await fw.resume(existing.id);
        return { created: false };
      }
      await fw.createRule({
        action: "allow",
        direction: "bidirection",
        ...(template.gid ? { gid: template.gid } : {}),
        scope: template.scope,
        target: { type: "domain", value: host },
        notes: "Beck Control allow: Beck's page",
      });
      await this.log("Created a rule that keeps Beck's page reachable");
      return { created: true };
    });
  }

  // Creates block rules for the chosen targets, scoped like an existing rule (e.g. the
  // bedtime rule, which already targets Beck's devices), then pauses them so they only
  // switch on during homework or block-fun sessions.
  createHomeworkRules(templateRuleId, targetValues) {
    return this.exclusive(async () => {
      const session = await this.session();
      if (session) throw new Error("Go back to normal before changing settings");
      const fw = this.fw();
      const rules = await fw.listRules();
      const template = rules.find((r) => r.id === templateRuleId);
      if (!template) throw new Error("Template rule not found");
      if (!template.scope) throw new Error("Template rule has no scope; it would block every device");
      const wanted = HOMEWORK_TARGETS.filter((t) => targetValues.includes(`${t.type}:${t.value}`));
      if (!wanted.length) throw new Error("Pick at least one thing to block");

      const config = await this.config();
      const created = [];
      for (const t of wanted) {
        const rule = await fw.createRule({
          action: "block",
          direction: "bidirection",
          ...(template.gid ? { gid: template.gid } : {}),
          scope: template.scope,
          target: { type: t.type, value: t.value },
          notes: `Beck Control block: ${t.label}`,
        });
        if (!rule?.id) throw new Error(`Firewalla did not return an id for ${t.label}`);
        await fw.pause(rule.id);
        created.push(rule.id);
      }
      const next = validateConfig({
        limitRuleIds: config.limitRuleIds,
        homeworkRuleIds: [...config.homeworkRuleIds, ...created],
        musicRuleIds: config.musicRuleIds,
      });
      await this.ctx.storage.put("config", next);
      await this.log(`Created ${created.length} block rules`);
      return { created, config: next };
    });
  }

  // --- Beck's page: weekly budget and requests -------------------------------

  async budget() {
    return { ...BUDGET_DEFAULTS, ...((await this.ctx.storage.get("budget")) ?? {}) };
  }

  async ledger() {
    return (await this.ctx.storage.get("ledger")) ?? [];
  }

  async trimBudget(now) {
    await this.ctx.storage.put("ledger", trimLedger(await this.ledger(), now));
  }

  async request() {
    return currentRequest(await this.ctx.storage.get("request"), Date.now());
  }

  async budgetNow(session) {
    const [budget, ledger, lockedUntil] = await Promise.all([
      this.budget(),
      this.ledger(),
      this.ctx.storage.get("budgetLockedUntil"),
    ]);
    return budgetState({
      budget,
      ledger,
      now: Date.now(),
      timeZone: this.tz(),
      endsAt: session?.by === "beck" ? session.endsAt : null,
      lockedUntil: lockedUntil ?? 0,
    });
  }

  // The parents' view: settings, where the budget stands, any request.
  async parentBudget() {
    const [settings, state, request, pass] = await Promise.all([
      this.budget(),
      this.session().then((s) => this.budgetNow(s)),
      this.request(),
      this.beckPass(),
    ]);
    return {
      budget: { settings, state, passcodeSet: !!pass },
      request: request?.status === "pending" ? request : null,
    };
  }

  // Keyed hash of Beck's passcode (made by the Worker), or null if his page isn't set up.
  async beckPass() {
    return (await this.ctx.storage.get("beckPass")) ?? null;
  }

  saveBudget(input, passHash) {
    return this.exclusive(async () => {
      const budget = validateBudget(input);
      if (budget.enabled && !passHash && !(await this.beckPass())) throw new Error("Choose a passcode for Beck first");
      await this.ctx.storage.put("budget", budget);
      if (passHash) await this.ctx.storage.put("beckPass", passHash);
      await this.ctx.storage.delete("budgetLockedUntil");
      await this.log(budget.enabled
        ? `Beck's budget: ${formatMinutes(budget.weekly)} a week, ${formatMinutes(budget.nightly)} a night`
        : "Beck's budget is off");
      return this.parentBudget();
    });
  }

  async cachedRules() {
    if (!this.rulesCache || Date.now() - this.rulesCache.ts > RULES_CACHE_MS) {
      this.rulesCache = { ts: Date.now(), rules: await this.fw().listRules() };
    }
    return this.rulesCache.rules;
  }

  // Only what Beck needs: no rule ids, settings or log.
  async beckStatus() {
    const [config, session, request] = await Promise.all([this.config(), this.session(), this.request()]);
    const now = Date.now();
    let internet = null;
    let bedtime = null;
    try {
      const limits = (await this.cachedRules()).filter((r) => config.limitRuleIds.includes(r.id));
      const quota = limits.find((r) => r.timeUsage?.quota);
      if (quota) internet = { used: quota.timeUsage.used ?? 0, quota: quota.timeUsage.quota };
      const beds = limits.map((r) => r.timeUsage ? null : bedtimeInfo(r.schedule, now, this.tz())).filter(Boolean);
      const bed = beds.find((b) => b.active) ?? beds.find((b) => b.tonight) ?? null;
      if (bed) bedtime = { start: bed.start, end: bed.end, active: bed.active };
    } catch {
      // His page still works without usage numbers.
    }
    return {
      now,
      session: session && { kind: session.kind, endsAt: session.endsAt, mine: session.by === "beck", reverting: !!session.reverting },
      internet,
      bedtime,
      budget: await this.budgetNow(session),
      request: request && { kind: request.kind, minutes: request.minutes, status: request.status, ts: request.ts, answeredAt: request.answeredAt ?? null },
    };
  }

  // Beck spends his own budget. Starts his time, or adds to it if it's already running.
  useBudget(minutes) {
    return this.exclusive(async () => {
      const mins = validateMinutes(minutes);
      const session = await this.session();
      if (session && session.by !== "beck") {
        throw new Error(session.kind === "block" ? "Fun is blocked right now. You can ask instead." : "Your limits are already off");
      }
      if (session?.reverting) throw new Error("Try again in a few minutes");
      const state = await this.budgetNow(session);
      if (mins > state.available) {
        throw new Error(state.available ? `You can use up to ${formatMinutes(state.available)} right now` : "No budget time available right now");
      }
      const now = Date.now();
      const from = session ? Math.max(session.endsAt, now) : now;
      const ledger = (await this.ledger()).filter((x) => x.to > now - HISTORY_KEEP_MS);
      await this.ctx.storage.put("ledger", [...ledger, { from, to: from + mins * 60_000 }]);
      try {
        if (session) {
          await this.addNow(mins, "beck");
        } else {
          const started = await this.startNow("extend", mins, "beck");
          if (started.errors.length) throw new Error("Firewalla didn't respond. No time was used; try again.");
        }
      } catch (e) {
        // Nothing (or only part) was switched: put it back and don't charge him.
        await this.ctx.storage.put("ledger", ledger);
        if (!session) await this.revert("Beck's time didn't start");
        await this.armAlarm();
        throw e;
      }
      return this.beckStatus();
    });
  }

  // Beck stops his own time early; the unused minutes go back into the budget.
  async stopBudget() {
    const session = await this.session();
    if (session?.by !== "beck") throw new Error("You don't have any time running");
    await this.end("beck");
    return this.beckStatus();
  }

  ask(input) {
    return this.exclusive(async () => {
      const wanted = validateRequest(input);
      const last = await this.request();
      const now = Date.now();
      if (last?.status === "pending") throw new Error("You've already asked. Wait for an answer.");
      if (last?.status === "denied" && now - last.answeredAt < ASK_AGAIN_MS) {
        throw new Error("The answer was no. You can ask again in a few minutes.");
      }
      await this.saveRequest({ ...wanted, id: crypto.randomUUID(), ts: now, status: "pending" });
      await this.log(`Beck asked for ${formatMinutes(wanted.minutes)}${wanted.kind === "homework" ? " of homework time" : ""}: ${wanted.reason}`);
      this.ctx.waitUntil(this.notifyParents({
        title: "Beck is asking for more time",
        body: `${wanted.minutes} min${wanted.kind === "homework" ? " of homework time" : ""}: ${wanted.reason}`,
        tag: "beck-request",
      }));
      return this.beckStatus();
    });
  }

  // The current request, plus a short record of it for the history (without the reason).
  async saveRequest(request) {
    await this.ctx.storage.put("request", request);
    const asks = ((await this.ctx.storage.get("asks")) ?? []).filter((a) => a.id !== request.id && a.ts > Date.now() - HISTORY_KEEP_MS);
    const { id, ts, kind, minutes, status } = request;
    await this.ctx.storage.put("asks", [...asks, { id, ts, kind, minutes, status }]);
  }

  // The id makes sure the answer goes to the request the parent was looking at.
  answer(id, approve, minutes, by = "web") {
    return this.exclusive(async () => {
      const request = await this.request();
      if (request?.id !== id || request.status !== "pending") throw new Error("That request was already answered or has expired");
      if (approve) {
        const mins = validateMinutes(minutes ?? request.minutes);
        const session = await this.session();
        // Same mode already running: add to it rather than restart (and maybe shorten) it.
        if (session?.kind === request.kind && !session.reverting) await this.addNow(mins, by);
        else await this.startNow(request.kind, mins, by);
        request.minutes = mins;
      }
      await this.saveRequest({ ...request, status: approve ? "approved" : "denied", answeredAt: Date.now() });
      await this.log(approve ? "Beck's request approved" : "Beck's request declined");
      return { ok: true };
    });
  }

  // --- Notifications to the parents' phones ----------------------------------

  async vapid() {
    let keys = await this.ctx.storage.get("vapid");
    if (!keys) {
      keys = await createVapidKeys();
      await this.ctx.storage.put("vapid", keys);
    }
    return keys;
  }

  pushKey() {
    return this.exclusive(async () => ({ publicKey: (await this.vapid()).publicKey }));
  }

  subscribe(endpoint) {
    return this.exclusive(async () => {
      if (!validEndpoint(endpoint)) throw new Error("This browser's notification service isn't supported");
      const subs = ((await this.ctx.storage.get("subs")) ?? []).filter((x) => x !== endpoint);
      await this.ctx.storage.put("subs", [endpoint, ...subs].slice(0, MAX_SUBSCRIPTIONS));
      return { ok: true };
    });
  }

  // What the last notification was about; the phone's service worker reads it when woken.
  async notice() {
    return (await this.ctx.storage.get("notice")) ?? null;
  }

  async notifyParents(notice) {
    await this.ctx.storage.put("notice", notice);
    const subs = (await this.ctx.storage.get("subs")) ?? [];
    if (!subs.length) return;
    const keys = await this.vapid();
    const gone = [];
    let failed = 0;
    await Promise.all(subs.map(async (endpoint) => {
      try {
        const status = await sendPush(endpoint, keys, this.env.PUSH_CONTACT || "https://becklande.com");
        if (status === 404 || status === 410) gone.push(endpoint);
        else if (status >= 300) failed += 1;
      } catch {
        failed += 1;
      }
    }));
    await this.exclusive(async () => {
      if (gone.length) {
        const now = (await this.ctx.storage.get("subs")) ?? [];
        await this.ctx.storage.put("subs", now.filter((x) => !gone.includes(x)));
      }
      if (failed) await this.log(`${failed} phone notification${failed > 1 ? "s" : ""} didn't go through`, "warn");
    });
  }

  // Login throttling. Returns ms until unlocked, or 0. Beck's page has its own
  // counter ("beckLogin"), so his wrong guesses there can't lock the parents out.
  async loginLockedFor(key = "login") {
    const s = (await this.ctx.storage.get(key)) ?? { failures: 0, lockedUntil: 0 };
    return Math.max(0, s.lockedUntil - Date.now());
  }

  async recordLogin(ok, key = "login") {
    if (ok) {
      await this.ctx.storage.put(key, { failures: 0, lockedUntil: 0 });
      return;
    }
    const s = (await this.ctx.storage.get(key)) ?? { failures: 0, lockedUntil: 0 };
    s.failures += 1;
    if (s.failures >= LOGIN_MAX_FAILURES) {
      s.failures = 0;
      s.lockedUntil = Date.now() + LOGIN_LOCK_MS;
      await this.log(`Too many wrong passcodes${key === "login" ? "" : " on Beck's page"}; login locked for 15 minutes`, "warn");
    }
    await this.ctx.storage.put(key, s);
  }
}

// Activity-log suffix: calls from iPhone Shortcuts and Beck's own budget are called out.
function via(by) {
  return { shortcut: " (Shortcut)", beck: " (Beck's budget)" }[by] ?? "";
}
