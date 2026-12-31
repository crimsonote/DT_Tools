// 作用：事件日志、每 AI 账本、阶段状态机、队伍私有面板与每 AI 独立世界视图；不访问模组或游戏。
// 世界模型与状态（ai-player）
// 事件日志（按 seq 去重/续传/过期清理）、每 AI 账本、阶段状态机、队伍私有面板（TeamBoard）
// 与 WorldStore（每 AI 独立视图，只暴露其合法可见信息；每局重置）。

import { parseStatePayload, parseEventsPayload, normalizePhase, stableStringify, sanitizePublicText } from './protocol.js';

function clone(v) {
  if (v == null) return v;
  try {
    if (typeof structuredClone === 'function') return structuredClone(v);
  } catch { /* 退化为 JSON 复制 */ }
  try { return JSON.parse(JSON.stringify(v)); } catch { return v; }
}

// ---- 可见性 ----

/**
 * 事件是否对某个 AI 可见：
 * - scope 'team' 或带 team 字段：仅同队可见；
 * - scope 'self' / private：仅事件归属的 AI 可见；
 * - 其它（公开）：来自别人条目（带 aiId 且不是自己）的事件默认私有，不公开。
 */
export function eventVisibleTo(event, viewer = {}) {
  if (!event) return false;
  const { aiId = null, team = null } = viewer;
  const scope = event.scope ?? 'public';
  const evAi = event.aiId ?? null;
  if (scope === 'self' || event.private === true) return evAi == null || evAi === aiId;
  if (scope === 'team' || event.team != null) {
    if (event.team != null) return team != null && String(event.team) === String(team);
    return evAi == null || evAi === aiId;
  }
  if (evAi != null && evAi !== aiId) return false;
  return true;
}

/** 可见性工具：public / team / self 三种范围。 */
export class Visibility {
  static eventVisibleTo(event, viewer) {
    return eventVisibleTo(event, viewer);
  }

  static filterEvents(events, viewer) {
    return (Array.isArray(events) ? events : []).filter((e) => eventVisibleTo(e, viewer));
  }

  /** 通用条目过滤：entry 带 {scope, aiId|owner, team}。 */
  static filterEntries(entries, { aiId = null, team = null } = {}) {
    return (Array.isArray(entries) ? entries : []).filter((e) => {
      if (!e) return false;
      const scope = e.scope ?? e.visibility ?? 'public';
      if (scope === 'self') return (e.aiId ?? e.owner ?? null) == null || (e.aiId ?? e.owner) === aiId;
      if (scope === 'team') return team != null && (e.team == null ? true : String(e.team) === String(team));
      return true;
    });
  }

  static sanitizePublicText(text, secrets = []) {
    return sanitizePublicText(text, secrets);
  }
}

// ---- 事件日志 ----

/**
 * 事件日志：按 seq 去重（无 seq 用内容指纹），保留 lastSeq 用于断线续传，
 * 按接收时间做 TTL 清理，并按可见性过滤。
 */
export class EventLog {
  constructor({ maxEvents = 2000, ttlMs = 180000, dedupeWindow = 4096, now = () => Date.now() } = {}) {
    this.maxEvents = Math.max(16, maxEvents);
    this.ttlMs = Math.max(1000, ttlMs);
    this.dedupeWindow = Math.max(64, dedupeWindow);
    this.now = now;
    this.events = [];
    this.seen = new Set();
    this._seenOrder = [];
    this.lastSeq = 0;
    this.stats = { received: 0, added: 0, duplicates: 0, ignored: 0, pruned: 0 };
  }

  get size() {
    return this.events.length;
  }

  static fingerprint(e) {
    return `f:${e.aiId ?? ''}:${e.t ?? 0}:${e.type ?? ''}:${stableStringify(e.data ?? {})}`;
  }

  static keyOf(e) {
    return e.seq != null ? `s:${e.seq}` : EventLog.fingerprint(e);
  }

