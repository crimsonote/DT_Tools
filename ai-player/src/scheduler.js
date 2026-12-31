// 作用：按“紧急度 × 阶段权重”做抢占式优先级调度与事件加急；不执行意图，不依赖游戏。
// 优先级调度器（ai-player）
// “紧急度 × 阶段权重”的抢占式优先级队列：
// - 每个任务有基础优先级 priority、紧急度 urgency(0..1)、阶段权重表；
// - 有效优先级 = (priority + urgency × urgencyScale) × 阶段权重；
// - 新事件经 notify() 抬高对应任务的 urgency，从而抢占当前任务；
// - 阶段切换时清理该阶段权重为 0 的任务（会议阶段自动清掉移动/物理任务）。

import { normalizePhase } from './protocol.js';

export const PHASE_LIST = Object.freeze(['lobby', 'survive', 'detective', 'trial', 'ended']);

/** 各类任务在五个阶段的权重；0 表示该阶段不允许执行。 */
export const KIND_PHASE_WEIGHTS = Object.freeze({
  pick: { lobby: 1, survive: 0, detective: 0, trial: 0, ended: 0 },
  ready: { lobby: 1, survive: 0, detective: 0, trial: 0, ended: 0 },
  move: { lobby: 0.3, survive: 1, detective: 1, trial: 0, ended: 0 },
  interact: { lobby: 0.2, survive: 1, detective: 1, trial: 0, ended: 0 },
  repair: { lobby: 0, survive: 1, detective: 0.6, trial: 0, ended: 0 },
  report: { lobby: 0, survive: 1, detective: 0.9, trial: 0, ended: 0 },
  investigate: { lobby: 0, survive: 0.8, detective: 1, trial: 0, ended: 0 },
  discover: { lobby: 0, survive: 1, detective: 0.8, trial: 0, ended: 0 },
  corpse: { lobby: 0, survive: 1, detective: 0.8, trial: 0, ended: 0 },
  evidence: { lobby: 0, survive: 0.8, detective: 1, trial: 0, ended: 0 },
  attack: { lobby: 0, survive: 1, detective: 0.8, trial: 0, ended: 0 },
  skill: { lobby: 0, survive: 1, detective: 0.8, trial: 0, ended: 0 },
  sabotage: { lobby: 0, survive: 1, detective: 0.8, trial: 0, ended: 0 },
  flee: { lobby: 0, survive: 1, detective: 1, trial: 0, ended: 0 },
  chat: { lobby: 0.6, survive: 0.6, detective: 0.6, trial: 1, ended: 0 },
  vote: { lobby: 0, survive: 0, detective: 0, trial: 1, ended: 0 },
  proposition: { lobby: 0, survive: 0, detective: 0, trial: 1, ended: 0 },
  photo: { lobby: 0, survive: 0.5, detective: 1, trial: 0.8, ended: 0 },
  team: { lobby: 0.1, survive: 1, detective: 1, trial: 0.5, ended: 0 },
  plan: { lobby: 0.5, survive: 1, detective: 1, trial: 0.8, ended: 0 },
  wait: { lobby: 1, survive: 1, detective: 1, trial: 1, ended: 0 },
  custom: { lobby: 0.5, survive: 0.5, detective: 0.5, trial: 0.5, ended: 0 },
});

export const DEFAULT_PRIORITIES = Object.freeze({
  flee: 95,
  report: 90,
  attack: 80,
  sabotage: 75,
  corpse: 70,
  repair: 65,
  skill: 60,
  discover: 60,
  evidence: 55,
  investigate: 55,
  vote: 55,
  plan: 50,
  team: 45,
  proposition: 45,
  photo: 40,
  interact: 40,
  pick: 35,
  ready: 30,
  custom: 30,
  chat: 25,
  move: 25,
  wait: 5,
});

