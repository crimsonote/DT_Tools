// 作用：人类节奏层（延迟、冷却、聊天预算、速度容差与移动节拍）；不依赖网络与游戏，随机源可注入种子。
// 人类节奏层（ai-player）
// 本模块不依赖游戏或网络：所有随机源来自可注入种子的 Rng，
// 所有延迟都由正态分布采样后夹紧到配置区间，保证可复现、可单测。

export const DEFAULT_PACER_CONFIG = Object.freeze({
  seed: 1,
  // 各行为的基础决策间隔（毫秒）。每个区间都是 [min, max]，正态采样后夹紧。
  delays: {
    move: { min: 120, max: 320, mean: 200, sd: 45 },
    interact: { min: 220, max: 650, mean: 380, sd: 90 },
    say: { min: 500, max: 1600, mean: 900, sd: 220 },
    vote: { min: 1800, max: 5200, mean: 3000, sd: 800 },
    photo: { min: 450, max: 1300, mean: 750, sd: 180 },
    decision: { min: 180, max: 750, mean: 380, sd: 110 },
    emote: { min: 200, max: 700, mean: 380, sd: 100 },
    proposition: { min: 900, max: 2600, mean: 1600, sd: 380 },
    interactCooldown: { min: 350, max: 900, mean: 550, sd: 120 },
  },
  // 行为完成后的额外冷却（毫秒）。
  cooldowns: {
    interact: { min: 350, max: 900, mean: 550, sd: 120 },
    say: { min: 1200, max: 2400, mean: 1700, sd: 300 },
    attack: { min: 600, max: 1200, mean: 850, sd: 150 },
    photo: { min: 500, max: 1100, mean: 750, sd: 150 },
    vote: { min: 300, max: 700, mean: 450, sd: 100 },
  },
  // 新事件/新任务到达后的决策反应延迟。
  reaction: { min: 250, max: 1400, mean: 650, sd: 250 },
  // 聊天预算：滑动窗口内最多 maxMessages 条，且相邻两条至少间隔 minGapMs。
  chat: { maxMessages: 4, windowMs: 60000, minGapMs: 1200 },
  // 移动速度容差：实际速度 = 角色速度 × [1 - tolerance, 1]，永远不高于角色速度。
  speedTolerance: 0.15,
  // 移动节拍（毫秒）：长距离移动按此节拍重新规划/继续前进。
  tickMs: 100,
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, override) {
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    out[k] = isPlainObject(v) ? deepMerge(v, {}) : (Array.isArray(v) ? v.slice() : v);
  }
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else if (v !== undefined) out[k] = isPlainObject(v) ? deepMerge(v, {}) : (Array.isArray(v) ? v.slice() : v);
  }
  return out;
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

/** 把任意字符串/数字混成 32 位种子（FNV-1a）。 */
export function hashSeed(value) {
  const s = String(value ?? '');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h >>> 0) || 1;
}

/** 可注入种子的确定性伪随机数发生器（mulberry32）。每个 AI 持有独立实例。 */
export class Rng {
  constructor(seed = 1) {
    const s = typeof seed === 'number' ? (Number.isFinite(seed) ? seed >>> 0 : 1) : hashSeed(seed);
    this.state = (s >>> 0) || 0x9e3779b9;
    this._spare = null;
  }