  _remember(key) {
    this.seen.add(key);
    this._seenOrder.push(key);
    while (this._seenOrder.length > this.dedupeWindow) {
      const old = this._seenOrder.shift();
      this.seen.delete(old);
    }
  }

  /**
   * 合并一批事件。重复（同 seq 或同指纹）只计一次；带 seq 且早于 lastSeq 的旧事件视为重放，直接忽略。
   * 返回 {added:[新事件], duplicates, ignored}。
   */
  ingest(list, now = this.now()) {
    const added = [];
    let duplicates = 0;
    let ignored = 0;
    for (const raw of Array.isArray(list) ? list : []) {
      if (!raw || typeof raw !== 'object') { ignored++; continue; }
      this.stats.received++;
      const e = { ...raw };
      if (e.seq === undefined) e.seq = null;
      if (e.scope === undefined) e.scope = e.team != null ? 'team' : 'public';
      const key = EventLog.keyOf(e);
      if (this.seen.has(key)) { duplicates++; continue; }
      if (typeof e.seq === 'number' && e.seq <= this.lastSeq) { duplicates++; continue; }
      this._remember(key);
      e.receivedAt = now;
      this.events.push(e);
      added.push(e);
      if (typeof e.seq === 'number' && e.seq > this.lastSeq) this.lastSeq = e.seq;
    }
    this.prune(now);
    this.stats.added += added.length;
    this.stats.duplicates += duplicates;
    this.stats.ignored += ignored;
    return { added, duplicates, ignored };
  }

  /** 返回 seq > since 且对 viewer 可见的事件（不修改内部状态）。 */
  since(seq = 0, aiId = null, { team = null } = {}) {
    const viewer = { aiId, team };
    return this.events
      .filter((e) => e.seq == null || e.seq > seq)
      .filter((e) => eventVisibleTo(e, viewer))
      .map((e) => ({ ...e }));
  }

  all() {
    return this.events.map((e) => ({ ...e }));
  }

  recentTypes(limit = 30, viewer = null) {
    const list = viewer ? this.since(0, viewer.aiId, { team: viewer.team }) : this.events;
    return list.slice(-limit).map((e) => e.type ?? e.data?.type ?? e.data?.kind ?? null).filter(Boolean);
  }

  /** 按接收时间清理过期事件，并限制总数。 */
  prune(now = this.now()) {
    const cutoff = now - this.ttlMs;
    const before = this.events.length;
    this.events = this.events.filter((e) => (e.receivedAt ?? now) >= cutoff);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    const removed = before - this.events.length;
    this.stats.pruned += removed;
    return removed;
  }

  /** 每局重置：清空事件与去重窗口；keepSeq 保留 lastSeq 避免重放旧序号。 */
  reset({ keepSeq = true } = {}) {
    this.events = [];
    this.seen.clear();
    this._seenOrder = [];
    if (!keepSeq) this.lastSeq = 0;
  }
}

// ---- 账本 ----

/** 每个 AI 自己的账本：记录自己发过的意图、回执与目标状态。 */
export class Ledger {
  constructor({ maxEntries = 500, ttlMs = 300000, now = () => Date.now() } = {}) {
    this.maxEntries = Math.max(16, maxEntries);
    this.ttlMs = Math.max(1000, ttlMs);
    this.now = now;
    this.entries = [];
    this.byKey = new Map();
    this.byId = new Map();
    this.targets = new Map();
  }

  _keyOf(entry) {
    return entry.key ?? entry.intentId ?? null;
  }

  _trim() {
    while (this.entries.length > this.maxEntries) {
      const old = this.entries.shift();
      const key = this._keyOf(old);
      if (key != null && this.byKey.get(key) === old) this.byKey.delete(key);
      if (old.intentId != null && this.byId.get(old.intentId) === old) this.byId.delete(old.intentId);
    }
  }

