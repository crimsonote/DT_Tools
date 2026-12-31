// 作用：在测试局内监控公开任务状态与设备条件，仅无当前可执行的受支持任务时随机补发；不执行移动或完成动作。

import { Rng } from './human.js';
import { normalizePhase } from './protocol.js';
import { TaskPlanner, taskCoverage } from './tasks.js';

function missionTypesOf(mission) {
  if (!mission || typeof mission !== 'object') return null;
  const raw = mission.progressMissionTypes ?? mission.progressTypes ?? mission.ProgressMissionTypes;
  if (!Array.isArray(raw)) return null;
  const types = new Set();
  for (const value of raw) {
    const type = Number(value);
    if (Number.isFinite(type) && type > 0) types.add(Math.trunc(type));
  }
  return [...types].sort((a, b) => a - b);
}

/** 从 taskCoverage 的 auto 集合生成本局允许随机补发的任务清单。 */
export function supportedAutoMissionCatalog() {
  const coverage = taskCoverage();
  const names = new Map();
  const types = [];
  for (const item of Array.isArray(coverage.auto) ? coverage.auto : []) {
    const type = Number(item?.type);
    if (!Number.isFinite(type) || type <= 0) continue;
    const id = Math.trunc(type);
    types.push(id);
    names.set(id, String(item?.name ?? `任务 #${id}`));
  }
  const unique = [...new Set(types)].sort((a, b) => a - b);
  return { types: unique, names };
}

/** 解析 WebConsole `/api/run` 的外层信封与内层 CommandResult。 */
export function commandSucceeded(response) {
  if (!response || typeof response !== 'object') {
    return { ok: false, error: '命令响应为空', inner: null };
  }
  const inner = response.data && typeof response.data === 'object' && 'ok' in response.data
    ? response.data
    : response;
  const ok = response.ok !== false && inner?.ok !== false;
  const error = response.error ?? inner?.error ?? response.message ?? inner?.message ?? null;
  return {
    ok,
    error: ok ? null : String(error ?? 'unknown_error'),
    inner,
  };
}

/**
 * 自动补发受支持任务。
 * 只在 survive、存在公开任务面板且没有当前可执行的受支持任务时派发。
 */
