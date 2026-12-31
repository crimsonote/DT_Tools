// 作用：装配协议、世界模型、节奏层、调度器与策略引擎的 AiRuntime 及对外导出；不触碰游戏程序集。
// 核心运行时（ai-player）
// 把模组 HTTP 协议、世界模型、人类节奏、优先级调度与策略引擎装配成可导入的 AiRuntime。
// 纯 Node.js、零运行时依赖；时钟/传输均可注入，便于单测。

import { ModClient, ClientError } from './client.js';
import { WitnessMemory } from './witness.js';
import { HumanPacer, Rng, hashSeed } from './human.js';
import { PriorityScheduler, DEFAULT_PRIORITIES } from './scheduler.js';
import { WorldStore, EventLog, Ledger, AiStateMachine, TeamBoard, eventVisibleTo } from './state.js';
import { PolicyEngine, routeLeadingMoveSteps } from './policies.js';
import { GridMap } from './spatial.js';
import {
  compilePlan, validateIntent, validateControl, normalizePhase, INTENT_ACTIONS, PHASES,
  parseStatePayload, parseEvents, isIntentAllowedInPhase, behaviorForIntent, clampText,
  evaluateCondition, sanitizePublicText, stableHash, stableStringify, isValidId,
} from './protocol.js';

export { ModClient, ClientError, HumanPacer, Rng, hashSeed, PriorityScheduler, DEFAULT_PRIORITIES };
export { WorldStore, EventLog, Ledger, AiStateMachine, TeamBoard, eventVisibleTo };
export { PolicyEngine };
export { GridMap };
export * from './spatial.js';
export * from './protocol.js';
export * from './tasks.js';
export { Rng as SeededRng };

/** 策略任务完成后的重做冷却（毫秒），避免同一目标被反复提案。 */
export const COMPLETION_COOLDOWN = Object.freeze({
  say: 45000,
  chat: 45000,
  vote: 600000,
  photo: 25000,
  attack: 12000,
  interact: 4000,
  repair: 4000,
  sabotage: 4000,
  corpse: 4000,
  evidence: 4000,
  report: 5000,
  discover: 5000,
  investigate: 5000,
  skill: 6000,
  pick: 4000,
  ready: 5000,
  proposition: 30000,
  default: 3000,
});

// 物理/位置相关任务：死亡时清理；'task' 是可选的自动任务（moveTo+press），同样依赖位置。
const PHYSICAL_KINDS = ['move', 'interact', 'press', 'task', 'repair', 'report', 'investigate', 'discover', 'corpse', 'evidence', 'attack', 'skill', 'sabotage', 'flee'];

/** 生成 ≤80 位、符合协议 id 规则的意图 id；过长时截断并附加内容哈希。 */
function makeIntentId(...parts) {
  const raw = parts.filter((p) => p != null && p !== '').map((p) => String(p)).join(':');
  const safe = raw.replace(/[^A-Za-z0-9_.:\-]/g, '_');
  if (safe.length <= 80) return safe;
  return `${safe.slice(0, 60)}_${stableHash(raw)}`;
}

/**
 * 把过长的聊天文本按句拆段：优先在句末标点或换行处切，其次空格，最后硬切。
 * 每段不超过 limit，最多 maxParts 段；超出上限返回 null（交给调用方失败，不静默丢内容）。
 */