  record(entry) {
    const e = { ...entry, key: this._keyOf(entry), at: entry.at ?? this.now() };
    if (e.key != null) this.byKey.set(e.key, e);
    if (e.intentId != null) this.byId.set(e.intentId, e);
    this.entries.push(e);
    this._trim();
    return e;
  }

  get(key) {
    return this.byKey.get(key) ?? this.byId.get(key) ?? null;
  }

  getByKey(key) {
    return this.get(key);
  }

  hasKey(key) {
    return this.get(key) != null;
  }

  /** 按 key 或 intentId 更新账本条目。 */
  update(key, patch) {
    const e = this.get(key);
    if (!e) return null;
    Object.assign(e, patch);
    return e;
  }

  recent(limit = 50) {
    return this.entries.slice(-Math.max(0, limit)).map((e) => clone(e));
  }

  /** 记录目标状态（例如“去修电箱 A”“投票给 p3”）。 */
  markTarget(key, { status = 'active', value = null, at = this.now(), ttlMs = null, phase = null } = {}) {
    const e = { key, status, value, at, expiresAt: ttlMs && ttlMs > 0 ? at + ttlMs : null, phase };
    this.targets.set(key, e);
    return e;
  }

  getTarget(key, now = this.now()) {
    const e = this.targets.get(key);
    if (!e) return null;
    if (e.expiresAt != null && e.expiresAt <= now) {
      this.targets.delete(key);
      return null;
    }
    return clone(e);
  }

  listTargets(now = this.now()) {
    const out = [];
    for (const [key, e] of this.targets) {
      if (e.expiresAt != null && e.expiresAt <= now) { this.targets.delete(key); continue; }
      out.push(clone(e));
    }
    return out;
  }

  reset() {
    this.entries = [];
    this.byKey.clear();
    this.byId.clear();
    this.targets.clear();
  }

  toJSON(now = this.now()) {
    return {
      count: this.entries.length,
      entries: this.recent(100),
      targets: this.listTargets(now),
    };
  }
}

// ---- 阶段状态机 ----

export const PHASE_TRANSITIONS = Object.freeze({
  lobby: ['lobby', 'survive', 'ended'],
  survive: ['survive', 'detective', 'trial', 'ended', 'lobby'],
  detective: ['detective', 'trial', 'survive', 'ended', 'lobby'],
  trial: ['trial', 'detective', 'survive', 'lobby', 'ended'],
  ended: ['ended', 'lobby', 'survive'],
});

/** AI 的阶段状态机：lobby / survive / detective / trial / ended。 */
export class AiStateMachine {
  constructor({ phase = 'lobby', now = 0, onChange = null } = {}) {
    this.phase = normalizePhase(phase, 'lobby');
    this.enteredAt = now;
    this.onChange = typeof onChange === 'function' ? onChange : null;
    this.history = [{ from: null, to: this.phase, at: now, ok: true }];
  }

  transition(next, { now = 0, force = false } = {}) {
    const to = normalizePhase(next, null);
    if (!to) return { ok: false, changed: false, from: this.phase, to: next, reason: 'unknown_phase' };
    const from = this.phase;
    if (to === from) return { ok: true, changed: false, from, to, enteredAt: this.enteredAt };
    const allowed = (PHASE_TRANSITIONS[from] || []).includes(to);
    if (!allowed && !force) {
      this.history.push({ from, to, at: now, ok: false, reason: 'illegal_transition' });
      if (this.history.length > 64) this.history.shift();
      return { ok: false, changed: false, from, to, reason: 'illegal_transition' };
    }
    this.phase = to;
    this.enteredAt = now;
    this.history.push({ from, to, at: now, ok: true, ...(allowed ? {} : { forced: true }) });
    if (this.history.length > 64) this.history.shift();
    if (this.onChange) {
      try { this.onChange({ from, to, at: now }); } catch { /* 回调异常不影响状态机 */ }
    }
    return { ok: true, changed: true, from, to, enteredAt: now, forced: !allowed };
  }

  elapsed(now = 0) {
    return Math.max(0, now - this.enteredAt);
  }