/** 事件 → 受影响的任务标签 / 紧急度。notify(event) 据此抬高 urgency。 */
export const EVENT_RULES = Object.freeze({
  corpseFound: { tags: ['corpse', 'report', 'investigate', 'discover'], urgency: 1 },
  bodyFound: { tags: ['corpse', 'report', 'investigate', 'discover'], urgency: 1 },
  killWindow: { tags: ['attack', 'skill'], urgency: 0.95 },
  dangerNear: { tags: ['flee', 'evade'], urgency: 1 },
  danger: { tags: ['flee', 'evade'], urgency: 1 },
  evidenceSeen: { tags: ['evidence', 'photo', 'sabotage'], urgency: 0.8 },
  clueFound: { tags: ['evidence', 'photo', 'sabotage', 'investigate'], urgency: 0.8 },
  evidenceDestroyed: { tags: ['evidence'], urgency: 0.5 },
  voteRound: { tags: ['vote', 'proposition'], urgency: 0.9 },
  trialStart: { tags: ['vote', 'proposition', 'chat'], urgency: 0.9 },
  teammateDown: { tags: ['flee', 'team', 'report'], urgency: 0.9 },
  chatMention: { tags: ['chat'], urgency: 0.5 },
  trapTriggered: { tags: ['flee', 'investigate'], urgency: 0.9 },
});

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

/**
 * 抢占式优先级队列（每个 AI 一个实例）。
 * 任务对象：{id, kind, priority?, urgency?, tags?, phases?, phaseWeights?, interruptible?, steps?, meta?, source?, notBefore?, expiresAt?, createdAt?}
 */
export class PriorityScheduler {
  constructor({
    phase = 'lobby',
    now = () => Date.now(),
    hysteresis = 5,
    urgencyScale = 100,
    maxTasks = 256,
    priorities = null,
    phaseWeights = null,
  } = {}) {
    this.phase = normalizePhase(phase, 'lobby');
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.hysteresis = Number.isFinite(hysteresis) ? hysteresis : 5;
    this.urgencyScale = Number.isFinite(urgencyScale) ? urgencyScale : 100;
    this.maxTasks = Math.max(8, maxTasks);
    this.priorities = { ...DEFAULT_PRIORITIES, ...(priorities || {}) };
    this.phaseWeights = { ...KIND_PHASE_WEIGHTS, ...(phaseWeights || {}) };
    this.tasks = new Map();
    this.currentId = null;
    this._seq = 0;
    this.stats = { added: 0, removed: 0, preemptions: 0, boosted: 0, evicted: 0 };
  }

  get size() {
    return this.tasks.size;
  }

  _normalizeTask(task, id) {
    const kind = task.kind ?? 'custom';
    let phases = null;
    if (Array.isArray(task.phases) && task.phases.length) {
      phases = task.phases.map((p) => normalizePhase(p, null)).filter(Boolean);
    }
    return {
      ...task,
      id,
      kind,
      priority: Number.isFinite(task.priority) ? task.priority : (this.priorities[kind] ?? this.priorities.custom ?? 30),
      urgency: clamp01(task.urgency ?? 0),
      tags: Array.isArray(task.tags) ? task.tags.map(String) : [kind],
      phases,
      phaseWeights: task.phaseWeights && typeof task.phaseWeights === 'object' ? { ...task.phaseWeights } : null,
      interruptible: task.interruptible !== false,
      notBefore: Number.isFinite(task.notBefore) ? task.notBefore : 0,
      expiresAt: Number.isFinite(task.expiresAt) ? task.expiresAt : null,
      steps: Array.isArray(task.steps) ? task.steps : [],
      meta: task.meta && typeof task.meta === 'object' ? task.meta : {},
      source: task.source ?? 'external',
      createdAt: Number.isFinite(task.createdAt) ? task.createdAt : this.now(),
    };
  }

  _evict() {
    // 队列满时淘汰有效优先级最低、且非当前的任务。
    let victim = null;
    let victimScore = Infinity;
    for (const t of this.tasks.values()) {
      if (t.id === this.currentId) continue;
      const score = this.effectivePriority(t, this.phase);
      if (score < victimScore) { victimScore = score; victim = t; }
    }
    if (victim) { this.tasks.delete(victim.id); this.stats.evicted++; this.stats.removed++; }
    return victim ? victim.id : null;
  }

  add(task) {
    if (!task || typeof task !== 'object') throw new Error('任务必须是对象');
    const id = task.id != null ? String(task.id) : `${task.kind ?? 'task'}:${++this._seq}`;
    if (this.tasks.has(id)) return this.upsert({ ...task, id });
    if (this.tasks.size >= this.maxTasks) this._evict();
    this.tasks.set(id, this._normalizeTask(task, id));
    this.stats.added++;
    return id;
  }