  /** [0, 1) 均匀分布。 */
  next() {
    let t = (this.state += 0x6d2b79f5) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  float(min, max) {
    return min + this.next() * (max - min);
  }

  int(min, max) {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    if (hi < lo) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  chance(p) {
    return this.next() < clamp(p, 0, 1);
  }

  pick(list) {
    if (!Array.isArray(list) || list.length === 0) return undefined;
    return list[Math.floor(this.next() * list.length)];
  }

  /** 标准正态分布（Box-Muller，带缓存备用值）。 */
  normal() {
    if (this._spare != null) {
      const v = this._spare;
      this._spare = null;
      return v;
    }
    let u = 0;
    do { u = this.next(); } while (u <= 1e-12);
    const v = this.next();
    const r = Math.sqrt(-2 * Math.log(u));
    this._spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }

  /** 派生一个独立子流（用于按目标/行为拆分随机性）。 */
  fork(salt = '') {
    const mixed = ((this.state >>> 0) ^ hashSeed(salt)) >>> 0;
    return new Rng(mixed || 1);
  }

  snapshot() {
    return { state: this.state, spare: this._spare };
  }

  restore(snap) {
    if (!snap) return;
    if (Number.isFinite(snap.state)) this.state = snap.state >>> 0;
    this._spare = Number.isFinite(snap.spare) ? snap.spare : null;
  }
}

/**
 * 人类节奏层：负责“多久之后才能做下一件事”的全部节拍。
 * - 延迟：按行为从正态分布采样并夹紧到 [min, max]；
 * - 冷却：交互/说话/攻击/拍照/投票后追加冷却；
 * - 聊天预算：滑动窗口条数 + 最小间隔；
 * - 决策反应延迟：新事件/新任务到达时的反应时间，紧急度越高越短；
 * - 移动速度：角色速度 × 容差因子，并给出长距离移动的节拍。
 */
export class HumanPacer {
  constructor(options = {}) {
    const { rng, now, ...overrides } = options || {};
    this.config = deepMerge(DEFAULT_PACER_CONFIG, overrides);
    if (!Number.isFinite(this.config.speedTolerance)) this.config.speedTolerance = DEFAULT_PACER_CONFIG.speedTolerance;
    this.config.speedTolerance = clamp(this.config.speedTolerance, 0, 0.9);
    this.rng = rng instanceof Rng ? rng : new Rng(this.config.seed);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this._nextAllowed = new Map(); // behavior → 最早可再次执行的时间
    this._chatTimes = [];
    this._lastActionAt = -Infinity;
    this._lastBehavior = null;
    this.stats = { samples: 0, actions: 0, chatsSent: 0, chatsDenied: 0 };
  }

  _spec(section, behavior) {
    const table = this.config[section] || {};
    const spec = table[behavior];
    if (spec == null) return null;
    if (typeof spec === 'number') return { min: spec, max: spec, mean: spec, sd: 0 };
    return spec;
  }

  _sampleSpec(spec) {
    if (!spec) return 0;
    const lo = Number.isFinite(spec.min) ? spec.min : 0;
    const hi = Number.isFinite(spec.max) ? Math.max(lo, spec.max) : lo;
    const mean = Number.isFinite(spec.mean) ? spec.mean : (lo + hi) / 2;
    const sd = Number.isFinite(spec.sd) ? Math.max(0, spec.sd) : Math.max(1, (hi - lo) / 5);
    const raw = sd > 0 ? mean + this.rng.normal() * sd : mean;
    return clamp(raw, lo, hi);
  }

  /** 采样某个行为的延迟（毫秒），结果一定落在该行为配置的 [min, max] 内。 */
  delayFor(behavior, { urgency = 0 } = {}) {
    const spec = this._spec('delays', behavior) || this._spec('delays', 'decision') || { min: 0, max: 0, mean: 0, sd: 0 };
    let ms = this._sampleSpec(spec);
    // 紧急度最多把延迟压到 60%，但绝不低于下界。
    const u = clamp(Number(urgency) || 0, 0, 1);
    if (u > 0) ms = Math.max(spec.min, ms * (1 - 0.4 * u));
    this.stats.samples++;
    return ms;
  }

  /** 新事件/新任务到达后的决策反应延迟。 */
  reactionDelay(now = this.now(), { urgency = 0 } = {}) {
    const spec = this.config.reaction || DEFAULT_PACER_CONFIG.reaction;
    let ms = this._sampleSpec(spec);
    const u = clamp(Number(urgency) || 0, 0, 1);
    ms = Math.max(spec.min, ms * (1 - 0.5 * u));
    return clamp(ms, spec.min, spec.max);
  }

  /** 该行为最早何时可执行（绝对时间）。 */
  readyAt(behavior) {
    return this._nextAllowed.get(behavior) ?? 0;
  }

  canAct(behavior, now = this.now()) {
    return now >= this.readyAt(behavior);
  }

  /**
   * 记录一次已执行的行为，返回该行为下一次可执行的绝对时间。
   * 交互/说话等带 cooldowns 配置的行为会追加一段额外冷却。
   */
  noteAction(behavior, now = this.now()) {
    let at = now + this.delayFor(behavior, { urgency: 0 });
    const cd = this._spec('cooldowns', behavior);
    if (cd) at += this._sampleSpec(cd);
    if (at > this.readyAt(behavior)) this._nextAllowed.set(behavior, at);
    this._lastActionAt = now;
    this._lastBehavior = behavior;
    this.stats.actions++;
    return at;
  }

  /** 显式追加交互冷却，返回冷却毫秒数。 */
  afterInteraction(now = this.now()) {
    const cd = this._spec('cooldowns', 'interact') || { min: 0, max: 0, mean: 0, sd: 0 };
    const ms = this._sampleSpec(cd);
    this._nextAllowed.set('interact', Math.max(this.readyAt('interact'), now + ms));
    return ms;
  }

  // ---- 聊天预算 ----

  _pruneChat(now) {
    const { windowMs } = this.config.chat;
    const cutoff = now - windowMs;
    while (this._chatTimes.length && this._chatTimes[0] <= cutoff) this._chatTimes.shift();
  }

  /** 只读查询当前聊天预算（不消耗配额）。 */
  chatBudget(now = this.now()) {
    this._pruneChat(now);
    const { maxMessages, windowMs, minGapMs } = this.config.chat;
    const len = this._chatTimes.length;
    const last = len ? this._chatTimes[len - 1] : -Infinity;
    const gapOk = now - last >= minGapMs;
    const countOk = len < maxMessages;
    let retryAt = now;
    if (!countOk) retryAt = this._chatTimes[0] + windowMs;
    else if (!gapOk) retryAt = last + minGapMs;
    return {
      allowed: countOk && gapOk,
      remaining: Math.max(0, maxMessages - len),
      max: maxMessages,
      windowMs,
      minGapMs,
      retryAt,
    };
  }

  /**
   * 申请一条聊天配额：允许则消耗一条并返回 {allowed:true, remaining}；
   * 不允许则返回原因（'window' | 'gap'）和最早可再试的 retryAt。
   */
  tryChat(now = this.now()) {
    const b = this.chatBudget(now);
    if (!b.allowed) {
      this.stats.chatsDenied++;
      return {
        allowed: false,
        reason: b.remaining <= 0 ? 'window' : 'gap',
        retryAt: b.retryAt,
        remaining: b.remaining,
        max: b.max,
      };
    }
    this._chatTimes.push(now);
    this.stats.chatsSent++;
    return {
      allowed: true,
      remaining: b.remaining - 1,
      max: b.max,
      retryAt: now + this.config.chat.minGapMs,
    };
  }

  // ---- 移动速度与节拍 ----

  /** 单次抽取速度容差因子，落在 [1 - tolerance, 1]。 */
  speedFactor() {
    const tol = this.config.speedTolerance;
    return 1 - tol + tol * this.rng.next();
  }

  /** 实际移动速度 = 角色速度 × 容差因子（绝不高于角色速度）。 */
  moveSpeed(baseSpeed) {
    const base = Number(baseSpeed);
    if (!(base > 0)) return 0;
    return base * this.speedFactor();
  }

  /** 走完 distance 所需毫秒数（按角色速度 × 容差，不瞬移）。 */
  travelTime(distance, baseSpeed) {
    const d = Number(distance);
    const speed = this.moveSpeed(baseSpeed);
    if (!(d > 0) || !(speed > 0)) return 0;
    return (d / speed) * 1000;
  }

  /** 长距离移动的下一个决策节拍（毫秒）：按 tickMs 向上取整，至少一个节拍。 */
  moveStepDelay(distance, baseSpeed, { tickMs } = {}) {
    const d = Number(distance);
    const speed = this.moveSpeed(baseSpeed);
    if (!(d > 0) || !(speed > 0)) return 0;
    const tick = Math.max(1, Number(tickMs) || this.config.tickMs);
    return Math.max(tick, Math.ceil(((d / speed) * 1000) / tick) * tick);
  }

  /** 每局重置：清空冷却与聊天窗口（累计统计保留）。 */
  resetRound() {
    this._nextAllowed.clear();
    this._chatTimes = [];
    this._lastActionAt = -Infinity;
    this._lastBehavior = null;
  }

  snapshot() {
    return {
      seed: this.config.seed,
      rng: this.rng.snapshot(),
      nextAllowed: Object.fromEntries(this._nextAllowed),
      chatTimes: this._chatTimes.slice(),
      stats: { ...this.stats },
    };
  }

  restore(snap) {
    if (!snap) return;
    this.rng.restore(snap.rng);
    this._nextAllowed = new Map(Object.entries(snap.nextAllowed || {}));
    this._chatTimes = Array.isArray(snap.chatTimes) ? snap.chatTimes.slice() : [];
    if (snap.stats) this.stats = { ...this.stats, ...snap.stats };
  }
}

export default HumanPacer;