  reset(phase = 'lobby', now = 0) {
    const from = this.phase;
    this.phase = normalizePhase(phase, 'lobby');
    this.enteredAt = now;
    this.history = [{ from, to: this.phase, at: now, ok: true, reset: true }];
    return { from, to: this.phase };
  }
}

// ---- 队伍私有面板 ----

/**
 * 黑方/黑幕共享的队伍面板。条目带 scope：
 * - team（默认）：仅队伍可见，publicView 永远不会返回；
 * - public：允许公开的共识（如统一口径），可出现在 publicView；
 * - self：仅作者可见。
 * secrets() 汇总队伍私有事实中的敏感文本，供公开聊天脱敏。
 */
export class TeamBoard {
  constructor({ teamId = 'black', now = () => Date.now(), maxEntries = 200 } = {}) {
    this.teamId = teamId;
    this.now = now;
    this.maxEntries = Math.max(16, maxEntries);
    this.entries = new Map();
    this.seq = 0;
    this._dangerSeq = 0;
  }

  post({ key, kind = 'fact', value, scope = 'team', author = null, ttlMs = 60000, now = this.now(), secret = false } = {}) {
    if (typeof key !== 'string' || !key.length) throw new Error('TeamBoard.post 需要 key');
    if (!['team', 'public', 'self'].includes(scope)) throw new Error('scope 只能是 team/public/self');
    const k = key.slice(0, 80);
    const e = {
      key: k,
      kind,
      value: value === undefined ? null : value,
      scope,
      author,
      team: this.teamId,
      at: now,
      expiresAt: Number.isFinite(ttlMs) && ttlMs > 0 ? now + ttlMs : null,
      secret: secret === true,
    };
    this.entries.delete(k);
    this.entries.set(k, e);
    this.seq++;
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
    return clone(e);
  }

  _alive(e, now) {
    return !!e && (e.expiresAt == null || e.expiresAt > now);
  }

  get(key, now = this.now()) {
    const e = this.entries.get(key);
    if (!e) return null;
    if (!this._alive(e, now)) { this.entries.delete(key); return null; }
    return clone(e);
  }

  list({ kind = null, scope = null, now = this.now() } = {}) {
    const out = [];
    for (const [key, e] of [...this.entries]) {
      if (!this._alive(e, now)) { this.entries.delete(key); continue; }
      if (kind != null && e.kind !== kind) continue;
      if (scope != null && e.scope !== scope) continue;
      out.push(clone(e));
    }
    return out;
  }

  remove(key) {
    return this.entries.delete(key);
  }

  markDanger({ id = null, pos = null, reason = 'danger', author = null, ttlMs = 15000, now = this.now() } = {}) {
    const key = `danger:${id ?? ++this._dangerSeq}`;
    this.post({
      key,
      kind: 'danger',
      value: { pos: pos ? { x: Number(pos.x) || 0, y: Number(pos.y) || 0 } : null, reason },
      author,
      ttlMs,
      now,
    });
    return key;
  }

  dangers(now = this.now()) {
    return this.list({ kind: 'danger', now }).map((e) => ({ ...(e.value || {}), key: e.key, at: e.at, author: e.author }));
  }

  assign({ task, aiId, author = null, now = this.now(), ttlMs = 120000 } = {}) {
    if (typeof task !== 'string' || !task) throw new Error('TeamBoard.assign 需要 task');
    this.post({
      key: `assign:${task}`,
      kind: 'assignment',
      value: { task, aiId },
      author,
      ttlMs,
      now,
    });
    return { task, aiId };
  }

  assignments(now = this.now()) {
    const out = {};
    for (const e of this.list({ kind: 'assignment', now })) {
      if (e.value && e.value.task != null) out[e.value.task] = e.value.aiId;
    }
    return out;
  }

  /** 公开视图：只含显式标记为 public 的条目；队伍私有条目永不出现。 */
  publicView(now = this.now()) {
    return this.list({ scope: 'public', now });
  }

