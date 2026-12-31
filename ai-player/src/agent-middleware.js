// 作用：把任务编排、资源预约、空间点位和不在场证明接到运行时会话；不直接操作 Unity。

import { ResourceBroker } from './resource-broker.js';
import { SpatialRegistry } from './spatial-registry.js';
import { AsyncTaskOrchestrator } from './task-orchestrator.js';
import { TraceLedger } from './trace-ledger.js';
import { AlibiPlanner } from './alibi-planner.js';

function firstAiId(runtime) {
  try {
    const snap = runtime?.getSnapshot?.();
    return snap?.ais?.[0]?.aiId ?? null;
  } catch {
    return null;
  }
}

/** 外部中间层的计划服务集合；支持独立注入，便于单测。 */
export class AgentMiddleware {
  constructor({
    runtime = null,
    broker = null,
    spatial = null,
    tasks = null,
    ledger = null,
    alibi = null,
    now = Date.now,
    heartbeatMs = 5000,
    autoDrive = false,
    autoAlibi = false,
    driveIntervalMs = 350,
    onError = null,
  } = {}) {
    this.runtime = runtime;
    this.now = now;
    this.broker = broker || new ResourceBroker({ now });
    this.spatial = spatial || new SpatialRegistry({ now });
    this.tasks = tasks || new AsyncTaskOrchestrator({ resources: this.broker, now });
    this.ledger = ledger || new TraceLedger();
    this.alibi = alibi || new AlibiPlanner({ ledger: this.ledger, broker: this.broker, now });
    this.heartbeatMs = Math.max(1000, Number(heartbeatMs) || 5000);
    this.autoDrive = autoDrive === true;
    this.autoAlibi = autoAlibi === true;
    this.driveIntervalMs = Math.max(100, Number(driveIntervalMs) || 350);
    this.onError = typeof onError === 'function' ? onError : null;
    this._heartbeatTimer = null;
    this._driveTimer = null;
    this._rehydrated = false;
    this._subscriptions = [];
    this._intentToTask = new Map();
    this.policies = new Map();
    this.decisions = new Map();
    this.spatial.validator = async (request) => {
      const client = this.runtime?.client;
      if (!client || typeof client.validatePoint !== 'function') {
        return { ok: false, code: 'validator_unavailable', error: '运行时没有模组点位校验器' };
      }
      const aiId = request.aiId || firstAiId(this.runtime);
      if (!aiId) return { ok: false, code: 'no_ai', error: '没有可用的 AI 会话用于校验点位' };
      return client.validatePoint({ ...request, aiId });
    };
  }

  _safeCall(fn) {
    try {
      const r = fn();
      if (r && typeof r.catch === 'function') r.catch((e) => this.onError?.(e));
    } catch (err) {
      this.onError?.(err);
    }
  }

  start() {
    if (this._heartbeatTimer || !this.runtime?.client?.heartbeat) return this;
    this.attach();
    const beat = () => this._safeCall(() => this.runtime.client.heartbeat());
    beat();
    this._safeCall(() => this.rehydrate());
    this._heartbeatTimer = setInterval(beat, this.heartbeatMs);
    this._heartbeatTimer.unref?.();
    if (this.autoDrive) {
      this._driveTimer = setInterval(() => this._safeCall(() => this.driveAll()), this.driveIntervalMs);
      this._driveTimer.unref?.();
    }
    return this;
  }

  attach() {
    if (typeof this.runtime?.on !== 'function') return this;
    const off = this.runtime.on('event', ({ event }) => this.onEvent(event));
    if (typeof off === 'function') this._subscriptions.push(off);
    const reset = this.runtime.on('roundReset', () => this.ledger.entries.clear());
    if (typeof reset === 'function') this._subscriptions.push(reset);
    const lobby = this.runtime.on('phaseChanged', ({ to }) => {
      if (to === 'lobby') this.ledger.entries.clear();
    });
    if (typeof lobby === 'function') this._subscriptions.push(lobby);
    return this;
  }