export function splitChatText(text, limit, maxParts = 5) {
  const raw = String(text ?? '');
  const max = Math.max(1, Number(limit) || 200);
  if (raw.length <= max) return [raw];
  const parts = [];
  let rest = raw;
  while (rest.length > 0 && parts.length < maxParts) {
    if (rest.length <= max) { parts.push(rest); rest = ''; break; }
    let cut = -1;
    for (let i = max; i > 0; i--) {
      if ('。！？!?；;…\n'.includes(rest[i - 1])) { cut = i; break; }
    }
    if (cut < 0) cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return rest.length > 0 ? null : parts;
}

function toPos(v) {
  if (!v || typeof v !== 'object') return null;
  const x = Number(v.x);
  const y = Number(v.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/** 单个 AI 的会话状态（runtime 内部使用，通过 getSnapshot/getAgent 观察）。 */
export class AgentSession {
  constructor(runtime, def) {
    this.runtime = runtime;
    this.aiId = String(def.aiId);
    this.name = def.name ? clampText(def.name, 48) : this.aiId;
    const role = def.role ?? (def.team === 'black' ? 'black' : 'white');
    this.role = ['white', 'black', 'mastermind'].includes(role) ? role : 'white';
    this.team = def.team !== undefined ? def.team : (this.role === 'white' ? null : 'black');
    this.characterId = def.characterId ?? null;
    this.characterSpeed = Number(def.characterSpeed ?? def.speed) > 0 ? Number(def.characterSpeed ?? def.speed) : 4;
    this.seed = def.seed !== undefined ? def.seed : hashSeed(`${this.aiId}:${this.name}`);
    this.pacer = def.pacer instanceof HumanPacer
      ? def.pacer
      : runtime.pacerFactory({ ...runtime.pacerConfig, seed: this.seed, now: runtime.now });
    this.scheduler = new PriorityScheduler({ phase: runtime.world.phase, now: runtime.now });
    this.machine = new AiStateMachine({ phase: runtime.world.phase, now: runtime.now() });
    this.ledger = new Ledger({ now: runtime.now });
    const policyOptions = typeof def.policy === 'object' && def.policy !== null ? def.policy : (def.policyOptions || {});
    this.policyOptions = policyOptions;
    this.policy = def.policy instanceof PolicyEngine ? def.policy : new PolicyEngine({ role: this.role, team: this.team, options: policyOptions });
    this.paused = def.paused === true;
    this.autoReady = def.autoReady !== false;
    this.taskStates = new Map();
    this.currentTaskId = null;
    this.nextActionAt = 0;
    this.moveTarget = null;
    this.moveDeadline = null;
    this.nextReplanAt = 0;
    this.moveReplanCount = 0;
    this.activeMoveIntentId = null;
    this.activeMoveTaskId = null;
    this.completedKeys = new Map();
    this.clearedMissions = new Set();
    this.witness = new WitnessMemory();
    this.loopCooldowns = new Map();
    this.failedKeys = new Map();
    this.flags = {};
    this.vars = {};
    this.view = null;
    this.nav = null;
    this.navAt = 0;
    this.navError = null;
    this.navUnsupported = false;
    this.intentCounter = 0;
    this.ctx = null;
    this.stats = {
      ticks: 0, intentsSent: 0, accepted: 0, rejected: 0, failed: 0, preemptions: 0,
      tasksDone: 0, plansDone: 0, phaseChanges: 0, skipped: 0,
    };
  }
}

/**
 * AI 运行时：轮询模组状态、维护每 AI 世界视图、按人类节奏与优先级调度下发意图。
 * 选项：{baseUrl?, transport?, fetchImpl?, now?, sleep?, tickIntervalMs?, pacerConfig?, pacerFactory?,
 *        agents?, maxPendingAttempts?, retryDelayMs?, maxPlanSteps?, maxSegment?, maxChatText?, timerUnref?}
 */
export class AiRuntime {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.pacerConfig = options.pacerConfig || {};
    this.pacerFactory = typeof options.pacerFactory === 'function' ? options.pacerFactory : ((opts) => new HumanPacer(opts));
    this.client = options.client || new ModClient({
      baseUrl: options.baseUrl,
      transport: options.transport,
      fetchImpl: options.fetchImpl,
      now: this.now,
      timeoutMs: options.timeoutMs,
      retries: options.retries,
      retryDelayMs: options.retryDelayMs,
      sleep: options.sleep,
    });
    this.world = options.world || new WorldStore({ now: this.now, eventLog: options.eventLog });
    this.agents = new Map();
    this.boards = new Map();
    this.map = options.map instanceof GridMap ? options.map : null;
    this.tickIntervalMs = Number(options.tickIntervalMs) > 0 ? Number(options.tickIntervalMs) : 250;
    this.maxPendingAttempts = Number(options.maxPendingAttempts) > 0 ? Number(options.maxPendingAttempts) : 2;
    this.retryDelayMs = Number.isFinite(options.retryDelayMs) ? Number(options.retryDelayMs) : 250;
    this.maxPlanSteps = Number(options.maxPlanSteps) > 0 ? Number(options.maxPlanSteps) : 128;
    this.maxSegment = Number(options.maxSegment) > 0 ? Number(options.maxSegment) : 6;
    this.maxChatText = Number(options.maxChatText) > 0 ? Number(options.maxChatText) : 240;
    this.interactRange = Number.isFinite(options.interactRange) ? Number(options.interactRange) : 4;
    this.blockedArriveTolerance = Number.isFinite(options.blockedArriveTolerance)
      ? Math.max(0, Number(options.blockedArriveTolerance))
      : this.interactRange;
    // 模组对相同目标幂等，且自行处理局部绕障；外部重发必须晚于移动超时，避免替换当前意图编号。
    this.moveReplanMs = Number(options.moveReplanMs) > 0 ? Number(options.moveReplanMs) : 60000;
    this.moveTimeoutMs = Number(options.moveTimeoutMs) > 0 ? Number(options.moveTimeoutMs) : 15000;
    this.navRefreshMs = Number(options.navRefreshMs) > 0 ? Number(options.navRefreshMs) : 2000;
    this.maxReceipts = Number(options.maxReceipts) > 0 ? Number(options.maxReceipts) : 500;
    this.timerUnref = options.timerUnref === true;
    this.running = false;
    this.paused = false;
    this._timer = null;
    this._ticking = null;
    this._tickQueued = false;
    this._processedSeq = 0;
    this._everPolled = false;
    this._eventQueue = [];
    this.plans = new Map();
    this.pending = new Map();
    this.receipts = [];
    this.listeners = new Map();
    this.lastError = null;
    this.lastTickAt = 0;
    this.stats = {
      ticks: 0, errors: 0, states: 0, events: 0, intentsSent: 0, accepted: 0, rejected: 0,
      failed: 0, preemptions: 0, reconnects: 0, plansAdded: 0, roundResets: 0,
    };
    if (Array.isArray(options.agents)) {
      for (const def of options.agents) this.register(def);
    }
  }

  // ---- 事件订阅 ----

  on(event, fn) {
    if (typeof fn !== 'function') return () => {};
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    const set = this.listeners.get(event);
    if (set) set.delete(fn);
  }

  emit(event, payload) {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch { /* 监听器异常不影响运行时 */ }
    }
  }

  // ---- 生命周期 ----

  start() {
    if (this.running) return this;
    this.running = true;
    this._timer = setInterval(() => {
      this.tick().catch((err) => {
        this.stats.errors++;
        this.lastError = String(err?.message || err);
      });
    }, this.tickIntervalMs);
    if (this._timer && typeof this._timer.unref === 'function' && this.timerUnref) this._timer.unref();
    this.emit('started', { now: this.now() });
    this.tick().catch((err) => {
      this.stats.errors++;
      this.lastError = String(err?.message || err);
    });
    return this;
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this.running = false;
    this.emit('stopped', { now: this.now() });
    return this;
  }

  // ---- 注册 / 控制 ----

  /** 注册一个 AI 会话（本地）。也接受直接传 aiId 字符串。 */
  register(def) {
    const d = typeof def === 'string' ? { aiId: def } : { ...(def || {}) };
    if (d.aiId == null || !isValidId(String(d.aiId), 64)) {
      throw new Error('register 需要 1–64 位合法 aiId（字母、数字、_.:-）');
    }
    d.aiId = String(d.aiId);
    const existing = this.agents.get(d.aiId);
    if (existing) return { aiId: existing.aiId, duplicate: true, seed: existing.seed, role: existing.role, team: existing.team };
    const agent = new AgentSession(this, d);
    this.agents.set(agent.aiId, agent);
    if (agent.team) this._boardFor(agent.team);
    agent.scheduler.setPhase(this.world.phase, this.now());
    this.emit('agentAdded', { aiId: agent.aiId, role: agent.role, team: agent.team });
    return { aiId: agent.aiId, duplicate: false, seed: agent.seed, role: agent.role, team: agent.team, name: agent.name };
  }

  /** 注销 AI 会话，清理其任务、待发意图与计划。 */
  remove(aiId) {
    const agent = this.agents.get(aiId);
    if (!agent) return false;
    this.agents.delete(aiId);
    agent.scheduler.clear();
    agent.taskStates.clear();
    agent.currentTaskId = null;
    for (const [id, p] of [...this.pending]) if (p.aiId === aiId) this.pending.delete(id);
    for (const rec of this.plans.values()) {
      if (rec.aiId === aiId && !['done', 'failed', 'cancelled'].includes(rec.status)) {
        rec.status = 'cancelled';
        rec.finishedAt = this.now();
        rec.error = { code: 'agent_removed', reason: 'AI 已注销' };
      }
    }
    this.emit('agentRemoved', { aiId });
    return true;
  }

  getAgent(aiId) {
    return this.agents.get(aiId) ?? null;
  }

  _boardFor(teamId) {
    const key = String(teamId);
    if (!this.boards.has(key)) this.boards.set(key, new TeamBoard({ teamId: key, now: this.now }));
    return this.boards.get(key);
  }

  /**
   * 控制指令：add / remove / removeAll / pause / resume。
   * 先校验并转给模组，成功后同步本地会话（add 时本地 register）。
   */
  async control(action, payload = {}) {
    const raw = typeof action === 'string' ? { ...payload, action } : { ...(action || {}) };
    const v = validateControl(raw);
    if (!v.ok) return { ok: false, error: v.error.code, message: v.error.message };
    const now = this.now();
    let resp;
    try {
      resp = await this.client.control(v.control);
    } catch (err) {
      this.client._markDisconnected(err);
      return { ok: false, error: 'transport', message: String(err?.message || err) };
    }
    if (!resp || resp.ok === false) {
      return { ok: false, error: 'rejected', message: String(resp?.error ?? '模组拒绝控制指令'), response: resp ?? null };
    }
    const c = v.control;
    if (c.action === 'add') {
      const addedId = c.aiId ?? resp.aiId ?? resp.ai?.aiId ?? null;
      if (addedId && !this.agents.has(addedId)) {
        this.register({
          aiId: addedId,
          name: c.name ?? resp.name ?? addedId,
          characterId: c.characterId ?? resp.characterId ?? null,
          team: c.team ?? resp.team ?? null,
          role: c.team === 'black' ? 'black' : undefined,
          policy: c.policy,
        });
      }
    } else if (c.action === 'remove' && c.aiId) {
      this.remove(c.aiId);
    } else if (c.action === 'removeAll') {
      for (const aiId of [...this.agents.keys()]) this.remove(aiId);
    } else if (c.action === 'pause' || c.action === 'resume') {
      const flag = c.action === 'pause';
      if (c.aiId) {
        const a = this.agents.get(c.aiId);
        if (a) a.paused = flag;
      } else {
        this.paused = flag;
        for (const a of this.agents.values()) a.paused = flag;
      }
    }
    this.emit('control', { control: c, response: resp, now });
    return { ok: true, action: c.action, aiId: c.aiId ?? resp.aiId ?? null, response: resp };
  }

  // ---- 计划脚本 ----

  /**
   * 添加 LLM 计划脚本。同 id 同内容幂等返回 duplicate:true；同 id 不同内容返回 plan_conflict。
   * 计划声明的 phase 与当前阶段不符时先登记为 waiting_phase，进入对应阶段再入队。
   */
  async addPlan(aiId, plan) {
    const agent = this.agents.get(aiId);
    if (!agent) return { ok: false, error: 'unknown_ai', message: `未注册 AI: ${aiId}`, errors: [] };
    const now = this.now();
    const compiled = compilePlan(plan, {
      map: this.map,
      from: agent.view?.self?.pos ?? null,
      maxSteps: this.maxPlanSteps,
      maxSegment: this.maxSegment,
      speed: agent.characterSpeed,
      tolerance: agent.pacer.config.speedTolerance,
    });
    if (!compiled.ok) {
      return { ok: false, error: 'compile_failed', id: compiled.id, errors: compiled.errors };
    }
    const planId = compiled.id;
    const hash = stableHash({ priority: compiled.priority, phase: compiled.phase, steps: compiled.steps });
    const existing = this.plans.get(planId);
    if (existing) {
      if (existing.aiId === aiId && existing.hash === hash) {
        return { ok: true, duplicate: true, id: planId, taskId: existing.taskId ?? null, status: existing.status, steps: existing.steps.length };
      }
      return { ok: false, error: 'plan_conflict', id: planId, message: `计划 ${planId} 已存在且内容不同`, errors: [] };
    }
    const rec = {
      id: planId,
      aiId,
      hash,
      priority: compiled.priority,
      phase: compiled.phase,
      conditions: compiled.conditions,
      steps: compiled.steps,
      title: plan.title ?? null,
      status: 'waiting_phase',
      taskId: null,
      createdAt: now,
      queuedAt: null,
      finishedAt: null,
      error: null,
    };
    this.plans.set(planId, rec);
    this.stats.plansAdded++;
    const phase = this.world.phase;
    if (!rec.phase || rec.phase.includes(phase)) {
      if (phase === 'ended') {
        rec.status = 'waiting_phase';
      } else {
        this._enqueuePlan(agent, rec, now);
      }
    }
    this.emit('planAdded', { aiId, planId, status: rec.status, steps: rec.steps.length, now });
    return { ok: true, duplicate: false, id: planId, taskId: rec.taskId, status: rec.status, steps: rec.steps.length };
  }

  _enqueuePlan(agent, rec, now) {
    const taskId = `plan:${rec.id}`;
    agent.scheduler.upsert({
      id: taskId,
      kind: 'plan',
      priority: rec.priority,
      urgency: 0,
      tags: ['plan'],
      phases: rec.phase ?? null,
      interruptible: true,
      source: 'plan',
      steps: rec.steps,
      meta: {
        planId: rec.id,
        key: `plan:${rec.id}`,
        title: rec.title ?? `计划 ${rec.id}`,
        cooldownMs: 0,
        failureCooldownMs: 0,
      },
      createdAt: now,
    });
    rec.taskId = taskId;
    rec.status = 'queued';
    rec.queuedAt = now;
  }

  cancelPlan(aiId, planId) {
    const rec = this.plans.get(planId);
    if (!rec || rec.aiId !== aiId) return { ok: false, error: 'unknown_plan', id: planId ?? null };
    if (['done', 'failed', 'cancelled'].includes(rec.status)) {
      return { ok: true, id: planId, status: rec.status, duplicate: true };
    }
    const now = this.now();
    const agent = this.agents.get(aiId);
    const taskId = rec.taskId ?? `plan:${planId}`;
    if (agent) {
      agent.scheduler.remove(taskId);
      agent.taskStates.delete(taskId);
      if (agent.currentTaskId === taskId) agent.currentTaskId = null;
    }
    for (const [id, p] of [...this.pending]) {
      if (p.planId === planId) {
        this.pending.delete(id);
        agent?.ledger.update(id, { status: 'cancelled', at: now });
      }
    }
    rec.status = 'cancelled';
    rec.finishedAt = now;
    rec.error = { code: 'cancelled', reason: '已取消' };
    this.emit('planCancelled', { aiId, planId, now });
    return { ok: true, id: planId, status: 'cancelled' };
  }

  getPlanStatus(aiId, planId) {
    const rec = this.plans.get(planId);
    if (!rec || (aiId && rec.aiId !== aiId)) return null;
    return {
      id: rec.id,
      aiId: rec.aiId,
      status: rec.status,
      priority: rec.priority,
      phase: rec.phase,
      hash: rec.hash,
      steps: rec.steps.length,
      taskId: rec.taskId,
      createdAt: rec.createdAt,
      queuedAt: rec.queuedAt,
      finishedAt: rec.finishedAt,
      error: rec.error,
    };
  }

  // ---- 直接提交意图（CLI / MCP 的“立即动作”） ----

  _interpretResponse(resp, intent) {
    if (!resp || typeof resp !== 'object') return { status: 'uncertain', reason: '空响应' };
    const accepted = Array.isArray(resp.accepted) ? resp.accepted : [];
    const rejected = Array.isArray(resp.rejected) ? resp.rejected : [];
    const rej = rejected.find((r) => r && (r.id === intent.id || r.intentId === intent.id || (r.id === undefined && r.intentId === undefined && r.t === intent.t)));
    // 保留 retryAt：聊天预算是可恢复限流，调用方据此排队重试而不是判死。
    if (rej) return { status: 'rejected', reason: String(rej.reason ?? 'rejected'), retryAt: rej.retryAt ?? resp.retryAt ?? null };
    const acc = accepted.find((a) => a === intent.id || a?.id === intent.id || a?.intentId === intent.id || (a && a.id === undefined && a.intentId === undefined && a.t === intent.t));
    if (acc) return { status: 'accepted' };
    if (resp.ok === false) return { status: 'rejected', reason: String(resp.error ?? 'rejected'), retryAt: resp.retryAt ?? null };
    if (accepted.length === 0 && rejected.length === 0) {
      return resp.ok === true ? { status: 'accepted' } : { status: 'uncertain', reason: '模组未返回明确回执' };
    }
    return { status: 'uncertain', reason: '回执中没有匹配的意图' };
  }

  _receipt(r) {
    const receipt = { ...r };
    this.receipts.push(receipt);
    while (this.receipts.length > this.maxReceipts) this.receipts.shift();
    this.emit('receipt', receipt);
    return receipt;
  }

  _lastReceipt(intentId) {
    for (let i = this.receipts.length - 1; i >= 0; i--) {
      if (this.receipts[i].intentId === intentId) return { ...this.receipts[i] };
    }
    return null;
  }

  getReceipts(aiId = null, options = {}) {
    let limit = 100;
    if (typeof options === 'number') limit = options;
    else if (options && Number.isFinite(options.limit)) limit = options.limit;
    const list = aiId ? this.receipts.filter((r) => r.aiId === aiId) : this.receipts;
    return list.slice(-Math.max(0, limit)).map((r) => ({ ...r }));
  }

  /**
   * 校验并直接提交一条低级意图（不经调度器/节奏层）。
   * 支持协议形 {t,data} 与扁平形 {type:'say', text}。带 id 时幂等：
   * 同 id 同内容返回 duplicate:true 与已有状态；同 id 不同内容返回 id_conflict。
   */
  async submitIntent(aiId, intent) {
    const agent = this.agents.get(aiId);
    if (!agent) return { ok: false, error: 'unknown_ai', message: `未注册 AI: ${aiId}`, accepted: [], rejected: [] };
    const now = this.now();
    const v = validateIntent(intent, { maxTextLength: this.maxChatText });
    if (!v.ok) {
      // 过长聊天文本按句拆段重试（有上限），其它校验错误照常失败。
      const rawT = intent?.t ?? intent?.type ?? intent?.action ?? null;
      const rawText = intent?.data?.text ?? intent?.text;
      if (v.error.code === 'text_too_long' && rawT === 'say' && rawText) {
        const parts = splitChatText(rawText, this.maxChatText, 5);
        if (parts && parts.length > 1) {
          const results = [];
          for (const part of parts) {
            const piece = { t: 'say', data: { ...(intent.data || {}), text: part } };
            if (intent.channel) piece.data.channel = intent.channel;
            results.push(await this.submitIntent(aiId, piece));
          }
          const accepted = results.filter((x) => x.ok).map((x) => x.id);
          const rejected = results.filter((x) => !x.ok).map((x) => ({ id: x.id ?? null, t: 'say', reason: x.reason ?? x.error ?? 'rejected' }));
          return { ok: rejected.length === 0 && accepted.length > 0, split: true, parts: parts.length, accepted, rejected, results };
        }
      }
      this._receipt({
        aiId, intentId: intent?.id ?? null, t: intent?.t ?? intent?.type ?? intent?.action ?? null,
        status: 'failed', code: v.error.code, reason: v.error.message, at: now, source: 'manual',
      });
      return {
        ok: false, error: v.error.code, message: v.error.message, accepted: [],
        rejected: [{ id: intent?.id ?? null, t: intent?.t ?? intent?.type ?? intent?.action ?? null, reason: v.error.message }],
      };
    }
    const it = v.intent;
    if (!it.id) it.id = makeIntentId('manual', aiId, ++agent.intentCounter, stableHash({ t: it.t, data: it.data, at: now }));
    // 先做公开聊天脱敏，再做幂等比对：保证同一条消息重发时内容一致。
    if (it.t === 'say' && (!it.data.channel || it.data.channel === 'public')) {
      const board = agent.team ? this._boardFor(agent.team) : null;
      it.data.text = sanitizePublicText(it.data.text, board ? board.secrets(now) : []);
      it.data.channel = 'public';
    }
    const prior = agent.ledger.getByKey(it.id);
    if (prior) {
      const same = prior.t === it.t && stableStringify(prior.data ?? null) === stableStringify(it.data ?? null);
      if (!same) {
        return {
          ok: false, error: 'id_conflict', message: '意图 id 已存在但内容不同', id: it.id, accepted: [],
          rejected: [{ id: it.id, t: it.t, reason: 'id_conflict' }],
        };
      }
      const ok = prior.status === 'accepted' || prior.status === 'completed';
      return {
        ok, duplicate: true, id: it.id, status: prior.status,
        retryAt: prior.retryAt ?? null,
        accepted: ok ? [it.id] : [],
        rejected: prior.status === 'rejected' || prior.status === 'deferred' ? [{ id: it.id, t: it.t, reason: prior.reason ?? prior.status }] : [],
        receipt: this._lastReceipt(it.id),
      };
    }
    if (it.t === 'say') {
      const budget = agent.pacer.tryChat(now);
      if (!budget.allowed) {
        // 聊天预算是可恢复限流：保留 retryAt 供调用方排队重试，不当作永久失败。
        this._receipt({ aiId, intentId: it.id, t: it.t, status: 'deferred', code: 'chat_budget', retryAt: budget.retryAt, at: now, source: 'manual' });
        return {
          ok: false, deferred: true, status: 'deferred', error: 'chat_budget', message: '聊天预算不足，稍后重试',
          retryAt: budget.retryAt, id: it.id, accepted: [],
          rejected: [{ id: it.id, t: it.t, reason: 'chat_budget' }],
          receipt: this._lastReceipt(it.id),
        };
      }
    }
    if (!isIntentAllowedInPhase(it.t, this.world.phase)) {
      this._receipt({
        aiId, intentId: it.id, t: it.t, status: 'failed', code: 'phase_forbidden',
        reason: `阶段 ${this.world.phase} 不允许 ${it.t}`, at: now, source: 'manual',
      });
      return {
        ok: false, error: 'phase_forbidden', message: `阶段 ${this.world.phase} 不允许 ${it.t}`, id: it.id,
        accepted: [], rejected: [{ id: it.id, t: it.t, reason: 'phase_forbidden' }],
      };
    }
    if (!this.client.connected) {
      return {
        ok: false, error: 'offline', message: '模组未连接', id: it.id, accepted: [],
        rejected: [{ id: it.id, t: it.t, reason: 'offline' }],
      };
    }
    agent.ledger.record({
      key: it.id, intentId: it.id, t: it.t, data: it.data, status: 'sent', at: now, source: 'manual', phase: this.world.phase,
    });
    try {
      const resp = await this.client.intent(aiId, [it]);
      const verdict = this._interpretResponse(resp, it);
      if (verdict.status === 'accepted') {
        agent.ledger.update(it.id, { status: 'accepted', at: now });
        this._receipt({ aiId, intentId: it.id, t: it.t, status: 'accepted', at: now, source: 'manual' });
        this.stats.accepted++; agent.stats.accepted++; agent.stats.intentsSent++; this.stats.intentsSent++;
        return { ok: true, id: it.id, status: 'accepted', accepted: [it.id], rejected: [], receipt: this._lastReceipt(it.id) };
      }
      if (verdict.status === 'rejected') {
        const retryAt = verdict.retryAt ?? null;
        if (String(verdict.reason) === 'chat_budget' || retryAt != null) {
          agent.ledger.update(it.id, { status: 'deferred', reason: verdict.reason, retryAt, at: now });
          this._receipt({ aiId, intentId: it.id, t: it.t, status: 'deferred', code: 'chat_budget', reason: verdict.reason, retryAt, at: now, source: 'manual' });
          return {
            ok: false, deferred: true, status: 'deferred', error: 'chat_budget', reason: verdict.reason, retryAt,
            id: it.id, accepted: [], rejected: [{ id: it.id, t: it.t, reason: verdict.reason }],
          };
        }
        agent.ledger.update(it.id, { status: 'rejected', reason: verdict.reason, at: now });
        this._receipt({
          aiId, intentId: it.id, t: it.t, status: 'rejected', code: 'rejected', reason: verdict.reason,
          at: now, source: 'manual',
        });
        this.stats.rejected++; agent.stats.rejected++;
        return {
          ok: false, error: 'rejected', reason: verdict.reason, id: it.id, status: 'rejected', accepted: [],
          rejected: [{ id: it.id, t: it.t, reason: verdict.reason }],
        };
      }
      agent.ledger.update(it.id, { status: 'failed', reason: verdict.reason ?? 'no_ack', at: now });
      this._receipt({
        aiId, intentId: it.id, t: it.t, status: 'failed', code: 'no_ack',
        reason: verdict.reason ?? '模组未返回明确回执', at: now, source: 'manual',
      });
      return {
        ok: false, error: 'no_ack', reason: verdict.reason ?? '模组未返回明确回执', id: it.id, accepted: [],
        rejected: [{ id: it.id, t: it.t, reason: 'no_ack' }],
      };
    } catch (err) {
      this.client._markDisconnected(err);
      this.lastError = String(err?.message || err);
      agent.ledger.update(it.id, { status: 'failed', reason: this.lastError, at: now });
      this._receipt({
        aiId, intentId: it.id, t: it.t, status: 'failed', code: 'transport', reason: this.lastError,
        at: now, source: 'manual',
      });
      this.stats.failed++; agent.stats.failed++;
      return {
        ok: false, error: 'transport', message: this.lastError, id: it.id, accepted: [],
        rejected: [{ id: it.id, t: it.t, reason: this.lastError }],
      };
    }
  }

  async submitIntents(aiId, intents) {
    if (!Array.isArray(intents)) {
      return { ok: false, error: 'invalid_intents', message: 'intents 必须是数组', accepted: [], rejected: [], results: [] };
    }
    const results = [];
    for (const it of intents) results.push(await this.submitIntent(aiId, it));
    const accepted = results.filter((r) => r.ok).map((r) => r.id);
    const rejected = results.filter((r) => !r.ok).map((r) => ({
      id: r.id ?? null,
      t: r.rejected?.[0]?.t ?? null,
      reason: r.reason ?? r.message ?? r.error,
    }));
    return { ok: rejected.length === 0, accepted, rejected, results };
  }

  // ---- 计划条件用的变量 ----

  setFlags(aiId, flags = {}) {
    const agent = this.agents.get(aiId);
    if (!agent) return false;
    for (const [k, v] of Object.entries(flags || {})) {
      if (v === null || v === undefined) delete agent.flags[k];
      else agent.flags[k] = v;
    }
    return true;
  }

  setVars(aiId, vars = {}) {
    const agent = this.agents.get(aiId);
    if (!agent) return false;
    for (const [k, v] of Object.entries(vars || {})) {
      if (v === null || v === undefined) delete agent.vars[k];
      else agent.vars[k] = v;
    }
    return true;
  }

  // ---- 地图 ----

  loadMap(payload) {
    const grid = payload instanceof GridMap ? payload : GridMap.fromPayload(payload);
    if (!grid) return { ok: false, error: 'invalid_map' };
    this.map = grid;
    return { ok: true, width: grid.width, height: grid.height, cellSize: grid.cellSize };
  }

  async fetchMap() {
    try {
      const payload = await this.client.getMap();
      return this.loadMap(payload);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  // ---- 每局重置 ----

  _onRoundReset(now) {
    this.stats.roundResets++;
    this.world.eventLog.reset({ keepSeq: true });
    this._eventQueue.length = 0;
    for (const agent of this.agents.values()) {
      agent.scheduler.clear();
      agent.taskStates.clear();
      agent.currentTaskId = null;
      agent.completedKeys.clear();
      agent.clearedMissions.clear();
      agent.loopCooldowns.clear();
      agent.policy.observedPlayers = null;
      agent.witness.reset();
      agent.occupied = null;
      agent.ctx = agent.view = null;
      agent.failedKeys.clear();
      agent.ledger.reset();
      agent.machine.reset('lobby', now);
      agent.pacer.resetRound();
      agent.nextActionAt = 0;
      agent.moveTarget = null;
      agent.moveDeadline = null;
      agent.activeMoveIntentId = null;
      agent.activeMoveTaskId = null;
      agent.nextReplanAt = 0;
      agent.moveReplanCount = 0;
      agent.flags = {};
      agent.vars = {};
      agent.nav = null;
      agent.navAt = 0;
      agent.navError = null;
      agent.navUnsupported = false;
      agent.intentCounter = 0;
    }
    this.pending.clear();
    this.plans.clear();
    for (const board of this.boards.values()) board.reset();
    this.emit('roundReset', { now });
  }

  /** 手动每局重置（清空世界模型、账本、队列、计划与队伍面板）。 */
  resetRound(now = this.now()) {
    this.world.resetRound({ keepSeq: true, at: now });
    this._processedSeq = this.world.lastSeq;
    this._onRoundReset(now);
    return this;
  }

  // ---- 轮询与执行 ----

  _payloadHasEvents(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (Object.prototype.hasOwnProperty.call(payload, 'events')) return true;
    if (Array.isArray(payload.ais)) {
      for (const a of payload.ais) {
        if (a && Object.prototype.hasOwnProperty.call(a, 'events')) return true;
      }
    }
    return false;
  }

  async _catchUpEvents(now, since = this.world.lastSeq) {
    try {
      // 续传游标用“合并状态快照之前”的 seq，避免状态里更大的 seq 跳过尚未拉取的事件
      const payload = await this.client.getEvents(since);
      if (payload && payload.ok !== false) {
        const res = this.world.ingestEvents(payload, now);
        if (res.added.length) {
          this._eventQueue.push(...res.added);
          this.stats.events += res.added.length;
          this.emit('events', { added: res.added.length, now });
        }
        return res;
      }
      return null;
    } catch (err) {
      this.client._markDisconnected(err);
      this.stats.errors++;
      this.emit('error', { scope: 'events', error: err, now });
      return null;
    }
  }

  _processEvents(now) {
    const fresh = this._eventQueue.splice(0);
    if (!fresh.length) return;
    for (const event of fresh) {
      if (typeof event.seq === 'number' && event.seq > this._processedSeq) this._processedSeq = event.seq;
      this.emit('event', { event, now });
      // 模组执行结果（EvIntent: {id,t,ok,reason}）回填账本与回执：
      // accepted 只代表入队，执行成败以这条事件为准。
      const eventType = event.type ?? (typeof event.t === 'string' ? event.t : null);
      if (eventType === 'intent' && event.data?.id) {
        this._applyIntentResult(event.aiId, event.data, now);
        continue;
      }
      const type = eventType ?? event.data?.type ?? event.data?.kind ?? null;
      if (!type) continue;
      for (const agent of this.agents.values()) {
        if (!eventVisibleTo(event, { aiId: agent.aiId, team: agent.team })) continue;
        if (type === 'mission') {
          if (event.data?.kind === 'clear') agent.clearedMissions.add(Number(event.data.clearedType));
          if (event.data?.kind === 'state') agent.clearedMissions.clear();
        }
        const affected = agent.scheduler.notify({ type, tags: event.tags, urgency: event.urgency, aiId: agent.aiId, data: event.data });
        if (affected.length) this.emit('eventApplied', { aiId: agent.aiId, type, affected, now });
      }
    }
  }

  _applyIntentResult(aiId, data, now) {
    const id = data.id;
    let status = data.ok ? 'done' : 'failed';
    const reason = data.reason ?? null;
    const agent = this.agents.get(aiId);
    if (agent) {
      agent.ledger.update(id, { status, reason, at: now });
      if (agent.occupied?.id === id) {
        const task = agent.scheduler.get(agent.occupied.taskId);
        agent.occupied = null;
        if (task && data.ok) this._completeTask(agent, task, now);
        else if (task) this._failStep(agent, task, this._taskState(agent, task), now, {
          code: 'interaction_failed', reason: reason ?? '交互被中断', t: 'press', intentId: id,
        });
      }
      if (agent.activeMoveIntentId === id) {
        // 新 moveTo 取代旧移动时，旧回执不是任务失败；新步骤已经接管。
        if (!data.ok && /覆盖旧移动/.test(String(reason ?? ''))) {
          status = 'superseded';
          agent.activeMoveIntentId = null;
          agent.activeMoveTaskId = null;
          agent.ledger.update(id, { status, reason, at: now });
        } else if (!data.ok && /^blocked/.test(String(reason ?? '')) && this._nearMoveTarget(agent)) {
          // 仅接近到物理停滞半径内，不跳过原版交互提示校验；下一步 press 会由模组确认是否可交互。
          status = 'arrived_near';
          agent.activeMoveIntentId = null;
          agent.activeMoveTaskId = null;
          agent.moveTarget = null;
          agent.moveDeadline = null;
          agent.ledger.update(id, { status, reason, at: now });
        } else {
          const taskId = agent.activeMoveTaskId;
          agent.activeMoveIntentId = null;
          agent.activeMoveTaskId = null;
          agent.moveTarget = null;
          agent.moveDeadline = null;
          if (!data.ok) {
            const task = taskId ? agent.scheduler.get(taskId) : null;
            if (task && agent.currentTaskId === task.id) {
              const st = this._taskState(agent, task);
              this._failStep(agent, task, st, now, {
                code: 'move_failed',
                reason: reason ?? '模组执行移动失败',
                t: 'moveTo',
                intentId: id,
              });
            }
          }
        }
      }
    }
    this.pending.delete(id);
    for (let i = this.receipts.length - 1; i >= 0; i--) {
      if (this.receipts[i].intentId !== id) continue;
      this.receipts[i] = { ...this.receipts[i], status, reason, at: now };
      this.emit('receipt', this.receipts[i]);
      break;
    }
  }

  _nearMoveTarget(agent) {
    const target = agent?.moveTarget;
    const pos = agent?.view?.self?.pos;
    if (!target || !pos) return false;
    const dx = Number(pos.x) - Number(target.x);
    const dy = Number(pos.y) - Number(target.y);
    return Number.isFinite(dx) && Number.isFinite(dy)
      && Math.hypot(dx, dy) <= this.blockedArriveTolerance;
  }

  _makeCtx(agent, view, now) {
    return {
      aiId: agent.aiId,
      role: agent.role,
      team: agent.team,
      isBlack: agent.role !== 'white',
      phase: this.world.phase,
      phaseTime: view.phaseTime,
      now,
      view,
      self: view.self,
      players: view.players,
      clues: view.clues,
      objectives: Array.isArray(view.objectives) ? view.objectives : [],
      devices: Array.isArray(view.devices) ? view.devices : [],
      corpses: Array.isArray(view.corpses) ? view.corpses : [],
      trial: view.trial ?? null,
      // 模组下发的客户端门禁/预算与任务面板状态（策略层据此克制自动提案）
      gates: view.gates && typeof view.gates === 'object' ? view.gates : null,
      mission: view.mission && typeof view.mission === 'object' ? view.mission : null,
      nav: agent.nav ?? ((agent.navUnsupported || typeof this.client.getNav !== 'function') ? undefined : null),
      board: agent.team ? this._boardFor(agent.team) : null,
      teamMembers: view.team?.members ?? null,
      map: this.map,
      rng: agent.pacer.rng,
      pacer: agent.pacer,
      flags: agent.flags,
      vars: agent.vars,
      failedKeys: agent.failedKeys,
      completedKeys: agent.completedKeys,
      characterSpeed: agent.characterSpeed,
      autoReady: agent.autoReady,
      recentEvents: this.world.eventLog.since(Math.max(0, this.world.lastSeq - 30), agent.aiId, { team: agent.team }),
    };
  }

  _conditionCtx(agent, view, now) {
    return {
      phase: this.world.phase,
      view,
      self: view.self,
      players: view.players,
      clues: view.clues,
      flags: agent.flags,
      vars: agent.vars,
      role: agent.role,
      team: agent.team,
      events: this.world.eventLog.recentTypes(40, { aiId: agent.aiId, team: agent.team }),
    };
  }

  _switchPhase(agent, phase, now) {
    const prev = agent.machine.phase;
    if (prev === phase) return;
    let tr = agent.machine.transition(phase, { now });
    if (!tr.ok) tr = agent.machine.transition(phase, { now, force: true });
    agent.stats.phaseChanges++;
    // 阶段切换清理：调度器删除该阶段权重为 0 的任务（含移动/物理任务）
    const removed = agent.scheduler.setPhase(phase, now);
    for (const id of removed) {
      agent.taskStates.delete(id);
      if (agent.currentTaskId === id) agent.currentTaskId = null;
      this._cancelPendingForTask(agent.aiId, id, 'phase', now);
    }
    // LLM 计划：限定阶段且不匹配的取消；waiting_phase 的按需入队
    for (const rec of this.plans.values()) {
      if (rec.aiId !== agent.aiId) continue;
      if (rec.status === 'queued') {
        if (rec.phase && !rec.phase.includes(phase)) {
          const taskId = rec.taskId ?? `plan:${rec.id}`;
          agent.scheduler.remove(taskId);
          agent.taskStates.delete(taskId);
          if (agent.currentTaskId === taskId) agent.currentTaskId = null;
          this._cancelPendingForTask(agent.aiId, taskId, 'phase', now);
          rec.status = 'cancelled';
          rec.finishedAt = now;
          rec.error = { code: 'phase_cancelled', reason: `阶段切换为 ${phase}，计划限定阶段 ${rec.phase.join('/')}` };
        }
      } else if (rec.status === 'waiting_phase') {
        if ((!rec.phase || rec.phase.includes(phase)) && phase !== 'ended') this._enqueuePlan(agent, rec, now);
      }
    }
    agent.completedKeys.clear();
    if (phase === 'lobby' || phase === 'ended') agent.clearedMissions.clear();
    agent.failedKeys.clear();
    agent.loopCooldowns.clear();
    agent.occupied = null;
    agent.moveTarget = null;
    agent.moveDeadline = null;
    agent.activeMoveIntentId = null;
    agent.activeMoveTaskId = null;
    agent.nextReplanAt = 0;
    // 阶段切换后的反应延迟（人类不会瞬间切换注意力）
    agent.nextActionAt = Math.max(agent.nextActionAt, now + Math.min(agent.pacer.reactionDelay(now, { urgency: 0.3 }), 600));
    this.emit('phaseChanged', { aiId: agent.aiId, from: prev, to: phase, now });
  }

  /**
   * 把模组状态里的合法自我颜色同步成决策角色。AI 在选角时可能被抽成黑幕，
   * 生存期拿刀后才变成黑；白方开局注册时并不知道最终角色，不能固定写死。
   */
  _syncAgentRole(agent, role, now) {
    const team = role === 'white' ? null : 'black';
    if (agent.role === role && agent.team === team) return;
    agent.role = role;
    agent.team = team;
    agent.policy = new PolicyEngine({ role, team, options: agent.policyOptions || {} });
    agent.scheduler.clear();
    agent.taskStates.clear();
    agent.currentTaskId = null;
    agent.completedKeys.clear();
    agent.failedKeys.clear();
    for (const [key, pending] of [...this.pending]) {
      if (pending && pending.aiId === agent.aiId) this.pending.delete(key);
    }
    if (team) this._boardFor(team);
    this.emit('roleChanged', { aiId: agent.aiId, role, team, now });
  }

  _cancelPendingForTask(aiId, taskId, reason, now) {
    for (const [id, p] of [...this.pending]) {
      if (p.aiId !== aiId || p.taskId !== taskId) continue;
      this.pending.delete(id);
      const agent = this.agents.get(aiId);
      agent?.ledger.update(id, { status: 'cancelled', reason, at: now });
      this._receipt({ aiId, intentId: id, t: p.intent?.t ?? null, status: 'cancelled', reason, at: now, planId: p.planId ?? null, stepIndex: p.stepIndex });
    }
  }

  _taskState(agent, task) {
    let st = agent.taskStates.get(task.id);
    if (!st) {
      st = {
        stepIndex: 0, attempts: 0, activatedAt: null, chatReservedFor: null, lastIntentId: null, lastMove: null,
        lastMoveDistance: null, lastMoveProgressAt: 0,
      };
      agent.taskStates.set(task.id, st);
    }
    return st;
  }

  _intentId(agent, task, step, st) {
    if (task.meta?.missionRun != null) return makeIntentId(agent.aiId, task.id, task.meta.missionRun, step.id ?? st.stepIndex);
    if (step.id) return makeIntentId(agent.aiId, task.meta?.planId ?? task.id, step.id);
    return makeIntentId(agent.aiId, task.meta?.planId ?? task.id, st.stepIndex);
  }

  _enqueueProposal(agent, p, now) {
    if (!p || !Array.isArray(p.steps) || !p.steps.length) return;
    const key = p.key ?? p.id;
    if (!key) return;
    if ((agent.completedKeys.get(key) ?? 0) > now) return;
    if ((agent.failedKeys.get(key) ?? 0) > now) return;
    const id = `${agent.aiId}:policy:${p.id ?? key}`;
    if (agent.scheduler.has(id)) {
      const t = agent.scheduler.get(id);
      if (p.urgency != null && p.urgency > (t.urgency ?? 0)) t.urgency = p.urgency;
      return;
    }
    const autoTask = String(key).startsWith('autoTask:');
    for (const t of agent.scheduler.tasks.values()) {
      if (t.meta?.key === key) return;
      // 自动任务的过门方向取决于规划时的位置，旧路线不能排在当前任务之后执行。
      if (autoTask && t.source === 'policy' && String(t.meta?.key).startsWith('autoTask:')) return;
    }
    agent.scheduler.add({
      id,
      kind: p.kind,
      priority: p.priority,
      urgency: p.urgency ?? 0,
      tags: p.tags ?? [p.kind],
      phases: p.phases ?? null,
      interruptible: p.interruptible !== false,
      source: 'policy',
      steps: p.steps,
      meta: {
        key,
        objectiveId: p.objectiveId ?? null,
        missionType: p.missionType ?? null,
        missionRun: p.missionType ? ++agent.intentCounter : null,
        singleDevice: p.singleDevice,
        timing: p.timing,
        doorEdges: p.doorEdges,
        title: p.title ?? null,
        cooldownMs: p.cooldownMs,
        failureCooldownMs: p.failureCooldownMs,
      },
      createdAt: now,
    });
  }

  _loopingDoor(agent, task, ctx, now) {
    if (!task.meta.doorEdges?.length || !ctx.nav?.nodes || task.id !== agent.activeMoveTaskId) return null;
    const pos = toPos(ctx.self.pos);
    if (!pos || ctx.view.stale) return null;
    const state = this._taskState(agent, task);
    state.crossings ??= new Map();
    for (const edge of task.meta.doorEdges) {
      const a = ctx.nav.nodes.find(n => String(n.id) === edge.from);
      const b = ctx.nav.nodes.find(n => String(n.id) === edge.to);
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const size = dx * dx + dy * dy;
      if (!size) continue;
      const x = pos.x - a.x, y = pos.y - a.y;
      const along = (x * dx + y * dy) / size;
      const across = Math.abs(x * dy - y * dx) / size;
      const id = String(edge.targetId);
      if (across > 0.5 || along < -0.5 || along > 1.5) {
        state.crossings.delete(id);
        continue;
      }
      // 门中线附近的快照抖动不计为穿门。
      if (Math.abs(along - 0.5) < 0.12) continue;
      const side = along > 0.5;
      const record = state.crossings.get(id) ?? { side, times: [] };
      if (side !== record.side) {
        record.side = side;
        record.times = record.times.filter(t => now - t <= 8000);
        record.times.push(now);
        if (record.times.length >= 3) return id;
      }
      state.crossings.set(id, record);
    }
    return null;
  }

  async _refreshMissions(agent, ctx, now) {
    const panel = ctx.mission;
    const progress = panel?.progressMissionTypes ?? panel?.progressTypes ?? panel?.ProgressMissionTypes;
    const active = Array.isArray(progress) ? new Set(progress.map(Number)) : null;
    if (active) {
      for (const type of agent.clearedMissions) {
        if (!active.has(type)) agent.clearedMissions.delete(type);
      }
    }
    // 清除消息可早于下一次面板刷新，缺失面板本身不能证明任务已结束。
    const expired = type => agent.clearedMissions.has(type) || (active && !active.has(type));
    ctx.clearedMissions = agent.clearedMissions;
    ctx.loopCooldowns = agent.loopCooldowns;
    for (const task of agent.scheduler.tasks.values()) {
      const type = task.meta?.missionType;
      if (task.source !== 'policy' || !type) continue;
      const device = task.meta.singleDevice;
      const unavailable = device && !ctx.view.stale && agent.policy.deviceUnavailable(ctx, type, device);
      const door = !expired(type) && !unavailable ? this._loopingDoor(agent, task, ctx, now) : null;
      if (!expired(type) && !unavailable && !door) {
        ctx.autoTasks = false;
        continue;
      }
      const reason = door ? `反复穿过门 ${door}` : unavailable ? '设备交互条件已失效' : '任务已不在进行中';
      if (door) {
        agent.loopCooldowns.set(`autoTask:${type}:${device}`, now + 8000);
        agent.navAt = 0;
      }
      agent.scheduler.remove(task.id);
      agent.taskStates.delete(task.id);
      this._cancelPendingForTask(agent.aiId, task.id, reason, now);
      if (agent.currentTaskId === task.id) {
        agent.currentTaskId = null;
        const moving = agent.activeMoveTaskId === task.id || agent.occupied?.taskId === task.id;
        if (agent.occupied?.taskId === task.id) agent.occupied = null;
        agent.moveTarget = agent.moveDeadline = null;
        agent.activeMoveIntentId = agent.activeMoveTaskId = null;
        if (moving && ctx.self.alive !== false) {
          // 旧路线的预计到达时间已失效，保留动作节奏限制。
          agent.nextActionAt = Math.max(now, agent.pacer.readyAt(behaviorForIntent('moveTo')));
          const result = await this.submitIntent(agent.aiId, { t: 'stop', data: {} });
          if (!result.ok) this._noteError('mission.stop', new Error(result.message ?? '停止移动失败'), agent.aiId);
        }
      }
      this.emit('missionInvalidated', { aiId: agent.aiId, taskId: task.id, missionType: type, reason, now });
    }
  }

  async _tickAgent(agent, view, now) {
    if (agent.paused || this.paused) return;
    const phase = this.world.phase;
    if (agent.machine.phase !== phase) this._switchPhase(agent, phase, now);
    if (!view || !view.self) return;
    if (phase === 'ended') return;
    if ((phase === 'survive' || phase === 'detective') &&
        now >= agent.navAt && typeof this.client.getNav === 'function') {
      agent.navAt = now + this.navRefreshMs;
      try {
        const nav = await this.client.getNav(agent.aiId);
        if (nav && nav.ok !== false) {
          agent.nav = nav;
          agent.navError = null;
        } else {
          agent.navError = nav?.error ?? 'nav_unavailable';
        }
      } catch (err) {
        agent.navError = String(err?.message || err);
        if (err?.status === 404) agent.navUnsupported = true;
      }
    }
    agent.stats.ticks++;
    const ctx = this._makeCtx(agent, view, now);
    await this._refreshMissions(agent, ctx, now);
    agent.ctx = ctx;
    if (agent.occupied) {
      const { id, taskId, deadline } = agent.occupied;
      const task = agent.scheduler.get(taskId);
      if (task && now < deadline && view.self.alive !== false) return;
      agent.occupied = null;
      if (task) this._failStep(agent, task, this._taskState(agent, task), now, {
        code: 'interaction_unconfirmed', reason: '交互中断或未收到执行回执', t: 'press', intentId: id,
      });
    }
    // 1) 队伍协作（黑方）
    if (agent.team) {
      try { agent.policy.syncBoard(ctx); } catch (err) { this._noteError('syncBoard', err, agent.aiId); }
    }
    // 2) 个人策略规划 → 提案入队
    let proposals = [];
    try { proposals = agent.policy.plan(ctx) || []; } catch (err) { this._noteError('policy.plan', err, agent.aiId); }
    for (const original of proposals) {
      let p = original;
      if (p && !p.navRouted && Array.isArray(p.steps) && p.steps.some((s) => s?.t === 'moveTo')) {
        const steps = routeLeadingMoveSteps(p.steps, {
          self: view.self,
          role: agent.role,
          phase,
          nav: ctx.nav,
          mode: agent.policyOptions?.taskNavMode ?? 'fastest',
        });
        if (!steps) continue;
        p = { ...p, steps };
      }
      this._enqueueProposal(agent, p, now);
    }
    // 3) 死亡后清理物理任务
    if (view.self.alive === false) {
      const removed = agent.scheduler.clearWhere((t) => PHYSICAL_KINDS.includes(t.kind));
      for (const id of removed) {
        agent.taskStates.delete(id);
        this._cancelPendingForTask(agent.aiId, id, 'dead', now);
      }
      if (removed.includes(agent.currentTaskId)) agent.currentTaskId = null;
      if (view.self.alive === false) {
        agent.moveTarget = null;
        agent.moveDeadline = null;
        agent.activeMoveIntentId = null;
        agent.activeMoveTaskId = null;
      }
    }
    agent.scheduler.prune(now);
    // 4) 抢占式选择
    const { task, preemptedId } = agent.scheduler.selectNext({ phase, now, currentId: agent.currentTaskId });
    if (task && task.id !== agent.currentTaskId) {
      if (agent.currentTaskId && preemptedId) {
        agent.stats.preemptions++;
        this.stats.preemptions++;
        this.emit('preempted', { aiId: agent.aiId, from: preemptedId, to: task.id, now });
      }
      agent.currentTaskId = task.id;
      agent.scheduler.setCurrent(task.id);
      const st = this._taskState(agent, task);
      // 切换任务：先清掉上一个任务的移动目标；被抢占后恢复的任务按自身记录恢复移动目标
      agent.moveTarget = null;
      agent.moveDeadline = null;
      agent.activeMoveIntentId = null;
      agent.activeMoveTaskId = null;
      if (st.stepIndex > 0 && st.lastMove) {
        agent.moveTarget = { ...st.lastMove };
        agent.moveDeadline = now + Math.max(this.moveTimeoutMs, 5000);
        agent.nextReplanAt = now + this.moveReplanMs;
      }
      st.activatedAt = now;
      // 新任务/抢占后的决策反应延迟（紧迫任务缩短）
      agent.nextActionAt = Math.max(agent.nextActionAt, now + agent.pacer.reactionDelay(now, { urgency: task.urgency ?? 0 }));
    } else if (task) {
      agent.scheduler.setCurrent(task.id);
    } else {
      agent.currentTaskId = null;
      agent.scheduler.setCurrent(null);
      return;
    }
    // 5) 执行当前任务的一步
    await this._executeTask(agent, task, view, now);
  }

  async _executeTask(agent, task, view, now) {
    if (!this.client.connected) return;
    if (now < agent.nextActionAt) return;
    const st = this._taskState(agent, task);
    const steps = task.steps || [];
    if (st.stepIndex >= steps.length) {
      this._completeTask(agent, task, now);
      return;
    }
    const step = steps[st.stepIndex];
    if (!step || typeof step !== 'object' || typeof step.t !== 'string') {
      this._failStep(agent, task, st, now, { code: 'invalid_step', reason: '步骤缺少动作', t: step?.t ?? null, intentId: null });
      return;
    }
    if (step.if !== undefined && !evaluateCondition(step.if, this._conditionCtx(agent, view, now))) {
      // 前置条件不满足：跳过该步（不发送任何意图）
      st.stepIndex++;
      if (st.stepIndex >= steps.length) this._completeTask(agent, task, now);
      return;
    }
    if (!isIntentAllowedInPhase(step.t, this.world.phase)) {
      this._receipt({
        aiId: agent.aiId, t: step.t, status: 'skipped', reason: 'phase', at: now,
        planId: task.meta?.planId ?? null, stepIndex: st.stepIndex,
      });
      agent.stats.skipped++;
      st.stepIndex++;
      if (st.stepIndex >= steps.length) this._completeTask(agent, task, now);
      return;
    }
    // 到达判定：上一条 moveTo 还没走到位时，不发送依赖位置的后续步骤；
    // 由模组限速移动，中间层按节拍检查并定期重发连续移动目标（重新规划）。
    const GATE_EXEMPT = new Set(['say', 'vote', 'proposition', 'wait', 'emote', 'stop']);
    if (agent.moveTarget && !GATE_EXEMPT.has(step.t)) {
      const selfPos = view.self?.pos ?? null;
      const dx = selfPos ? selfPos.x - agent.moveTarget.x : 0;
      const dy = selfPos ? selfPos.y - agent.moveTarget.y : 0;
      const d = selfPos ? Math.hypot(dx, dy) : Infinity;
      if (d <= this.interactRange) {
        agent.moveTarget = null;
        agent.moveDeadline = null;
        st.lastMoveDistance = null;
      } else {
        if (agent.moveDeadline != null && now > agent.moveDeadline) {
          const target = agent.moveTarget;
          agent.moveTarget = null;
          agent.moveDeadline = null;
          agent.activeMoveIntentId = null;
          agent.activeMoveTaskId = null;
          this._failStep(agent, task, st, now, {
            code: 'move_timeout', reason: `未能在限定时间内到达 (${target.x}, ${target.y})`, t: 'moveTo', intentId: null,
          });
          return;
        }
        const speed = Number(view.self?.speed) > 0 ? Number(view.self.speed) : agent.characterSpeed;
        const eta = Math.max(100, Math.ceil(((d / Math.max(0.1, speed)) * 1000) / 100) * 100);
        agent.nextActionAt = now + Math.min(eta, this.moveReplanMs);
        if (st.lastMoveDistance == null || d < st.lastMoveDistance - 2) {
          st.lastMoveDistance = d;
          st.lastMoveProgressAt = now;
        }
        const stalledFor = now - (st.lastMoveProgressAt || now);
        if (now >= (agent.nextReplanAt ?? 0) && stalledFor >= this.moveReplanMs) {
          agent.nextReplanAt = now + this.moveReplanMs;
          await this._replanMove(agent, task, st, now);
        }
        return;
      }
    }
    if (step.t === 'wait') {
      const ms = Math.min(60000, Math.max(0, Number(step.data?.ms) || 0));
      st.stepIndex++;
      agent.nextActionAt = now + ms;
      if (st.stepIndex >= steps.length) this._completeTask(agent, task, now);
      return;
    }
    if (step.t === 'say') {
      if (st.chatReservedFor !== st.stepIndex) {
        const budget = agent.pacer.tryChat(now);
        if (!budget.allowed) {
          agent.nextActionAt = budget.retryAt ?? (now + 200);
          this.emit('chatThrottled', { aiId: agent.aiId, retryAt: budget.retryAt, now });
          return;
        }
        st.chatReservedFor = st.stepIndex;
      }
      const data = { ...step.data };
      if (!data.channel || data.channel === 'public') {
        const board = agent.team ? this.boards.get(agent.team) : null;
        const secrets = board ? board.secrets(now) : [];
        data.text = sanitizePublicText(data.text, secrets);
        data.channel = 'public';
      }
      // 脱敏后的文本固定下来，重试时内容一致
      step.data = data;
    }
    const intentId = this._intentId(agent, task, step, st);
    const intent = { t: step.t, data: step.data ?? {}, id: intentId };
    if (step.expect !== undefined) intent.expect = step.expect;
    if (step.if !== undefined) intent.if = step.if;
    const v = validateIntent(intent, { maxTextLength: this.maxChatText });
    if (!v.ok) {
      this._failStep(agent, task, st, now, { code: v.error.code, reason: v.error.message, t: step.t, intentId });
      return;
    }
    const existing = agent.ledger.getByKey(intentId);
    if (existing && (existing.status === 'accepted' || existing.status === 'completed')) {
      st.stepIndex++;
      if (st.stepIndex >= steps.length) this._completeTask(agent, task, now);
      return;
    }
    const pending = this.pending.get(intentId);
    if (pending && pending.inFlight) return;
    await this._sendIntent(agent, task, st, v.intent, now);
  }

  async _sendIntent(agent, task, st, intent, now) {
    const id = intent.id;
    const prev = this.pending.get(id);
    const rec = prev || {
      aiId: agent.aiId, taskId: task.id, stepIndex: st.stepIndex, intent,
      attempts: 0, firstSentAt: now, lastAttemptAt: now, inFlight: false, planId: task.meta?.planId ?? null,
    };
    rec.inFlight = true;
    rec.attempts++;
    rec.lastAttemptAt = now;
    this.pending.set(id, rec);
    st.attempts = rec.attempts;
    agent.ledger.record({
      key: id, intentId: id, t: intent.t, data: intent.data, status: 'sent', at: now,
      planId: rec.planId, stepIndex: st.stepIndex, phase: this.world.phase, taskId: task.id,
    });
    try {
      const resp = await this.client.intent(agent.aiId, [intent]);
      rec.inFlight = false;
      if (this.pending.get(id) !== rec) return; // 已被取消（阶段切换/注销）
      const verdict = this._interpretResponse(resp, intent);
      if (verdict.status === 'accepted') {
        this.pending.delete(id);
        this._acceptStep(agent, task, st, intent, now);
      } else if (verdict.status === 'rejected') {
        const retryAt = Number(verdict.retryAt);
        if (Number.isFinite(retryAt) && retryAt > now) {
          // 可恢复限流：保留 pending，按 retryAt 延后重试，不判步骤失败。
          rec.inFlight = false;
          agent.ledger.update(id, { status: 'deferred', reason: verdict.reason, retryAt, at: now });
          this._receipt({ aiId: agent.aiId, intentId: id, t: intent.t, status: 'deferred', code: 'chat_budget', reason: verdict.reason, retryAt, at: now, taskId: task.id });
          agent.nextActionAt = Math.max(agent.nextActionAt || 0, retryAt);
        } else {
          this.pending.delete(id);
          this._failStep(agent, task, st, now, { code: 'rejected', reason: verdict.reason, t: intent.t, intentId: id });
        }
      } else if (rec.attempts >= this.maxPendingAttempts) {
        // 超时重试仍无明确回执：判失败并留下回执
        this.pending.delete(id);
        this._failStep(agent, task, st, now, {
          code: 'no_ack', reason: verdict.reason ?? '模组未返回明确回执', t: intent.t, intentId: id,
        });
      } else {
        agent.nextActionAt = now + this.retryDelayMs;
      }
    } catch (err) {
      rec.inFlight = false;
      this.client._markDisconnected(err);
      this.lastError = String(err?.message || err);
      this.stats.errors++;
      // 网络错误：不计入“无回执”重试上限；断线期间保持待发，重连后用同一 id 重发
      rec.attempts = Math.max(0, rec.attempts - 1);
      agent.ledger.update(id, { status: 'sent', lastError: this.lastError, at: now });
      this.emit('error', { scope: 'intent', aiId: agent.aiId, error: err, intentId: id, now });
      agent.nextActionAt = now + this.retryDelayMs;
    }
  }

  /** 重新规划：仍在路上时按节拍重发连续移动目标（新意图 id，不推进步骤）。 */
  async _replanMove(agent, task, st, now) {
    if (!this.client.connected || !agent.moveTarget) return;
    const rid = makeIntentId(agent.aiId, task.meta?.planId ?? task.id, `mv${st.stepIndex}`, ++agent.moveReplanCount);
    const v = validateIntent({ t: 'moveTo', data: { x: agent.moveTarget.x, y: agent.moveTarget.y, waypoint: true }, id: rid });
    if (!v.ok) return;
    try {
      const resp = await this.client.intent(agent.aiId, [v.intent]);
      const verdict = this._interpretResponse(resp, v.intent);
      const status = verdict.status === 'accepted' ? 'accepted' : (verdict.status === 'rejected' ? 'rejected' : 'failed');
      agent.ledger.record({
        key: rid, intentId: rid, t: 'moveTo', data: v.intent.data, status, at: now,
        planId: task.meta?.planId ?? null, stepIndex: st.stepIndex, phase: this.world.phase, taskId: task.id, replan: true,
      });
      if (verdict.status === 'accepted') {
        agent.activeMoveIntentId = rid;
        agent.activeMoveTaskId = task.id;
        this._receipt({
          aiId: agent.aiId, intentId: rid, t: 'moveTo', status: 'accepted', at: now,
          planId: task.meta?.planId ?? null, stepIndex: st.stepIndex, replan: true,
        });
        agent.stats.intentsSent++;
        this.stats.intentsSent++;
        agent.stats.accepted++;
        this.stats.accepted++;
      }
    } catch (err) {
      this.client._markDisconnected(err);
      this.lastError = String(err?.message || err);
      this.stats.errors++;
      this.emit('error', { scope: 'intent', aiId: agent.aiId, error: err, intentId: rid, now });
    }
  }

  _acceptStep(agent, task, st, intent, now) {
    const id = intent.id;
    agent.ledger.update(id, { status: 'accepted', at: now });
    agent.stats.accepted++;
    this.stats.accepted++;
    agent.stats.intentsSent++;
    this.stats.intentsSent++;
    this._receipt({
      aiId: agent.aiId, intentId: id, t: intent.t, status: 'accepted', at: now,
      planId: task.meta?.planId ?? null, stepIndex: st.stepIndex,
    });
    // 黑方投票：记录首票，供二次投票“双黑顺投”跟随
    if (intent.t === 'vote' && agent.team) {
      const board = this._boardFor(agent.team);
      board.post({
        key: `vote:cast:${agent.aiId}`, kind: 'voteCast',
        value: { aiId: agent.aiId, ...intent.data, at: now }, author: agent.aiId, ttlMs: 180000, now,
      });
      if (!board.get('vote:first', now)) {
        board.post({
          key: 'vote:first', kind: 'voteFirst',
          value: { aiId: agent.aiId, ...intent.data, at: now }, author: agent.aiId, ttlMs: 180000, now,
        });
      }
    }
    st.stepIndex++;
    // noteAction 返回的是绝对时间（now + 延迟 + 冷却）
    agent.nextActionAt = agent.pacer.noteAction(behaviorForIntent(intent.t), now);
    // 记录移动目标与到达期限：后续依赖位置的步骤要等到达后再发
    if (intent.t === 'moveTo') {
      const target = toPos(intent.data);
      if (target) {
        agent.activeMoveIntentId = id;
        agent.activeMoveTaskId = task.id;
        agent.moveTarget = target;
        st.lastMove = { ...target };
        const selfPos = agent.view?.self?.pos ?? null;
        const d = selfPos ? Math.hypot(selfPos.x - target.x, selfPos.y - target.y) : 0;
        const speed = Number(agent.view?.self?.speed) > 0 ? Number(agent.view.self.speed) : agent.characterSpeed;
        const eta = (d / Math.max(0.1, speed)) * 1000;
        agent.moveDeadline = now + Math.max(this.moveTimeoutMs, eta * 2 + 2000);
        agent.nextReplanAt = now + this.moveReplanMs;
        st.lastMoveDistance = d;
        st.lastMoveProgressAt = now;
      }
    } else {
      st.lastMove = null;
      if (intent.t === 'stop') {
        agent.activeMoveIntentId = null;
        agent.activeMoveTaskId = null;
        agent.moveTarget = null;
        agent.moveDeadline = null;
      }
    }
    if (st.stepIndex >= (task.steps?.length ?? 0)) {
      if (intent.t === 'press' && task.meta?.timing?.occupiedSeconds > 0) {
        // 受理只表示入队，超出摩斯机最长操作时间后仍留出回执窗口。
        agent.occupied = { id, taskId: task.id, deadline: now + 20000 };
      } else this._completeTask(agent, task, now);
    }
  }

  _completeTask(agent, task, now) {
    agent.scheduler.remove(task.id);
    agent.taskStates.delete(task.id);
    if (agent.currentTaskId === task.id) agent.currentTaskId = null;
    agent.moveTarget = null;
    agent.moveDeadline = null;
    agent.activeMoveIntentId = null;
    agent.activeMoveTaskId = null;
    agent.stats.tasksDone++;
    const key = task.meta?.key ?? null;
    const cooldown = Number.isFinite(task.meta?.cooldownMs)
      ? task.meta.cooldownMs
      : (COMPLETION_COOLDOWN[task.kind] ?? COMPLETION_COOLDOWN.default);
    if (key != null) agent.completedKeys.set(key, now + Math.max(0, cooldown));
    if (task.meta?.planId) {
      const rec = this.plans.get(task.meta.planId);
      if (rec) {
        rec.status = 'done';
        rec.finishedAt = now;
        rec.error = null;
      }
      agent.stats.plansDone++;
    }
    agent.ledger.markTarget(key ?? task.id, {
      status: 'done', value: { kind: task.kind, steps: (task.steps || []).length }, at: now,
    });
    this.emit('taskCompleted', {
      aiId: agent.aiId, taskId: task.id, kind: task.kind, key,
      planId: task.meta?.planId ?? null, now,
    });
  }

  _failStep(agent, task, st, now, { code, reason, t, intentId }) {
    if (intentId) this.pending.delete(intentId);
    const status = code === 'rejected' ? 'rejected' : 'failed';
    if (intentId) agent.ledger.update(intentId, { status, reason, code, at: now });
    if (status === 'rejected') { agent.stats.rejected++; this.stats.rejected++; }
    else { agent.stats.failed++; this.stats.failed++; }
    this._receipt({
      aiId: agent.aiId, intentId: intentId ?? null, t: t ?? null, status, code: code ?? null,
      reason: reason ?? null, at: now, planId: task.meta?.planId ?? null, stepIndex: st.stepIndex,
    });
    agent.scheduler.remove(task.id);
    agent.taskStates.delete(task.id);
    if (agent.currentTaskId === task.id) agent.currentTaskId = null;
    agent.moveTarget = null;
    agent.moveDeadline = null;
    agent.activeMoveIntentId = null;
    agent.activeMoveTaskId = null;
    const key = task.meta?.key ?? null;
    if (key != null) {
      const cd = Number.isFinite(task.meta?.failureCooldownMs) ? task.meta.failureCooldownMs : 5000;
      agent.failedKeys.set(key, now + cd);
    }
    if (task.meta?.planId) {
      const rec = this.plans.get(task.meta.planId);
      if (rec) {
        rec.status = 'failed';
        rec.finishedAt = now;
        rec.error = { code, reason, t: t ?? null, stepIndex: st.stepIndex, intentId: intentId ?? null };
      }
    }
    this.emit('intentRejected', {
      aiId: agent.aiId, taskId: task.id, intentId: intentId ?? null, code, reason, t,
      planId: task.meta?.planId ?? null, now,
    });
  }

  _noteError(scope, err, aiId = null) {
    this.stats.errors++;
    this.lastError = String(err?.message || err);
    this.emit('error', { scope, aiId, error: err, now: this.now() });
  }

  async _doTick(now) {
    this.stats.ticks++;
    const wasConnected = this.client.connected;
    const eventSince = this.world.lastSeq;
    let payload = null;
    try {
      payload = await this.client.getState(eventSince);
      if (!payload || typeof payload !== 'object') throw new ClientError('状态响应为空', { code: 'empty_state' });
      if (payload.ok === false) throw new ClientError(String(payload.error ?? '状态返回 ok=false'), { code: 'state_rejected' });
      const res = this.world.ingestState(payload, now);
      if (!res.ok) throw new ClientError(String(res.error ?? '状态解析失败'), { code: 'state_invalid' });
      this.stats.states++;
      if (res.reset) this._onRoundReset(now);
      if (res.events && res.events.added && res.events.added.length) {
        this._eventQueue.push(...res.events.added);
        this.stats.events += res.events.added.length;
      }
      // 只有“曾经成功连上过”之后的再次连上才算重连（首次连接不补拉事件）
      const reconnected = !wasConnected && this.client.connected && this._everPolled;
      this._everPolled = true;
      if (reconnected) {
        this.stats.reconnects++;
        this.emit('reconnected', { since: eventSince, now });
        await this._catchUpEvents(now, eventSince);
      }
      if (!this._payloadHasEvents(payload)) await this._catchUpEvents(now, eventSince);
    } catch (err) {
      this.client._markDisconnected(err);
      this.lastError = String(err?.message || err);
      this.stats.errors++;
      this.emit('error', { scope: 'poll', error: err, now });
      return { ok: false, error: this.lastError, now };
    }
    // 新事件 → 抬高对应任务紧急度
    this._processEvents(now);
    // 逐 AI 执行
    for (const agent of [...this.agents.values()]) {
      try {
        const view = this.world.getView(agent.aiId, now, { team: agent.team, role: agent.role });
        agent.view = view;
        const witness = agent.witness.observe(view, now);
        if (view) view.witness = witness;
        const color = String(view?.self?.color ?? '').toLowerCase();
        if (color === 'dark') this._syncAgentRole(agent, 'mastermind', now);
        else if (color === 'black') this._syncAgentRole(agent, 'black', now);
        else if (color === 'white') this._syncAgentRole(agent, 'white', now);
        if (agent.machine.phase !== this.world.phase) this._switchPhase(agent, this.world.phase, now);
        await this._tickAgent(agent, view, now);
      } catch (err) {
        this._noteError('agent', err, agent.aiId);
      }
    }
    this.world.prune(now);
    this.lastTickAt = now;
    return { ok: true, phase: this.world.phase, seq: this.world.seq, now };
  }

  /** 推进一次：轮询状态/事件 → 处理事件 → 逐 AI 调度执行。可显式传入假时钟 now。 */
  async tick(now = this.now()) {
    if (this._ticking) {
      this._tickQueued = true;
      return this._ticking;
    }
    this._ticking = this._doTick(now).finally(() => {
      this._ticking = null;
      if (this._tickQueued) {
        this._tickQueued = false;
        this.tick(this.now()).catch((err) => this._noteError('tick', err));
      }
    });
    return this._ticking;
  }

  // ---- 快照 ----

  getSnapshot() {
    const now = this.now();
    return {
      running: this.running,
      paused: this.paused,
      phase: this.world.phase,
      phaseTime: this.world.phaseTime,
      seq: this.world.seq,
      version: this.world.version,
      roundId: this.world.roundId,
      tickIntervalMs: this.tickIntervalMs,
      lastTickAt: this.lastTickAt,
      lastError: this.lastError,
      client: typeof this.client.health === 'function' ? this.client.health() : { connected: this.client.connected },
      world: this.world.snapshot(now),
      ais: [...this.agents.values()].map((a) => ({
        aiId: a.aiId,
        name: a.name,
        role: a.role,
        team: a.team,
        characterId: a.characterId,
        seed: a.seed,
        paused: a.paused,
        phase: a.machine.phase,
        phaseElapsed: a.machine.elapsed(now),
        currentTaskId: a.currentTaskId,
        nextActionAt: a.nextActionAt,
        nav: a.nav ? {
          ok: a.nav.ok !== false,
          nodes: Array.isArray(a.nav.nodes) ? a.nav.nodes.length : 0,
          edges: Array.isArray(a.nav.edges) ? a.nav.edges.length : 0,
          error: a.navError ?? null,
        } : null,
        scheduler: a.scheduler.snapshot({ phase: this.world.phase, now }),
        ledger: a.ledger.toJSON(now),
        view: a.view,
        policy: a.policy.describe ? a.policy.describe() : null,
        stats: { ...a.stats },
        pacer: a.pacer.snapshot(),
      })),
      plans: [...this.plans.values()].map((p) => ({
        id: p.id, aiId: p.aiId, status: p.status, priority: p.priority, phase: p.phase,
        taskId: p.taskId, steps: p.steps.length, createdAt: p.createdAt, finishedAt: p.finishedAt, error: p.error,
      })),
      pending: [...this.pending.values()].map((p) => ({
        intentId: p.intent?.id ?? null, aiId: p.aiId, taskId: p.taskId, attempts: p.attempts, inFlight: p.inFlight,
      })),
      receipts: this.receipts.slice(-50).map((r) => ({ ...r })),
      stats: { ...this.stats },
    };
  }
}

export function createRuntime(options = {}) {
  return new AiRuntime(options);
}

export default {
  AiRuntime,
  createRuntime,
  ModClient,
  HumanPacer,
  Rng,
  PriorityScheduler,
  PolicyEngine,
  WorldStore,
  EventLog,
  Ledger,
  AiStateMachine,
  TeamBoard,
  GridMap,
  compilePlan,
  validateIntent,
};