  /** 收集队伍私有事实里的敏感文本（用于公开聊天脱敏）。 */
  secrets(now = this.now()) {
    const out = [];
    for (const e of this.list({ now })) {
      if (e.scope === 'public') continue;
      const v = e.value;
      if (typeof v === 'string') {
        if (v.trim().length >= 2) out.push(v.trim());
        continue;
      }
      if (v && typeof v === 'object') {
        for (const field of ['secret', 'text', 'claim', 'statement', 'targetName', 'name', 'targetId', 'victimName', 'clueId']) {
          const val = v[field];
          if (typeof val === 'string' && val.trim().length >= 2) out.push(val.trim());
        }
      }
    }
    return [...new Set(out)];
  }

  reset() {
    this.entries.clear();
    this.seq = 0;
    this._dangerSeq = 0;
  }

  toJSON(now = this.now()) {
    return { teamId: this.teamId, seq: this.seq, entries: this.list({ now }) };
  }
}

// ---- 世界模型 ----

const PASSTHROUGH_FIELDS = [
  'objectives', 'devices', 'corpses', 'trial', 'vote', 'statements', 'photos', 'propositions',
  'public', 'voteRecords', 'map', 'transmitter', 'role', 'tasks', 'suspects', 'chat', 'round',
];

/**
 * 世界模型：持有最新快照（按 AI 分开存），提供每个 AI 的独立视图；
 * 事件合并进 EventLog；检测新局（roundId 变化或 ended→lobby）并重置。
 */
export class WorldStore {
  constructor({ now = () => Date.now(), eventLog = null, aiTtlMs = 30000, maxClues = 300, maxAis = 64 } = {}) {
    this.now = now;
    this.eventLog = eventLog || new EventLog({ now });
    this.aiTtlMs = aiTtlMs;
    this.maxClues = maxClues;
    this.maxAis = maxAis;
    this.version = 0;
    this.seq = 0;
    this.lastSeq = 0;
    this.phase = 'lobby';
    this.phaseTime = 0;
    this.roundId = null;
    this.updatedAt = 0;
    this.ais = new Map();
    this.rounds = 0;
    this.lastResetAt = null;
  }

  ingestState(payload, now = this.now()) {
    const st = parseStatePayload(payload);
    if (st.error) {
      return { ok: false, error: st.error, state: st, reset: false, events: { added: [], duplicates: 0, ignored: 0 } };
    }
    let reset = false;
    if (st.roundId != null && this.roundId != null && String(st.roundId) !== String(this.roundId)) reset = true;
    if (this.phase === 'ended' && st.phase === 'lobby') reset = true;
    if (reset) {
      // 若新局 seq 重新从小数开始计数，则连游标一起重置，否则保留游标防重放。
      const seqRestarted = st.seq > 0 && st.seq < this.lastSeq;
      this.resetRound({ keepSeq: !seqRestarted, at: now });
    }
    this.version = st.version;
    this.phase = st.phase;
    this.phaseTime = st.phaseTime;
    if (st.roundId != null) this.roundId = st.roundId;
    this.seq = Math.max(this.seq, st.seq);
    this.lastSeq = Math.max(this.lastSeq, st.seq);
    this.updatedAt = now;
    for (const entry of st.ais) {
      this.ais.set(entry.aiId, { entry, updatedAt: now });
      if (this.ais.size > this.maxAis) {
        let oldestKey = null;
        let oldestAt = Infinity;
        for (const [k, v] of this.ais) {
          if (v.updatedAt < oldestAt) { oldestAt = v.updatedAt; oldestKey = k; }
        }
        if (oldestKey != null) this.ais.delete(oldestKey);
      }
    }
    const perAiEvents = st.ais.flatMap((a) => a.events || []);
    const ev = this.eventLog.ingest([...st.events, ...perAiEvents], now);
    this.lastSeq = Math.max(this.lastSeq, this.eventLog.lastSeq);
    this.seq = Math.max(this.seq, this.lastSeq);
    return { ok: true, state: st, reset, events: ev };
  }