  async stop() {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
    if (this._driveTimer) clearInterval(this._driveTimer);
    this._driveTimer = null;
    for (const off of this._subscriptions.splice(0)) {
      try { off(); } catch { /* 忽略清理失败 */ }
    }
    if (this.runtime?.client?.safeHold) {
      try { await this.runtime.client.safeHold(); } catch (err) { this.onError?.(err); }
    }
  }

  /** 从模组当前状态认领已存在的 AI，外部进程重启时不重复创建游戏内玩家。 */
  async rehydrate({ attempts = 20, delayMs = 150 } = {}) {
    if (this._rehydrated || !this.runtime) return { ok: true, registered: [], skipped: true };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let entries = [];
    for (let i = 0; i < Math.max(1, attempts); i++) {
      try {
        const ais = this.runtime.world?.ais;
        entries = ais && typeof ais.values === 'function'
          ? [...ais.values()].map((record) => record?.entry).filter(Boolean)
          : [];
      } catch {
        entries = [];
      }
      if (entries.length) break;
      if (i + 1 < attempts) await sleep(delayMs);
    }
    const registered = [];
    const existing = [];
    for (const ai of entries) {
      const aiId = String(ai?.aiId ?? '').trim();
      if (!aiId) continue;
      if (typeof this.runtime.getAgent === 'function' && this.runtime.getAgent(aiId)) {
        existing.push(aiId);
        continue;
      }
      const self = ai.self && typeof ai.self === 'object' ? ai.self : {};
      const teamInfo = ai.team && typeof ai.team === 'object' ? ai.team : {};
      const rawTeam = String(self.team ?? '').trim().toLowerCase();
      const role = teamInfo.isMastermind || rawTeam === 'mastermind'
        ? 'mastermind'
        : (teamInfo.isBlackTeam || rawTeam === 'black' || String(self.color ?? '').toLowerCase() === 'black' ? 'black' : 'white');
      try {
        this.runtime.register({
          aiId,
          name: ai.name ?? self.name ?? aiId,
          characterId: self.characterId == null ? null : String(self.characterId),
          role,
          team: role === 'white' ? null : 'black',
          autoReady: false,
        });
        existing.push(aiId);
        registered.push(aiId);
      } catch (err) {
        this.onError?.(err);
      }
    }
    this._rehydrated = entries.length > 0;
    return { ok: true, registered, existing };
  }

  onEvent(event, now = null) {
    if (!event || typeof event !== 'object') return;
    const type = String(event.type ?? (typeof event.t === 'string' ? event.t : '')).toLowerCase();
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const at = Number(now) || Number(this.now()) || Date.now();
    const normalizedType = type === 'mission' && String(data.kind ?? '').toLowerCase() === 'clear'
      ? 'missionClear'
      : type;
    if (type === 'intent' && data.id && this._intentToTask.has(data.id)) {
      const record = this._intentToTask.get(data.id);
      this._intentToTask.delete(data.id);
      this.tasks.completeStep(record.aiId, {
        ok: data.ok !== false,
        reason: data.reason ?? null,
        now: at,
        result: data,
      });
    }
    if (normalizedType === 'missionClear') {
      const missionType = Number(data.missionType ?? data.clearedType ?? event.missionType);
      if (Number.isFinite(missionType) && missionType > 0) {
        const ownIds = this._ownPlayerIds();
        this.tasks.invalidateMission(missionType, data.completerId ?? data.completerID ?? null, at, ownIds);
      }
    }
    if (type === 'clue' || type === 'clueadd' || type === 'scandevice') {
      const selfId = event.aiId ?? data.aiId;
      const owner = this._playerIdOf(selfId);
      const clues = type === 'scandevice' ? data.clues : [data];
      for (const clue of Array.isArray(clues) ? clues : []) {
        if (!selfId || owner == null || clue?.playerId == null || String(clue.playerId) !== String(owner)) continue;
        if (!Number.isFinite(clue.time) || !(Number(data.deviceId) > 0)) continue;
        this.ledger.record({
          aiId: selfId,
          deviceId: data.deviceId,
          kind: data.kind ?? type,
          roomId: clue.roomId,
          time: clue.time,
          destroyed: clue.destroyed === true,
          source: 'observed',
          updatedAt: at,
        });
      }
    }
    this.tasks.notify({
      ...data,
      type: normalizedType,
      missionType: data.missionType ?? data.clearedType,
    }, at);
  }