export class AutoMissionDispatcher {
  constructor({
    runtime = null,
    enabled = true,
    supportedTypes = null,
    missionNames = null,
    rng = null,
    seed = null,
    logger = () => {},
    now = Date.now,
    intervalMs = 500,
    retryDelayMs = 3000,
    observeGraceMs = 5000,
    stallGraceMs = 5000,
    planner = null,
  } = {}) {
    this.runtime = runtime;
    this.enabled = enabled !== false;
    const catalog = supportedAutoMissionCatalog();
    const rawTypes = Array.isArray(supportedTypes) ? supportedTypes : catalog.types;
    const unique = [];
    const seen = new Set();
    for (const value of rawTypes) {
      const type = Number(value);
      if (!Number.isFinite(type) || type <= 0) continue;
      const id = Math.trunc(type);
      if (seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
    }
    this.supportedTypes = unique.sort((a, b) => a - b);
    this.missionNames = new Map(catalog.names);
    if (missionNames && typeof missionNames === 'object') {
      for (const [type, name] of Object.entries(missionNames)) {
        const id = Number(type);
        if (Number.isFinite(id)) this.missionNames.set(Math.trunc(id), String(name));
      }
    }
    const resolvedSeed = seed ?? `${Date.now()}:${process.pid}:${Math.random()}`;
    this.rng = rng && typeof rng.next === 'function' ? rng : new Rng(resolvedSeed);
    this.logger = typeof logger === 'function' ? logger : () => {};
    this.now = typeof now === 'function' ? now : Date.now;
    this.planner = planner || new TaskPlanner();
    this.intervalMs = Math.max(100, Number(intervalMs) || 500);
    this.retryDelayMs = Math.max(0, Number(retryDelayMs) || 3000);
    this.observeGraceMs = Math.max(0, Number(observeGraceMs) || 5000);
    this.stallGraceMs = Math.max(0, Number(stallGraceMs) || 5000);
    this._timer = null;
    this._busy = false;
    this._awaiting = null;
    this._stalledSince = null;
    this._lastUnavailableKey = null;
    this._lastType = null;
    this._nextEligibleAt = 0;
    this._roundKey = null;
    this._lastSupportedKey = null;
    this.stats = { ticks: 0, dispatched: 0, failed: 0, observed: 0, skipped: 0 };
  }

  _log(level, message) {
    try {
      this.logger(level, message);
    } catch {
      // 日志接收方异常不能阻断任务补发。
    }
  }

  _missionName(type) {
    return this.missionNames.get(Number(type)) ?? `任务 #${type}`;
  }

  _state() {
    let snapshot = {};
    try {
      snapshot = this.runtime?.getSnapshot?.() ?? {};
    } catch {
      snapshot = {};
    }
    const phase = normalizePhase(snapshot.phase ?? snapshot.world?.phase, 'lobby');
    const ais = Array.isArray(snapshot.ais) ? snapshot.ais : [];
    const active = new Set();
    let missionKnown = false;
    let view = null;
    for (const ai of ais) {
      const mission = ai?.view?.mission ?? ai?.mission ?? null;
      const types = missionTypesOf(mission);
      if (!types) continue;
      missionKnown = true;
      if (!view && ai?.view && typeof ai.view === 'object') view = ai.view;
      for (const type of types) active.add(type);
    }
    return {
      phase,
      roundId: snapshot.roundId ?? null,
      hasAi: ais.length > 0,
      missionKnown,
      view,
      active: [...active].sort((a, b) => a - b),
    };
  }

  _chooseType(pool = this.supportedTypes) {
    if (!pool.length) return null;
    let candidates = pool.filter((type) => type !== this._lastType);
    if (!candidates.length) candidates = pool.slice();
    const value = Number(this.rng.next());
    const unit = Number.isFinite(value) ? Math.max(0, Math.min(0.999999999, value)) : 0;
    return candidates[Math.floor(unit * candidates.length)] ?? null;
  }

  _actionability(state) {
    const view = state.view;
    const known = view && Array.isArray(view.devices) && view.devices.length > 0;
    if (!known) return { known: false, check: () => true };
    const cache = new Map();
    return {
      known: true,
      check: (type) => {
        const id = Number(type);
        if (cache.has(id)) return cache.get(id);
        let ok = false;
        try {
          const result = this.planner.analyze({
            ...view,
            phase: 'survive',
            mission: {
              ...(view.mission && typeof view.mission === 'object' ? view.mission : {}),
              progressMissionTypes: [id],
              waitMissionTypes: [],
            },
          });
          ok = (result.auto || []).some((candidate) => Number(candidate.type) === id);
        } catch {
          ok = false;
        }
        cache.set(id, ok);
        return ok;
      },
    };
  }

  start() {
    if (!this.enabled || !this.runtime || this._timer) return this;
    this._timer = setInterval(() => {
      this.tick().catch((err) => this._log('error', `自动任务补发异常：${err?.message || err}`));
    }, this.intervalMs);
    this._timer.unref?.();
    this.tick().catch((err) => this._log('error', `自动任务补发异常：${err?.message || err}`));
    return this;
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    return this;
  }

  async tick(now = this.now()) {
    this.stats.ticks++;
    if (!this.enabled) return { ok: true, enabled: false, skipped: 'disabled' };
    if (!this.runtime?.client?.runCommand) {
      return { ok: false, code: 'run_command_unavailable', skipped: 'unavailable' };
    }
    const at = Number(now) || Date.now();
    const state = this._state();
    if (!state.hasAi || !state.missionKnown) {
      this.stats.skipped++;
      return { ok: true, skipped: state.hasAi ? 'mission_state_unavailable' : 'no_ai' };
    }
    const roundKey = String(state.roundId ?? '');
    if (this._roundKey !== roundKey) {
      this._roundKey = roundKey;
      this._awaiting = null;
      this._stalledSince = null;
      this._lastUnavailableKey = null;
      this._nextEligibleAt = 0;
      this._lastSupportedKey = null;
    }
    if (state.phase !== 'survive') {
      this._awaiting = null;
      this._stalledSince = null;
      this.stats.skipped++;
      return { ok: true, skipped: 'phase', phase: state.phase };
    }

    const supportedSet = new Set(this.supportedTypes);
    const activeSupported = state.active.filter((type) => supportedSet.has(type));
    const actionability = this._actionability(state);
    const activeActionable = activeSupported.filter((type) => actionability.check(type));
    const supportedKey = activeSupported.join(',');
    if (supportedKey !== this._lastSupportedKey) {
      this._lastSupportedKey = supportedKey;
      if (activeSupported.length) {
        const labels = activeSupported.map((type) => `#${type} ${this._missionName(type)}`).join('、');
        this._log('info', `场上受支持任务：${labels}`);
      } else {
        const others = state.active.length ? state.active.map((type) => `#${type}`).join('、') : '无';
        this._log('info', `场上没有受支持任务（当前任务：${others}）`);
      }
    }

    if (this._awaiting && activeSupported.includes(this._awaiting.type)) {
      this._log('info', `任务 #${this._awaiting.type} ${this._missionName(this._awaiting.type)} 已进入进行中`);
      this._awaiting = null;
    }
    if (activeActionable.length) {
      this.stats.observed++;
      this._nextEligibleAt = 0;
      this._stalledSince = null;
      this._lastUnavailableKey = null;
      return { ok: true, skipped: 'supported_active', activeSupported };
    }

    if (this._awaiting) {
      if (at < this._awaiting.until) {
        this.stats.skipped++;
        return { ok: true, skipped: 'awaiting_observation', type: this._awaiting.type };
      }
      this._log('warn', `任务 #${this._awaiting.type} 派发后未在公开状态中出现，稍后重新检查`);
      this._awaiting = null;
      this._nextEligibleAt = Math.max(this._nextEligibleAt, at + this.retryDelayMs);
    }
    if (activeSupported.length) {
      if (this._stalledSince == null) this._stalledSince = at;
      if (at - this._stalledSince < this.stallGraceMs) {
        this.stats.skipped++;
        return { ok: true, skipped: 'supported_not_ready', activeSupported };
      }
    } else {
      this._stalledSince = null;
    }
    if (this._busy) {
      this.stats.skipped++;
      return { ok: true, skipped: 'in_flight' };
    }
    if (at < this._nextEligibleAt) {
      this.stats.skipped++;
      return { ok: true, skipped: 'cooldown', nextEligibleAt: this._nextEligibleAt };
    }

    const readyTypes = this.supportedTypes.filter((type) => actionability.check(type));
    const pool = readyTypes.filter((type) => !activeSupported.includes(type));
    if (!pool.length) {
      const unavailableKey = `${activeSupported.join(',')}|${readyTypes.join(',')}`;
      if (unavailableKey !== this._lastUnavailableKey) {
        this._lastUnavailableKey = unavailableKey;
        this._log('warn', `当前没有可立即补发的受支持任务（在场=${activeSupported.join(',') || '无'}，就绪=${readyTypes.join(',') || '无'}）`);
      }
      this.stats.skipped++;
      return { ok: true, skipped: 'no_ready_supported', readyTypes, activeSupported };
    }
    this._lastUnavailableKey = null;
    const type = this._chooseType(pool);
    if (type == null) {
      this.stats.skipped++;
      return { ok: true, skipped: 'no_supported_types' };
    }
    this._busy = true;
    this._log('info', `场上无受支持任务，随机派发 #${type} ${this._missionName(type)}`);
    let response;
    try {
      response = await this.runtime.client.runCommand(`givemission ${type}`);
    } catch (err) {
      this._busy = false;
      this.stats.failed++;
      this._nextEligibleAt = at + this.retryDelayMs;
      const message = String(err?.message || err);
      this._log('warn', `派发任务 #${type} 失败：${message}`);
      return { ok: false, code: 'dispatch_failed', type, error: message };
    }
    this._busy = false;
    const verdict = commandSucceeded(response);
    if (!verdict.ok) {
      this.stats.failed++;
      const transient = /transition|busy|切换|阶段/i.test(String(verdict.error ?? ''));
      const delay = transient ? Math.min(this.retryDelayMs, 500) : this.retryDelayMs;
      this._nextEligibleAt = at + delay;
      this._log('warn', `派发任务 #${type} 被拒绝：${verdict.error}`);
      return { ok: false, code: 'dispatch_rejected', type, error: verdict.error };
    }
    this._lastType = type;
    this.stats.dispatched++;
    this._awaiting = { type, at, until: at + this.observeGraceMs };
    this._stalledSince = null;
    this._nextEligibleAt = at + this.observeGraceMs;
    this._log('info', `任务 #${type} ${this._missionName(type)} 派发成功，等待公开状态确认`);
    return { ok: true, dispatched: type, name: this._missionName(type), response: verdict.inner };
  }

  snapshot() {
    return {
      enabled: this.enabled,
      running: Boolean(this._timer),
      supportedTypes: this.supportedTypes.slice(),
      supportedNames: Object.fromEntries(this.supportedTypes.map((type) => [type, this._missionName(type)])),
      awaiting: this._awaiting ? { ...this._awaiting } : null,
      stalledSince: this._stalledSince,
      lastType: this._lastType,
      nextEligibleAt: this._nextEligibleAt,
      stats: { ...this.stats },
    };
  }
}

export default { AutoMissionDispatcher, commandSucceeded, supportedAutoMissionCatalog };