  ingestEvents(payload, now = this.now()) {
    const p = parseEventsPayload(payload);
    const res = this.eventLog.ingest(p.events, now);
    if (p.seq > 0) {
      this.lastSeq = Math.max(this.lastSeq, p.seq);
      this.seq = Math.max(this.seq, p.seq);
    }
    this.lastSeq = Math.max(this.lastSeq, this.eventLog.lastSeq);
    return { ...res, ok: p.ok, seq: p.seq };
  }

  hasAi(aiId) {
    return this.ais.has(aiId);
  }

  listAiIds() {
    return [...this.ais.keys()];
  }

  /**
   * 生成某个 AI 的合法视图：
   * - self/players/clues 只取该 AI 自己条目里的内容；
   * - team 仅当队伍匹配且该 AI 不是白方时才返回；
   * - events 经 Visibility 过滤（队伍事件只给同队，别人条目的事件默认私有）。
   */
  getView(aiId, now = this.now(), { team = null, role = null } = {}) {
    const rec = this.ais.get(aiId);
    if (!rec) return null;
    const entry = rec.entry;
    const allowedTeam = role === 'white' ? null : (team ?? null);
    let teamView = null;
    if (entry.team && typeof entry.team === 'object') {
      if (entry.team.id == null) teamView = clone(entry.team);
      else if (allowedTeam != null && String(entry.team.id) === String(allowedTeam)) teamView = clone(entry.team);
    }
    const view = {
      aiId,
      name: entry.name,
      playerId: entry.playerId,
      phase: this.phase,
      phaseTime: this.phaseTime,
      seq: this.seq,
      roundId: this.roundId,
      self: clone(entry.self),
      players: clone(entry.players),
      clues: clone(entry.clues),
      team: teamView,
      events: this.eventLog.since(0, aiId, { team: allowedTeam }),
      updatedAt: rec.updatedAt,
      stale: now - rec.updatedAt > this.aiTtlMs,
    };
    for (const key of PASSTHROUGH_FIELDS) {
      if (entry[key] !== undefined) view[key] = clone(entry[key]);
    }
    for (const key of Object.keys(entry)) {
      if (key in view) continue;
      if (['events', 'self', 'players', 'clues', 'team', 'aiId', 'name', 'playerId'].includes(key)) continue;
      view[key] = clone(entry[key]);
    }
    return view;
  }

  prune(now = this.now()) {
    let removed = 0;
    const cutoff = now - this.aiTtlMs * 4;
    for (const [aiId, rec] of [...this.ais]) {
      if (rec.updatedAt < cutoff) { this.ais.delete(aiId); removed++; }
    }
    this.eventLog.prune(now);
    return removed;
  }

  /** 每局重置：清空 AI 快照与事件缓冲，保留 seq 游标防止重放。 */
  resetRound({ keepSeq = true, at = this.now() } = {}) {
    this.ais.clear();
    this.eventLog.reset({ keepSeq });
    if (!keepSeq) { this.lastSeq = 0; this.seq = 0; }
    this.version = 0;
    this.phase = 'lobby';
    this.phaseTime = 0;
    this.roundId = null;
    this.updatedAt = at;
    this.rounds++;
    this.lastResetAt = at;
    return this;
  }

  snapshot(now = this.now()) {
    return {
      version: this.version,
      seq: this.seq,
      lastSeq: this.lastSeq,
      phase: this.phase,
      phaseTime: this.phaseTime,
      roundId: this.roundId,
      updatedAt: this.updatedAt,
      rounds: this.rounds,
      ais: [...this.ais.keys()],
      events: this.eventLog.size,
      stale: this.updatedAt === 0 || now - this.updatedAt > this.aiTtlMs,
    };
  }
}

export default { WorldStore, EventLog, Ledger, AiStateMachine, TeamBoard, Visibility, eventVisibleTo, PHASE_TRANSITIONS };