  _ownPlayerIds() {
    try {
      const snap = this.runtime?.getSnapshot?.();
      return (snap?.ais ?? [])
        .map((a) => this.runtime.getAgent?.(a.aiId)?.view?.self?.playerId)
        .filter((v) => v != null)
        .map(String);
    } catch {
      return [];
    }
  }

  _playerIdOf(aiId) {
    try {
      return this.runtime?.getAgent?.(aiId)?.view?.self?.playerId ?? null;
    } catch {
      return null;
    }
  }

  addTask(definition, now = null) {
    return this.tasks.addTask(definition, now ?? this.now());
  }

  async submitPoints(points, opts = {}) {
    return this.spatial.addMany(points, opts);
  }

  tick(now = null) {
    const at = Number(now) || Number(this.now()) || Date.now();
    return this.tasks.tick(at);
  }

  proposeAlibi(aiId, { idle = false, now = null, gameTime = null, limit = 3 } = {}) {
    const agent = this.runtime?.getAgent?.(aiId);
    const view = agent?.view ?? {};
    const phase = this.runtime?.world?.phase ?? view.phase ?? 'lobby';
    const activeResources = this.broker.list({ now: atNow(now, this.now) }).map((l) => `${l.type}:${l.resourceId}`);
    return this.alibi.plan({
      aiId,
      role: agent?.role ?? view.self?.role ?? 'white',
      phase,
      self: view.self ?? {},
      devices: view.devices ?? [],
      protectedResources: activeResources,
      gameTime: gameTime ?? view.time ?? view.currentTime,
      now: atNow(now, this.now),
      limit,
      idle,
    });
  }

  queueBestAlibi(aiId, opts = {}) {
    const plan = this.proposeAlibi(aiId, { ...opts, idle: true });
    const task = plan.tasks?.[0] ?? null;
    if (!task) return { ok: false, reason: 'no_alibi_candidate', plan };
    return { ...this.addTask(task, opts.now), plan };
  }

  setPolicy(aiId, policy) {
    if (!aiId || !policy || typeof policy !== 'object' || Array.isArray(policy)) {
      return { ok: false, code: 'invalid_policy', error: 'policy 必须是对象' };
    }
    const id = String(aiId);
    const merged = { ...(this.getPolicy(id) || {}), ...policy };
    this.policies.set(id, merged);
    // 策略参数热更新到现有会话，不重建游戏内玩家。
    const agent = this.runtime?.getAgent?.(id);
    if (agent) {
      agent.policyOptions = { ...(agent.policyOptions || {}), ...policy };
      if (agent.policy?.options) agent.policy.options = { ...agent.policy.options, ...policy };
      if (policy.autoReady !== undefined) agent.autoReady = policy.autoReady !== false;
      const removed = typeof agent.scheduler?.clearWhere === 'function'
        ? agent.scheduler.clearWhere((task) => {
          const kind = String(task?.kind ?? '');
          if (policy.autoSabotage === false && (kind === 'sabotage' || task?.tags?.includes?.('sabotage'))) return true;
          if (policy.autoAttack === false && (kind === 'attack' || kind === 'skill')) return true;
          if (policy.autoTasks === false && kind === 'task') return true;
          return false;
        })
        : [];
      if (removed.length) {
        for (const taskId of removed) agent.taskStates?.delete?.(taskId);
        if (removed.includes(agent.currentTaskId)) {
          agent.currentTaskId = null;
          agent.moveTarget = null;
          agent.moveDeadline = null;
          agent.activeMoveIntentId = null;
          agent.activeMoveTaskId = null;
          this._safeCall(() => this.runtime?.submitIntent?.(id, { t: 'stop', data: { reason: 'policy_changed' } }));
        }
      }
    }
    return { ok: true, aiId: id, policy: { ...merged } };
  }

  getPolicy(aiId) {
    const policy = this.policies.get(String(aiId));
    return policy ? { ...policy } : null;
  }

