import { DurableObject } from "cloudflare:workers";
import { Firewalla } from "./firewalla.js";
import {
  bedtimeInfo,
  musicWanted,
  planMusic,
  extraMinutesToday,
  formatMinutes,
  nextExtraSince,
  planRevert,
  planStart,
  ruleLabel,
  validateConfig,
  validateMinutes,
} from "./logic.js";

const RETRY_MS = 2 * 60 * 1000;
const LOG_LIMIT = 100;
const EXTRA_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
// Tidal's domains (Firewalla domain rules also match subdomains).
export const MUSIC_DOMAINS = ["tidal.com", "tidalhifi.com", "wimpmusic.com"];
// Bedtime music window: every night 8:30pm-8am covers both bedtime schedules.
const BEDTIME_MUSIC_SCHEDULE = { cronTime: "30 20 * * *", duration: 11.5 * 60 * 60 };
const LOGIN_LOCK_MS = 15 * 60 * 1000;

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
  async closeExtra(from, to) {
    const extra = ((await this.ctx.storage.get("extra")) ?? []).filter((x) => x.to > to - EXTRA_KEEP_MS);
    extra.push({ from, to });
    await this.ctx.storage.put("extra", extra);
  }

  async status() {
    const [config, session, log, extra, music] = await Promise.all([
      this.config(),
      this.session(),
      this.ctx.storage.get("log"),
      this.ctx.storage.get("extra"),
      this.music(),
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
    return {
      now,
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
    return this.exclusive(async () => {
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
        startedAt: current?.startedAt ?? now,
        endsAt: now + mins * 60_000,
        extraSince: nextExtraSince(current, kind, now),
        changes: plan.changes,
        errors: [],
      };
      // Switching to Block fun turns the limits back on: the extra time stops here.
      if (current?.extraSince && !session.extraSince) await this.closeExtra(current.extraSince, now);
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
    });
  }

  addTime(minutes, by = "web") {
    return this.exclusive(async () => {
      const session = await this.session();
      if (!session) throw new Error("No active session");
      const mins = validateMinutes(minutes, session.kind);
      session.endsAt = Math.max(session.endsAt, Date.now()) + mins * 60_000;
      await this.ctx.storage.put("session", session);
      await this.armAlarm();
      await this.log(`Added ${formatMinutes(mins)}${via(by)}`);
      return session;
    });
  }

  end(by = "web") {
    return this.exclusive(async () => {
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

  // Safety net for the cron trigger: make sure an active session always has an alarm.
  async tick() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.armAlarm();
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
    if (session.extraSince) await this.closeExtra(session.extraSince, Date.now());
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

  // Login throttling. Returns ms until unlocked, or 0.
  async loginLockedFor() {
    const s = (await this.ctx.storage.get("login")) ?? { failures: 0, lockedUntil: 0 };
    return Math.max(0, s.lockedUntil - Date.now());
  }

  async recordLogin(ok) {
    if (ok) {
      await this.ctx.storage.put("login", { failures: 0, lockedUntil: 0 });
      return;
    }
    const s = (await this.ctx.storage.get("login")) ?? { failures: 0, lockedUntil: 0 };
    s.failures += 1;
    if (s.failures >= LOGIN_MAX_FAILURES) {
      s.failures = 0;
      s.lockedUntil = Date.now() + LOGIN_LOCK_MS;
      await this.log("Too many wrong passcodes; login locked for 15 minutes", "warn");
    }
    await this.ctx.storage.put("login", s);
  }
}

// Activity-log suffix: only calls from iPhone Shortcuts are called out.
function via(by) {
  return by === "shortcut" ? " (Shortcut)" : "";
}