  /** 同 id 任务已存在时更新其优先级/紧急度/步骤等（不重置外部保存的执行进度）。 */
  upsert(task) {
    if (!task || typeof task !== 'object') throw new Error('任务必须是对象');
    const id = task.id != null ? String(task.id) : `${task.kind ?? 'task'}:${++this._seq}`;
    const prev = this.tasks.get(id);
    if (!prev) return this.add({ ...task, id });
    const next = this._normalizeTask({ ...prev, ...task, id }, id);
    // 未显式给出的字段保留旧值
    if (task.priority === undefined) next.priority = prev.priority;
    if (task.urgency === undefined) next.urgency = prev.urgency;
    if (task.createdAt === undefined) next.createdAt = prev.createdAt;
    this.tasks.set(id, next);
    return id;
  }

  remove(id) {
    const existed = this.tasks.delete(id);
    if (existed) this.stats.removed++;
    if (this.currentId === id) this.currentId = null;
    return existed;
  }

  has(id) {
    return this.tasks.has(id);
  }

  get(id) {
    return this.tasks.get(id) ?? null;
  }

  setCurrent(id) {
    this.currentId = id != null && this.tasks.has(id) ? id : null;
    return this.currentId;
  }

  boost(id, urgency) {
    const t = this.tasks.get(id);
    if (!t) return false;
    const u = clamp01(urgency);
    if (u > t.urgency) { t.urgency = u; this.stats.boosted++; return true; }
    return false;
  }

  /** 某任务在某阶段的权重；显式 phases 之外为 0。 */
  phaseWeight(task, phase = this.phase) {
    const p = normalizePhase(phase, 'lobby');
    if (!task) return 0;
    if (task.phaseWeights && task.phaseWeights[p] !== undefined) {
      const w = Number(task.phaseWeights[p]);
      return Number.isFinite(w) && w > 0 ? w : 0;
    }
    if (Array.isArray(task.phases) && task.phases.length && !task.phases.includes(p)) return 0;
    const table = this.phaseWeights[task.kind] ?? this.phaseWeights.custom;
    const w = Number(table?.[p] ?? 0);
    return Number.isFinite(w) && w > 0 ? w : 0;
  }

  /** 有效优先级 = (基础优先级 + 紧急度 × urgencyScale) × 阶段权重。 */
  effectivePriority(task, phase = this.phase, now = this.now()) {
    if (!task) return 0;
    const weight = this.phaseWeight(task, phase);
    if (weight <= 0) return 0;
    const base = Number.isFinite(task.priority) ? task.priority : (this.priorities[task.kind] ?? 30);
    const urgency = clamp01(task.urgency ?? 0);
    return (base + urgency * this.urgencyScale) * weight;
  }

  /** 切换阶段并清理该阶段权重为 0 的任务，返回被清理的 id 列表。 */
  setPhase(phase, now = this.now()) {
    const next = normalizePhase(phase, 'lobby');
    this.phase = next;
    this.prune(now);
    return this.clearWhere((t) => this.phaseWeight(t, next) <= 0);
  }

  clearWhere(predicate) {
    const removed = [];
    for (const [id, t] of [...this.tasks]) {
      let hit = false;
      try { hit = !!predicate(t, id); } catch { hit = false; }
      if (hit) {
        this.tasks.delete(id);
        removed.push(id);
        this.stats.removed++;
        if (this.currentId === id) this.currentId = null;
      }
    }
    return removed;
  }

  clear() {
    const ids = [...this.tasks.keys()];
    this.tasks.clear();
    this.currentId = null;
    this.stats.removed += ids.length;
    return ids;
  }

  prune(now = this.now()) {
    const removed = [];
    for (const [id, t] of [...this.tasks]) {
      if (t.expiresAt != null && t.expiresAt <= now) {
        this.tasks.delete(id);
        removed.push(id);
        this.stats.removed++;
        if (this.currentId === id) this.currentId = null;
      }
    }
    return removed;
  }