  answerDecision(aiId, { decisionId, choice, data = null } = {}) {
    if (!aiId || !decisionId || !choice) {
      return { ok: false, code: 'invalid_decision', error: '需要 aiId、decisionId 和 choice' };
    }
    const record = {
      aiId: String(aiId),
      decisionId: String(decisionId),
      choice: String(choice),
      data: data && typeof data === 'object' ? { ...data } : null,
      answeredAt: this.now(),
    };
    this.decisions.set(`${aiId}:${decisionId}`, record);
    return { ok: true, decision: { ...record } };
  }

  async interrupt(aiId, { action = 'stop', reason = null } = {}) {
    const id = String(aiId);
    if (action === 'cancel_tasks') {
      const tasks = this.tasks.listTasks({ aiId: id });
      let cancelled = 0;
      for (const task of tasks) {
        if (this.tasks.cancelTask(task.id, reason || 'agent_interrupt', this.now())) cancelled++;
      }
      this.broker.releaseByAi(id);
      return { ok: true, aiId: id, action, cancelled };
    }
    if (action === 'safe_hold') {
      const response = await this.runtime?.client?.safeHold?.();
      return { ok: response?.ok !== false, aiId: id, action, response: response ?? null };
    }
    if (typeof this.runtime?.control === 'function' && ['stop', 'pause'].includes(action)) {
      const response = await this.runtime.control(action, { aiId: id });
      return { ok: response?.ok !== false, aiId: id, action, response };
    }
    return { ok: false, code: 'invalid_action', error: '未知中断动作' };
  }

  /** 取出并发送该 AI 的下一项计划动作；动作完成由模块事件回填。 */
  async executeNext(aiId, now = null) {
    const action = this.tasks.beginNext(aiId, now ?? this.now());
    if (!action) return { ok: false, code: 'no_action' };
    if (!this.runtime || typeof this.runtime.submitIntent !== 'function') {
      return { ok: false, code: 'runtime_unavailable', action };
    }
    const intentId = `orch:${action.taskId}:${action.stepIndex}`;
    this._intentToTask.set(intentId, { aiId: String(aiId), taskId: action.taskId, stepIndex: action.stepIndex });
    const response = await this.runtime.submitIntent(aiId, { id: intentId, t: action.action, data: action.data });
    if (!response?.ok) {
      this._intentToTask.delete(intentId);
      this.tasks.completeStep(aiId, { ok: false, reason: response?.reason ?? response?.error ?? 'rejected', now: now ?? this.now() });
    }
    return { ok: Boolean(response?.ok), action, response };
  }

  /** 自动驱动已排队的计划任务：同一 AI 有动作时不重复发送，空闲时才执行下一个。 */
  async driveAll(now = null) {
    const results = [];
    let snap;
    try {
      snap = this.runtime?.getSnapshot?.() ?? { ais: [] };
    } catch {
      snap = { ais: [] };
    }
    for (const ai of snap.ais ?? []) {
      const aiId = ai?.aiId;
      if (!aiId || this.tasks.activeByAi?.has(aiId)) continue;
      const available = this.tasks.listTasks({ aiId, states: ['pending', 'ready'] });
      let queued = available.length;
      if (queued === 0 && this.autoAlibi) {
        const policy = this.getPolicy(aiId);
        const allowAlibi = policy?.alibi === true || policy?.alibi === 'high' || policy?.alibi === 'normal';
        if (allowAlibi) {
          const alibi = this.proposeAlibi(aiId, { idle: true, now });
          if (alibi.tasks?.[0]) {
            this.addTask(alibi.tasks[0], now);
            queued = 1;
          }
        }
      }
      if (queued === 0) continue;
      results.push(await this.executeNext(aiId, now));
    }
    return { ok: true, results };
  }

  snapshot() {
    return {
      ok: true,
      resources: this.broker.snapshot(this.now()),
      points: this.spatial.list({ includeInvalid: true }),
      tasks: this.tasks.snapshot(),
      traces: this.ledger.snapshot(),
    };
  }
}

function atNow(value, now) {
  if (value != null) return Number(value) || 0;
  return Number(typeof now === 'function' ? now() : now) || Date.now();
}

export default { AgentMiddleware };