  /**
   * 新事件到达：抬高匹配任务（按 tags / kind）的紧急度，返回受影响的 id。
   * event: {type, tags?, urgency?, aiId?}
   */
  notify(event) {
    if (!event || typeof event !== 'object') return [];
    const type = event.type ?? event.kind ?? event.data?.type ?? event.data?.kind ?? null;
    const rule = type ? EVENT_RULES[type] : null;
    const eventTags = Array.isArray(event.tags) ? event.tags : [];
    const ruleTags = rule ? rule.tags : [];
    if (!rule && eventTags.length === 0) return [];
    const urgency = clamp01(event.urgency ?? rule?.urgency ?? 0.8);
    const affected = [];
    for (const t of this.tasks.values()) {
      if (event.aiId != null && t.aiId != null && t.aiId !== event.aiId) continue;
      const hit = ruleTags.some((tag) => t.kind === tag || t.tags.includes(tag)) || eventTags.some((tag) => t.kind === tag || t.tags.includes(tag));
      if (!hit) continue;
      if (urgency > t.urgency) {
        t.urgency = urgency;
        this.stats.boosted++;
        affected.push(t.id);
      }
    }
    return affected;
  }

  list(phase = this.phase, { now = this.now(), sort = true } = {}) {
    const out = [];
    for (const t of this.tasks.values()) {
      if (t.expiresAt != null && t.expiresAt <= now) continue;
      const w = this.phaseWeight(t, phase);
      out.push({
        id: t.id,
        kind: t.kind,
        priority: t.priority,
        urgency: t.urgency,
        weight: w,
        effective: w > 0 ? this.effectivePriority(t, phase, now) : 0,
        tags: t.tags.slice(),
        phases: t.phases ? t.phases.slice() : null,
        source: t.source,
        interruptible: t.interruptible,
        current: t.id === this.currentId,
        notBefore: t.notBefore,
        expiresAt: t.expiresAt,
        steps: t.steps.length,
        meta: { ...t.meta },
      });
    }
    if (sort) out.sort((a, b) => b.effective - a.effective || a.id.localeCompare(b.id));
    return out;
  }

  /**
   * 选出下一个要执行的任务：
   * - 只看未到期的 ready 任务；
   * - 当前任务若仍有效：不可抢占则保持；否则只有在最高优先级超过当前 + hysteresis 时才被抢占；
   * - 返回 {task, preemptedId}；无任务时 task=null。
   */
  selectNext({ phase = this.phase, now = this.now(), currentId = this.currentId } = {}) {
    const ready = [];
    for (const t of this.tasks.values()) {
      if (t.notBefore > now) continue;
      if (t.expiresAt != null && t.expiresAt <= now) continue;
      if (this.phaseWeight(t, phase) <= 0) continue;
      ready.push(t);
    }
    if (!ready.length) return { task: null, preemptedId: currentId ?? null };
    let best = ready[0];
    let bestP = this.effectivePriority(best, phase, now);
    for (let i = 1; i < ready.length; i++) {
      const t = ready[i];
      const p = this.effectivePriority(t, phase, now);
      if (p > bestP + 1e-9 || (Math.abs(p - bestP) <= 1e-9 && (t.createdAt < best.createdAt || (t.createdAt === best.createdAt && t.id < best.id)))) {
        best = t;
        bestP = p;
      }
    }
    const cur = currentId ? this.tasks.get(currentId) : null;
    if (cur && this.phaseWeight(cur, phase) > 0 && cur.notBefore <= now && (cur.expiresAt == null || cur.expiresAt > now)) {
      if (cur.id === best.id) return { task: cur, preemptedId: null };
      if (!cur.interruptible) return { task: cur, preemptedId: null };
      const curP = this.effectivePriority(cur, phase, now);
      if (bestP <= curP + this.hysteresis) return { task: cur, preemptedId: null };
      return { task: best, preemptedId: cur.id };
    }
    return { task: best, preemptedId: cur ? cur.id : null };
  }

  peek(options = {}) {
    return this.selectNext(options).task;
  }

  snapshot({ phase = this.phase, now = this.now() } = {}) {
    return {
      phase,
      currentId: this.currentId,
      size: this.tasks.size,
      tasks: this.list(phase, { now, sort: true }),
      stats: { ...this.stats },
    };
  }
}

export default PriorityScheduler;
