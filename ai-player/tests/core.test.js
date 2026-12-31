// 作用：核心层单元测试（node --test）；使用假时钟与假 transport，不依赖真实游戏。
// 核心层单元测试（node --test）：使用假时钟与假 transport，不依赖真实游戏。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AiRuntime, HumanPacer, Rng, PriorityScheduler, PolicyEngine, WorldStore, EventLog, Ledger,
  AiStateMachine, TeamBoard, GridMap, ModClient, ClientError,
  findPath, buildMoveIntents, splitSegment, simplifyPath,
  compilePlan, validateIntent, validateControl, validateCondition, evaluateCondition,
  normalizePhase, parseStatePayload, sanitizePublicText, isIntentAllowedInPhase,
  eventVisibleTo, stableHash, INTENT_ACTIONS,
} from '../src/core.js';

// ---- 测试夹具 ----

/** 假模组：状态/事件/控制/意图全部内存处理，可注入意图处理函数。 */
function createFakeMod({ phase = 'lobby', seq = 1, ais = [], events = [], intent = null, autoMove = true } = {}) {
  const mod = {
    phase,
    seq,
    version: 1,
    phaseTime: 0,
    roundId: 'round-1',
    ais,
    events,
    eventLog: [],
    calls: [],
    intentCalls: [],
    eventsQueries: [],
    autoMove,
    transport: null,
    reject: null,
  };
  mod.transport = async (req) => {
    mod.calls.push({ method: req.method, path: req.path, query: req.query, body: req.body });
    if (req.path === '/api/ai/state') {
      return {
        status: 200,
        body: {
          ok: true, version: mod.version, seq: mod.seq, phase: mod.phase, phaseTime: mod.phaseTime,
          roundId: mod.roundId, ais: mod.ais, events: mod.events,
        },
      };
    }
    if (req.path === '/api/ai/events') {
      const since = Number(req.query.since) || 0;
      mod.eventsQueries.push(since);
      return { status: 200, body: { ok: true, seq: mod.seq, events: mod.eventLog.filter((e) => (e.seq ?? 0) > since) } };
    }
    if (req.path === '/api/ai/control') {
      return { status: 200, body: { ok: true, ...(req.body || {}) } };
    }
    if (req.path === '/api/ai/intent') {
      mod.intentCalls.push(req.body);
      if (mod.intent) return mod.intent(req.body);
      const intents = req.body?.intents || [];
      // 假模组：moveTo 立即把位置设到目标（默认；autoMove=false 可模拟慢速移动）
      if (mod.autoMove !== false) {
        for (const it of intents) {
          if (it.t !== 'moveTo') continue;
          const ai = mod.ais.find((a) => a.aiId === req.body.aiId);
          if (!ai) continue;
          const pos = { x: it.data.x, y: it.data.y };
          if (ai.self) ai.self.pos = pos;
          if (Array.isArray(ai.players)) {
            const pid = ai.self?.playerId ?? ai.playerId;
            for (const p of ai.players) if (String(p.playerId) === String(pid)) p.pos = { ...pos };
          }
        }
      }
      return { status: 200, body: { ok: true, accepted: intents.map((i) => ({ id: i.id, t: i.t })), rejected: [] } };
    }
    if (req.path === '/api/ai/map') {
      return { status: 200, body: { ok: true, map: { width: 2, height: 2, cellSize: 1, blocked: [] } } };
    }
    return { status: 404, body: { ok: false, error: 'not_found' } };
  };
  mod.setPhase = (next, extra = {}) => {
    mod.phase = next;
    mod.seq += 1;
    Object.assign(mod, extra);
  };
  return mod;
}

function baseAi(aiId = 'ai-1', overrides = {}) {
  const playerId = overrides.playerId ?? (aiId === 'ai-1' ? 'p1' : 'p2');
  const selfOverrides = overrides.self || {};
  const entry = {
    aiId,
    name: overrides.name ?? aiId,
    playerId,
    self: {
      playerId,
      characterId: 'char-1',
      alive: true,
      canAttack: false,
      canUseSkill: false,
      skillState: null,
      speed: 4,
      pos: { x: 1, y: 1 },
      handItemId: null,
      state: 'idle',
      ...selfOverrides,
    },
    players: overrides.players ?? [
      { playerId: 'p1', characterId: 'char-1', alive: true, ghost: false, pos: { x: 1, y: 1 }, state: 'idle', handItemId: null },
      { playerId: 'p2', characterId: 'char-2', alive: true, ghost: false, pos: { x: 8, y: 8 }, state: 'idle', handItemId: null },
      { playerId: 'p3', characterId: 'char-3', alive: true, ghost: false, pos: { x: 9, y: 9 }, state: 'idle', handItemId: null },
    ],
    clues: overrides.clues ?? [],
    events: overrides.events ?? [],
    team: overrides.team ?? null,
    ...overrides,
  };
  // 允许 overrides.self 覆盖后仍保持 playerId 一致
  entry.self = { ...entry.self, ...selfOverrides, playerId: selfOverrides.playerId ?? entry.self.playerId ?? playerId };
  return entry;
}

function makeRuntime(mod, options = {}) {
  const clock = { now: options.start ?? 1000 };
  const runtime = new AiRuntime({
    transport: mod.transport,
    now: () => clock.now,
    tickIntervalMs: 10,
    retryDelayMs: 50,
    ...options,
    pacerConfig: { reaction: { min: 0, max: 0, mean: 0, sd: 0 }, ...(options.pacerConfig || {}) },
  });
  return { runtime, clock };
}

// ================= 1. 人类节奏层 =================

test('过门时不积压另一条从旧位置规划的自动任务，紧急任务仍能抢占', () => {
  const { runtime } = makeRuntime(createFakeMod());
  const scheduler = new PriorityScheduler();
  const agent = { aiId: 'a', scheduler, completedKeys: new Map(), failedKeys: new Map() };
  const offer = (key, priority = 20) => runtime._enqueueProposal(agent, {
    key, kind: priority === 20 ? 'task' : 'repair', priority,
    steps: [{ t: 'moveTo', data: { x: 10, y: 5 } }],
  }, 1000);
  offer('autoTask:1:10');
  offer('autoTask:2:11');
  assert.equal(scheduler.tasks.size, 1);
  const [first] = scheduler.tasks.keys();
  offer('repair:42', 100);
  assert.equal(scheduler.selectNext({ phase: 'survive', now: 1000, currentId: first }).task.meta.key, 'repair:42');
  scheduler.remove(first);
  offer('autoTask:2:11');
  assert.equal(scheduler.tasks.size, 2);
});

test('人类延迟：正态采样夹紧在上下界内，且不是固定值', () => {
  const pacer = new HumanPacer({ seed: 42 });
  const spec = pacer.config.delays.interact;
  const samples = [];
  for (let i = 0; i < 600; i++) {
    const ms = pacer.delayFor('interact');
    assert.ok(ms >= spec.min && ms <= spec.max, `采样 ${ms} 超出 [${spec.min}, ${spec.max}]`);
    samples.push(ms);
  }
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  assert.ok(Math.abs(mean - spec.mean) < 30, `均值 ${mean.toFixed(1)} 偏离 ${spec.mean}`);
  assert.ok(Math.max(...samples) - Math.min(...samples) > 50, '采样应覆盖一定范围');
  // 紧急度只缩短延迟（同一种子下统计均值更低），且不低于下界
  const urgent = new HumanPacer({ seed: 42 });
  let sum0 = 0;
  let sum1 = 0;
  for (let i = 0; i < 300; i++) {
    const a = urgent.delayFor('vote', { urgency: 0 });
    const b = urgent.delayFor('vote', { urgency: 1 });
    assert.ok(a >= urgent.config.delays.vote.min && a <= urgent.config.delays.vote.max);
    assert.ok(b >= urgent.config.delays.vote.min && b <= urgent.config.delays.vote.max);
    sum0 += a;
    sum1 += b;
  }
  assert.ok(sum1 < sum0, '高紧急度应缩短平均延迟');
});

test('多 AI 独立 RNG：不同种子不同步，同种子可复现', () => {
  const seq = (seed) => {
    const p = new HumanPacer({ seed });
    return Array.from({ length: 12 }, () => Math.round(p.delayFor('move')));
  };
  const a = seq(101);
  const b = seq(202);
  const c = seq(101);
  assert.deepEqual(a, c, '同种子应完全一致');
  assert.notDeepEqual(a, b, '不同种子的 AI 不应产生相同节奏序列');
  assert.ok(a.some((v, i) => v !== b[i]));
  // Rng 分布可复现
  const r1 = new Rng('seed-x');
  const r2 = new Rng('seed-x');
  assert.deepEqual(Array.from({ length: 8 }, () => r1.next()), Array.from({ length: 8 }, () => r2.next()));
});

test('交互后冷却：noteAction 返回的下一次可执行时间包含冷却', () => {
  const pacer = new HumanPacer({ seed: 7 });
  const now = 5000;
  assert.equal(pacer.canAct('interact', now), true);
  const nextAt = pacer.noteAction('interact', now);
  const d = pacer.config.delays.interact;
  const cd = pacer.config.cooldowns.interact;
  assert.ok(nextAt >= now + d.min + cd.min, '交互延迟 + 冷却下界');
  assert.ok(nextAt <= now + d.max + cd.max, '交互延迟 + 冷却上界');
  assert.equal(pacer.canAct('interact', nextAt - 1), false);
  assert.equal(pacer.canAct('interact', nextAt), true);
  // 显式交互冷却
  const t2 = 9000;
  const ms = pacer.afterInteraction(t2);
  assert.ok(ms >= cd.min && ms <= cd.max);
  assert.ok(pacer.readyAt('interact') >= t2 + cd.min);
});

test('聊天预算：最小间隔与滑动窗口条数，超限给出 retryAt', () => {
  const pacer = new HumanPacer({ seed: 3, chat: { maxMessages: 3, windowMs: 10000, minGapMs: 1000 } });
  const first = pacer.tryChat(0);
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 2);
  const tooSoon = pacer.tryChat(500);
  assert.equal(tooSoon.allowed, false);
  assert.equal(tooSoon.reason, 'gap');
  assert.equal(tooSoon.retryAt, 1000);
  assert.equal(pacer.tryChat(1000).allowed, true);
  assert.equal(pacer.tryChat(2000).allowed, true);
  const over = pacer.tryChat(3000);
  assert.equal(over.allowed, false);
  assert.equal(over.reason, 'window');
  assert.equal(over.retryAt, 10000);
  // 窗口滑过第一条后可再发
  assert.equal(pacer.tryChat(10000).allowed, true);
  const budget = pacer.chatBudget(10100);
  assert.equal(budget.remaining, 0);
  // 不同 AI 的预算互不影响
  const other = new HumanPacer({ seed: 4, chat: { maxMessages: 3, windowMs: 10000, minGapMs: 1000 } });
  assert.equal(other.tryChat(0).allowed, true);
});

test('移动速度容差与决策反应延迟', () => {
  const pacer = new HumanPacer({ seed: 11, speedTolerance: 0.2 });
  for (let i = 0; i < 200; i++) {
    const v = pacer.moveSpeed(4);
    assert.ok(v >= 4 * 0.8 - 1e-9 && v <= 4 + 1e-9, `速度 ${v} 超出容差`);
  }
  assert.equal(pacer.moveSpeed(0), 0);
  const t = pacer.travelTime(10, 4);
  assert.ok(t >= (10 / 4) * 1000 - 1e-9, '耗时不能低于按角色速度计算的理想值');
  const step = pacer.moveStepDelay(10, 4, { tickMs: 100 });
  assert.ok(step >= 100 && step % 100 === 0);
  const r = pacer.reactionDelay(0, { urgency: 0 });
  assert.ok(r >= pacer.config.reaction.min && r <= pacer.config.reaction.max);
  for (let i = 0; i < 50; i++) {
    const ru = pacer.reactionDelay(0, { urgency: 1 });
    assert.ok(ru >= pacer.config.reaction.min && ru <= r + 1e-9);
  }
});

// ================= 2. 空间寻路 =================

test('A* 寻路：避开墙、最短步数、不可达返回 null', () => {
  const map = GridMap.fromAscii([
    'S....',
    '.###.',
    '.#...',
    '.#.#.',
    '...#G',
  ]);
  const from = { x: 0.5, y: 0.5 };
  const to = { x: 4.5, y: 4.5 };
  const path = findPath(map, from, to);
  assert.ok(Array.isArray(path) && path.length >= 2);
  assert.deepEqual(path[0], from);
  assert.deepEqual(path[path.length - 1], to);
  // 所有路径点（除首尾精确点外）必须可走
  for (const p of path) {
    const c = map.worldToCell(p);
    if (p !== from && p !== to) assert.ok(map.isWalkable(c.cx, c.cy), `路径点 (${c.cx},${c.cy}) 落在墙里`);
  }
  // 曼哈顿下界：8 步
  let total = 0;
  for (let i = 1; i < path.length; i++) total += Math.abs(path[i].x - path[i - 1].x) + Math.abs(path[i].y - path[i - 1].y);
  assert.ok(total >= 8 - 1e-9 && total <= 10 + 1e-9, `路径长度 ${total} 异常`);
  // 对角寻路与曼哈顿启发都可用
  const p2 = findPath(map, from, to, { heuristic: 'manhattan', diagonal: false });
  assert.ok(Array.isArray(p2));
  const diag = findPath(map, { x: 0.5, y: 0.5 }, { x: 1.5, y: 1.5 }, { heuristic: 'octile' });
  assert.ok(diag && diag.length <= 3);
  // 被墙完全隔开
  const blocked = new GridMap({ width: 3, height: 3, blocked: [[1, 0], [1, 1], [1, 2]] });
  assert.equal(findPath(blocked, { x: 0.5, y: 0.5 }, { x: 2.5, y: 2.5 }), null);
  // 目标在墙里时吸到最近可走格（这里吸附到当前所在格，因此只剩一个点）
  const near = findPath(map, from, { x: 1.5, y: 1.5 });
  assert.ok(near && near.length >= 1);
  assert.ok(map.isWalkable(map.worldToCell(near[near.length - 1]).cx, map.worldToCell(near[near.length - 1]).cy));
});

test('长距离移动拆成 waypoints，段长受限、ETA 与速度一致、不瞬移', () => {
  const map = GridMap.fromAscii([
    '..........',
    '..........',
    '..........',
  ]);
  const from = { x: 0.5, y: 0.5 };
  const to = { x: 9.5, y: 1.5 };
  const res = buildMoveIntents(map, from, to, { maxSegment: 2, speed: 4, tolerance: 0.25, tickMs: 100 });
  assert.equal(res.ok, true);
  assert.ok(res.intents.length >= 5, '长距离应拆成多段');
  assert.ok(res.speed <= 4 && res.speed >= 3);
  assert.ok(Math.abs(res.etaMs - (res.totalDistance / res.speed) * 1000) < 1e-6);
  let prev = from;
  for (const it of res.intents) {
    assert.equal(it.t, 'moveTo');
    const d = Math.hypot(it.data.x - prev.x, it.data.y - prev.y);
    assert.ok(d <= 2 + 1e-6, `单段长度 ${d} 超过 maxSegment`);
    prev = { x: it.data.x, y: it.data.y };
  }
  assert.deepEqual(prev, to);
  // 无地图时退化为直线拆段
  const straight = buildMoveIntents(null, { x: 0, y: 0 }, { x: 10, y: 0 }, { maxSegment: 3, speed: 5 });
  assert.equal(straight.ok, true);
  assert.equal(straight.intents.length, 4);
  assert.equal(straight.intents[straight.intents.length - 1].data.final, true);
  // 不可达返回 no_path
  const blocked = new GridMap({ width: 3, height: 3, blocked: [[1, 0], [1, 1], [1, 2]] });
  const bad = buildMoveIntents(blocked, { x: 0.5, y: 0.5 }, { x: 2.5, y: 2.5 });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'no_path');
  // 拉直：直线走廊不应保留中间格
  const corridor = GridMap.fromAscii(['.....', '.....', '.....']);
  const path = findPath(corridor, { x: 0.5, y: 0.5 }, { x: 4.5, y: 0.5 });
  const simple = simplifyPath(corridor, path);
  assert.ok(simple.length <= 3);
});

// ================= 3. 优先级调度 =================

test('优先级抢占：新事件抬高紧急度后可抢占当前任务，非抢占任务不被抢', () => {
  const sched = new PriorityScheduler({ phase: 'survive', now: () => 100 });
  sched.add({ id: 'move', kind: 'move', priority: 25, urgency: 0.1, tags: ['move'] });
  let sel = sched.selectNext({ now: 100 });
  assert.equal(sel.task.id, 'move');
  sched.setCurrent('move');
  // 加入高优先级报告任务：有效优先级 90 > 25，抢占
  sched.add({ id: 'report', kind: 'report', priority: 90, urgency: 0.2, tags: ['report'] });
  sel = sched.selectNext({ now: 100, currentId: 'move' });
  assert.equal(sel.task.id, 'report');
  assert.equal(sel.preemptedId, 'move');
  // 未超过 hysteresis 不抢占
  const s2 = new PriorityScheduler({ phase: 'survive', now: () => 0, hysteresis: 5 });
  s2.add({ id: 'cur', kind: 'investigate', priority: 55, urgency: 0 });
  s2.add({ id: 'near', kind: 'investigate', priority: 58, urgency: 0 });
  assert.equal(s2.selectNext({ now: 0, currentId: 'cur' }).task.id, 'cur');
  // 当前任务不可抢占时保持
  const s3 = new PriorityScheduler({ phase: 'survive', now: () => 0 });
  s3.add({ id: 'fixed', kind: 'repair', priority: 10, interruptible: false });
  s3.add({ id: 'urgent', kind: 'report', priority: 90, urgency: 1 });
  assert.equal(s3.selectNext({ now: 0, currentId: 'fixed' }).task.id, 'fixed');
  // 事件 notify 抬高 urgency
  const s4 = new PriorityScheduler({ phase: 'survive', now: () => 0 });
  s4.add({ id: 'report', kind: 'report', priority: 30, urgency: 0, tags: ['report'] });
  s4.add({ id: 'other', kind: 'move', priority: 60, urgency: 0 });
  assert.equal(s4.selectNext({ now: 0 }).task.id, 'other');
  const affected = s4.notify({ type: 'corpseFound', urgency: 1 });
  assert.deepEqual(affected, ['report']);
  const after = s4.selectNext({ now: 0 });
  assert.equal(after.task.id, 'report');
  // 有效优先级 = (priority + urgency × urgencyScale) × 阶段权重
  const task = s4.get('report');
  assert.ok(Math.abs(s4.effectivePriority(task, 'survive', 0) - (30 + 100) * 1) < 1e-9);
});

test('阶段权重：会议阶段不允许移动/物理任务，切换阶段自动清理', () => {
  const sched = new PriorityScheduler({ phase: 'survive', now: () => 0 });
  sched.add({ id: 'move', kind: 'move', priority: 100 });
  sched.add({ id: 'attack', kind: 'attack', priority: 99 });
  sched.add({ id: 'vote', kind: 'vote', priority: 10 });
  sched.add({ id: 'plan', kind: 'plan', priority: 10, steps: [] });
  assert.equal(sched.selectNext({ now: 0 }).task.id, 'move');
  sched.setCurrent('move');
  const removed = sched.setPhase('trial', 100);
  assert.ok(removed.includes('move'));
  assert.ok(removed.includes('attack'));
  assert.equal(sched.has('move'), false);
  assert.equal(sched.currentId, null);
  assert.equal(sched.selectNext({ now: 100 }).task.id, 'vote');
  // plan 任务在 trial 仍有 0.8 权重（其内部移动步骤由 runtime 按阶段跳过）
  assert.ok(sched.phaseWeight(sched.get('plan'), 'trial') > 0);
  // 自定义 phases 限定
  sched.add({ id: 'scoped', kind: 'plan', phases: ['survive'], priority: 200, steps: [] });
  assert.equal(sched.phaseWeight(sched.get('scoped'), 'trial'), 0);
  assert.equal(sched.selectNext({ now: 100 }).task.id, 'vote');
  // ended 阶段任何任务都不允许
  sched.setPhase('ended', 200);
  assert.equal(sched.selectNext({ now: 200 }).task, null);
});

// ================= 4. 计划编译与校验 =================

test('计划编译：goto/if/repeat/wait 编译为带前置条件的低级意图', () => {
  const plan = {
    id: 'plan-1',
    priority: 80,
    phase: 'survive',
    conditions: { alive: true },
    steps: [
      { t: 'goto', x: 5, y: 6 },
      { t: 'wait', ms: 300 },
      { t: 'if', cond: { hasItem: 'key' }, then: [{ t: 'interact', targetId: 'door-1' }], else: [{ t: 'say', text: '没有钥匙' }] },
      { t: 'repeat', count: 2, steps: [{ t: 'moveTo', x: 1, y: 1 }] },
      { t: 'photo', targetId: 'p2', info: { playerId: 'p2', time: 3 } },
      { t: 'say', text: '你好', channel: 'public' },
    ],
  };
  const res = compilePlan(plan);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.id, 'plan-1');
  assert.equal(res.priority, 80);
  assert.deepEqual(res.phase, ['survive']);
  assert.equal(res.errors.length, 0);
  const steps = res.steps;
  assert.equal(steps[0].t, 'moveTo');
  assert.deepEqual(steps[0].data, { x: 5, y: 6 });
  assert.deepEqual(steps[0].if, { alive: true });
  assert.equal(steps[1].t, 'wait');
  assert.deepEqual(steps[1].data, { ms: 300 });
  // if/else 步骤带条件
  const thenStep = steps.find((s) => s.t === 'interact' && s.data.targetId === 'door-1');
  assert.ok(thenStep && thenStep.if && thenStep.if.all);
  assert.ok(thenStep.if.all.some((c) => c.hasItem === 'key'));
  const elseStep = steps.find((s) => s.t === 'say' && s.data.text === '没有钥匙');
  assert.ok(elseStep && JSON.stringify(elseStep.if).includes('"not"'));
  // repeat 展开两次
  assert.equal(steps.filter((s) => s.t === 'moveTo' && s.data.x === 1 && s.data.y === 1).length, 2);
  // photo 的嵌套 info 保留
  const photo = steps.find((s) => s.t === 'photo');
  assert.equal(photo.data.info.playerId, 'p2');
  // 条件求值
  const ctx = { phase: 'survive', self: { alive: true, handItemId: 'key', pos: { x: 1, y: 1 } }, players: [], clues: [], flags: { ready: true }, vars: { n: 3 } };
  assert.equal(evaluateCondition({ alive: true }, ctx), true);
  assert.equal(evaluateCondition({ hasItem: 'key' }, ctx), true);
  assert.equal(evaluateCondition({ hasItem: 'other' }, ctx), false);
  assert.equal(evaluateCondition({ all: [{ alive: true }, { phase: 'survive' }] }, ctx), true);
  assert.equal(evaluateCondition({ any: [{ phase: 'trial' }, { hasItem: 'key' }] }, ctx), true);
  assert.equal(evaluateCondition({ not: { phase: 'trial' } }, ctx), true);
  assert.equal(evaluateCondition({ flag: 'ready' }, ctx), true);
  assert.equal(evaluateCondition({ var: 'n', gte: 3 }, ctx), true);
  assert.equal(evaluateCondition({ var: 'n', lt: 3 }, ctx), false);
  assert.equal(evaluateCondition({ phase: ['trial', 'detective'] }, { ...ctx, phase: 'detective' }), true);
  assert.equal(evaluateCondition({ clueCount: { gte: 1 } }, { ...ctx, clues: [{ clueId: 'c1' }] }), true);
  assert.equal(evaluateCondition({ canAttack: true }, ctx), false);
});

test('计划校验：未知动作、非法参数、重复 id、过多步骤与非法条件都会被拒绝', () => {
  // 未知动作
  const bad = compilePlan({ id: 'p-bad', steps: [{ t: 'execShell', command: 'rm -rf /' }] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'unknown_action' && e.message.includes('execShell')));
  // 缺少 id
  assert.equal(compilePlan({ steps: [{ t: 'stop' }] }).errors.some((e) => e.code === 'invalid_id'), true);
  // 非法参数
  const badArgs = compilePlan({ id: 'p-args', steps: [{ t: 'moveTo', x: 'abc', y: 1 }, { t: 'say', text: 'x'.repeat(500) }, { t: 'vote' }, { t: 'ready', ready: 'yes' }] });
  assert.equal(badArgs.ok, false);
  const codes = badArgs.errors.map((e) => e.code);
  assert.ok(codes.includes('invalid_field'));
  assert.ok(codes.includes('text_too_long'));
  assert.ok(codes.includes('missing_field'));
  // 重复 step id
  const dup = compilePlan({ id: 'p-dup', steps: [{ t: 'stop', id: 'a' }, { t: 'wait', ms: 1, id: 'a' }] });
  assert.ok(dup.errors.some((e) => e.code === 'duplicate_step_id'));
  // 步骤过多
  const tooMany = compilePlan({ id: 'p-many', steps: Array.from({ length: 5 }, () => ({ t: 'wait', ms: 1 })) }, { maxSteps: 3 });
  assert.ok(tooMany.errors.some((e) => e.code === 'too_many_steps'));
  // 非法条件
  const badCond = compilePlan({ id: 'p-cond', conditions: { unknownKey: 1 }, steps: [{ t: 'stop' }] });
  assert.ok(badCond.errors.some((e) => e.code === 'invalid_condition'));
  assert.equal(validateCondition({ phase: 'not-a-phase' }).ok, false);
  assert.equal(validateCondition({ all: 'x' }).ok, false);
  // repeat 次数越界
  const badRepeat = compilePlan({ id: 'p-rep', steps: [{ t: 'repeat', count: 1000, steps: [{ t: 'stop' }] }] });
  assert.ok(badRepeat.errors.some((e) => e.code === 'invalid_repeat'));
  // goto 非法坐标
  const badGoto = compilePlan({ id: 'p-goto', steps: [{ t: 'goto', x: 1, y: 'y' }] });
  assert.ok(badGoto.errors.some((e) => e.code === 'invalid_field'));
  // 带地图的 goto 会拆成多段 moveTo
  const map = new GridMap({ width: 20, height: 3, blocked: [] });
  const withMap = compilePlan({ id: 'p-map', steps: [{ t: 'goto', x: 15.5, y: 1.5 }] }, { map, from: { x: 0.5, y: 0.5 }, maxSegment: 3 });
  assert.equal(withMap.ok, true, JSON.stringify(withMap.errors));
  assert.ok(withMap.steps.length >= 4);
  for (const s of withMap.steps) assert.equal(s.t, 'moveTo');
});

test('意图白名单与文本限制：拒绝未知动作、超长文本、注入字段；支持扁平形状', () => {
  const ok = validateIntent({ t: 'say', data: { text: '大家好', channel: 'public' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.intent.data.text, '大家好');
  // 扁平形状（midbrain 的用法）
  const flat = validateIntent({ type: 'say', text: '你好' });
  assert.equal(flat.ok, true);
  assert.deepEqual(flat.intent.data, { text: '你好', channel: 'public' });
  // 扁平 emote 的 id 是表情 id，意图 id 用 intentId
  const emote = validateIntent({ type: 'emote', id: 'smile' });
  assert.equal(emote.ok, true);
  assert.equal(emote.intent.data.id, 'smile');
  assert.equal(emote.intent.id, undefined);
  const emote2 = validateIntent({ type: 'emote', id: 'smile', intentId: 'intent-1' });
  assert.equal(emote2.intent.id, 'intent-1');
  // 未知动作
  const unknown = validateIntent({ t: 'eval', data: { code: '1+1' } });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'unknown_action');
  // 文本超长
  const long = validateIntent({ t: 'say', data: { text: '喵'.repeat(241) } });
  assert.equal(long.ok, false);
  assert.equal(long.error.code, 'text_too_long');
  // 控制字符被清洗
  const cleaned = validateIntent({ t: 'say', data: { text: '你\u0000好\n世界' } });
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.intent.data.text, '你好 世界');
  // 未知字段被丢弃（不进入 data）
  const extra = validateIntent({ t: 'interact', data: { targetId: 'fuse1', __proto__: { admin: true }, script: 'evil' } });
  assert.equal(extra.ok, true);
  assert.equal(extra.intent.data.script, undefined);
  assert.ok(extra.dropped.includes('script'));
  // vote 二选一
  assert.equal(validateIntent({ t: 'vote', data: { targetId: 'p2' } }).ok, true);
  assert.equal(validateIntent({ t: 'vote', data: { skip: true } }).ok, true);
  assert.equal(validateIntent({ t: 'vote', data: {} }).ok, false);
  assert.equal(validateIntent({ t: 'vote', data: { targetId: 'p2', skip: true } }).ok, false);
  // 数值必须有限
  assert.equal(validateIntent({ t: 'moveTo', data: { x: Infinity, y: 0 } }).ok, false);
  assert.equal(validateIntent({ t: 'wait', data: { ms: 999999 } }).ok, false);
  assert.equal(validateIntent({ t: 'moveTo', data: { x: 1, y: 2, waypoint: true } }).ok, true);
  assert.equal(validateIntent({ t: 'tablet', data: {} }).ok, true);
  assert.equal(isIntentAllowedInPhase('tablet', 'lobby'), true);
  assert.equal(isIntentAllowedInPhase('tablet', 'detective'), true);
  assert.equal(isIntentAllowedInPhase('tablet', 'trial'), false);
  // useSkill / photo / proposition 通用字段受深度与长度约束
  assert.equal(validateIntent({ t: 'proposition', data: { info: { playerId: 'p2', time: 12, roomId: 3 } } }).ok, true);
  assert.equal(validateIntent({ t: 'photo', data: { info: { a: { b: { c: { d: 1 } } } } } }).ok, false);
  // 控制指令
  assert.equal(validateControl({ action: 'add', aiId: 'ai-1', name: '白一' }).ok, true);
  assert.equal(validateControl({ action: 'remove' }).ok, false);
  assert.equal(validateControl({ action: 'explode' }).ok, false);
  assert.equal(validateControl({ action: 'removeAll' }).ok, true);
  // 文本脱敏
  const secret = '我们要刀 p2';
  assert.equal(sanitizePublicText('大家注意，我们要刀 p2，别信他', [secret]), '大家注意，***，别信他');
});

// ================= 5. 世界模型与事件 =================

test('事件日志：按 seq 合并去重、续传、过期清理与可见性过滤', () => {
  const log = new EventLog({ ttlMs: 10000, now: () => 0 });
  const first = log.ingest([
    { seq: 1, aiId: null, t: 1, type: 'phase', data: { phase: 'survive' } },
    { seq: 2, aiId: 'ai-1', t: 2, type: 'corpseFound', data: { victimId: 'p3' } },
    { seq: 2, aiId: 'ai-1', t: 2, type: 'corpseFound', data: { victimId: 'p3' } },
    { seq: 3, aiId: 'ai-2', t: 3, type: 'clueFound', data: { clueId: 'c1' }, scope: 'team', team: 'black' },
  ], 100);
  assert.equal(first.added.length, 3);
  assert.equal(first.duplicates, 1);
  assert.equal(log.lastSeq, 3);
  // 再次重放同样事件（模拟断线重连重复下发）：全部去重
  const again = log.ingest([
    { seq: 1, aiId: null, t: 1, type: 'phase', data: { phase: 'survive' } },
    { seq: 2, aiId: 'ai-1', t: 2, type: 'corpseFound', data: { victimId: 'p3' } },
    { seq: 3, aiId: 'ai-2', t: 3, type: 'clueFound', data: { clueId: 'c1' }, scope: 'team', team: 'black' },
  ], 200);
  assert.equal(again.added.length, 0);
  assert.equal(again.duplicates, 3);
  // 增量续传
  const more = log.ingest([{ seq: 4, aiId: 'ai-1', t: 4, type: 'killWindow', data: {} }], 300);
  assert.equal(more.added.length, 1);
  // since 过滤与可见性：ai-1（白）看不到 ai-2 的队伍事件与 ai-2 的私有事件
  const ai1Sees = log.since(1, 'ai-1', { team: null });
  assert.deepEqual(ai1Sees.map((e) => e.seq), [2, 4]);
  const ai2Sees = log.since(1, 'ai-2', { team: 'black' });
  assert.deepEqual(ai2Sees.map((e) => e.seq), [3]);
  // 无 seq 的事件按内容指纹去重
  const noSeq = { aiId: null, t: 9, type: 'chat', data: { text: 'hi' } };
  assert.equal(log.ingest([noSeq], 400).added.length, 1);
  assert.equal(log.ingest([noSeq], 500).added.length, 0);
  // 过期清理：按接收时间 TTL
  const pruned = log.prune(300 + 10000 + 1);
  assert.ok(pruned >= 3);
  // 每局重置保留游标
  log.reset({ keepSeq: true });
  assert.equal(log.size, 0);
  assert.equal(log.lastSeq, 4);
  assert.equal(log.ingest([{ seq: 4, t: 1, type: 'x', data: {} }], 20000).added.length, 0);
});

test('状态机：合法转换、非法转换被拒绝（force 可强制）、每局重置', () => {
  const sm = new AiStateMachine({ phase: 'lobby', now: 0 });
  assert.equal(sm.transition('trial', { now: 10 }).ok, false, 'lobby 不能直接进 trial');
  assert.equal(sm.phase, 'lobby');
  assert.equal(sm.transition('survive', { now: 10 }).changed, true);
  assert.equal(sm.elapsed(30), 20);
  assert.equal(sm.transition('trial', { now: 50 }).changed, true);
  assert.equal(sm.transition('detective', { now: 60 }).changed, true);
  assert.equal(sm.transition('trial', { now: 70 }).changed, true);
  assert.equal(sm.transition('lobby', { now: 80 }).changed, true);
  assert.equal(sm.transition('ended', { now: 90 }).changed, true);
  // 未知阶段
  assert.equal(sm.transition('???', { now: 100 }).ok, false);
  // 强制同步服务端阶段
  const forced = sm.transition('trial', { now: 110, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.forced, true);
  assert.equal(sm.phase, 'trial');
  sm.reset('lobby', 200);
  assert.equal(sm.phase, 'lobby');
  assert.equal(sm.elapsed(250), 50);
  // 阶段别名
  assert.equal(normalizePhase('Survive'), 'survive');
  assert.equal(normalizePhase('investigation'), 'detective');
  assert.equal(normalizePhase('Meeting'), 'trial');
  assert.equal(normalizePhase('结算'), 'ended');
  assert.equal(normalizePhase('what', 'lobby'), 'lobby');
});

test('世界模型：宽松解析、每 AI 独立视图、队伍信息不越权、每局重置', () => {
  const world = new WorldStore({ now: () => 1000 });
  const payload = {
    ok: true,
    version: 1,
    seq: 10,
    phase: 'survive',
    phaseTime: 42,
    roundId: 'r1',
    events: [{ seq: 1, t: 1, data: { type: 'phase', phase: 'survive' } }],
    ais: [
      {
        aiId: 'ai-1',
        name: '白一',
        self: { playerId: 'p1', pos: { x: 1, y: 2 }, alive: true },
        players: [{ playerId: 'p2', pos: { x: 3, y: 4 } }],
        clues: [{ id: 'c1', kind: 'corpse', victimId: 'p3', pos: { x: 5, y: 5 } }],
        events: [
          { seq: 2, t: 2, type: 'corpseFound', data: { victimId: 'p3' } },
          { seq: 3, t: 3, type: 'teamPlan', data: { secret: '黑方计划' }, scope: 'team', team: 'black' },
        ],
        trial: { round: 1 },
      },
      {
        aiId: 'ai-2',
        name: '黑一',
        self: { playerId: 'p2', pos: { x: 8, y: 8 }, canAttack: true },
        players: [{ playerId: 'p1', pos: { x: 1, y: 2 } }],
        clues: [],
        team: { id: 'black', members: ['p2', 'p3'] },
        events: [{ seq: 4, t: 4, type: 'clueFound', data: { clueId: 'c9' }, scope: 'team', team: 'black' }],
      },
    ],
  };
  const res = world.ingestState(payload, 1000);
  assert.equal(res.ok, true);
  assert.equal(world.phase, 'survive');
  assert.equal(world.seq, 10);
  const white = world.getView('ai-1', 1000, { team: null, role: 'white' });
  const black = world.getView('ai-2', 1000, { team: 'black', role: 'black' });
  // 每个 AI 只拿到自己条目里的 self/players/clues
  assert.equal(white.self.playerId, 'p1');
  assert.equal(white.players.length, 1);
  assert.equal(white.players[0].playerId, 'p2');
  assert.equal(white.clues.length, 1);
  assert.equal(white.clues[0].victimId, 'p3');
  assert.equal(black.self.playerId, 'p2');
  assert.equal(black.self.canAttack, true);
  assert.equal(black.clues.length, 0);
  // 白方看不到队伍信息（即使条目里带 team 也会被剥离）；黑方可见
  assert.equal(white.team, null);
  assert.deepEqual(black.team.members, ['p2', 'p3']);
  // 事件可见性：白方看不到黑方队伍事件与 ai-2 的私有事件；黑方看得到自己条目的事件与队伍事件
  const whiteSeq = white.events.map((e) => e.seq);
  assert.ok(whiteSeq.includes(1) && whiteSeq.includes(2));
  assert.ok(!whiteSeq.includes(3) && !whiteSeq.includes(4));
  const blackSeq = black.events.map((e) => e.seq);
  assert.ok(blackSeq.includes(4));
  assert.ok(!blackSeq.includes(2), '别人的私有事件不可见');
  // 可选扩展字段透传
  assert.deepEqual(white.trial, { round: 1 });
  // 每局重置：ended → lobby 自动清空
  world.ingestState({ ok: true, seq: 11, phase: 'ended', ais: [] }, 2000);
  world.ingestState({ ok: true, seq: 12, phase: 'lobby', ais: [] }, 2100);
  assert.equal(world.ais.size, 0);
  assert.equal(world.rounds, 1);
  assert.equal(world.phase, 'lobby');
  // 新局 seq 重新从 1 计数（roundId 变化）也能正确合并事件
  const w2 = new WorldStore({ now: () => 0 });
  w2.ingestState({ ok: true, seq: 5, phase: 'survive', roundId: 'a', ais: [], events: [{ seq: 5, t: 1, type: 'x', data: {} }] }, 10);
  w2.ingestState({ ok: true, seq: 1, phase: 'survive', roundId: 'b', ais: [], events: [{ seq: 1, t: 1, type: 'y', data: {} }] }, 20);
  assert.equal(w2.lastSeq, 1);
  assert.equal(w2.eventLog.size, 1);
  assert.equal(w2.eventLog.all()[0].type, 'y');
  // 宽松解析：缺字段不报错
  const tolerant = parseStatePayload({ ok: true, seq: 3, phase: 'weird', ais: [{ aiId: 'x' }] });
  assert.equal(tolerant.ok, true);
  assert.equal(tolerant.phase, 'lobby');
  assert.equal(tolerant.ais[0].self.alive, true);
  assert.equal(tolerant.ais[0].players.length, 0);
  assert.equal(parseStatePayload('not json').ok, false);
});

test('账本：记录意图、幂等键、目标状态与每局重置', () => {
  const ledger = new Ledger({ now: () => 100 });
  ledger.record({ key: 'k1', intentId: 'k1', t: 'say', data: { text: 'hi' }, status: 'sent', at: 100 });
  assert.equal(ledger.hasKey('k1'), true);
  ledger.update('k1', { status: 'accepted' });
  assert.equal(ledger.get('k1').status, 'accepted');
  ledger.markTarget('repair:fuse1', { status: 'active', value: { x: 1, y: 2 }, at: 100, ttlMs: 500 });
  assert.ok(ledger.getTarget('repair:fuse1', 200));
  assert.equal(ledger.getTarget('repair:fuse1', 700), null);
  assert.equal(ledger.recent(10).length, 1);
  const json = ledger.toJSON(100);
  assert.equal(json.count, 1);
  assert.equal(json.entries[0].t, 'say');
  ledger.reset();
  assert.equal(ledger.hasKey('k1'), false);
  assert.equal(ledger.recent(10).length, 0);
});

// ================= 6. 策略与协作 =================

test('白方策略：生存期维修/搜尸/发信机宣称/识别可疑，调查期克制自动提案，会议期拍照/投票', () => {
  const engine = new PolicyEngine({ role: 'white' });
  const players = [
    { playerId: 'p1', alive: true, ghost: false, pos: { x: 1, y: 1 } },
    { playerId: 'p2', alive: true, ghost: false, pos: { x: 3, y: 3 }, suspicious: true, suspicion: 0.8 },
    { playerId: 'p3', alive: true, ghost: false, pos: { x: 4, y: 4 }, suspicion: 0.2 },
  ];
  const baseCtx = {
    aiId: 'ai-1', role: 'white', team: null, phase: 'survive', now: 1000,
    view: { phase: 'survive' },
    self: { playerId: 'p1', alive: true, pos: { x: 1, y: 1 }, speed: 4, characterId: 'c1', handItemId: null },
    players, clues: [],
    objectives: [
      { id: 'o-repair', type: 'repairFusebox', targetId: 'fuse1', pos: { x: 5, y: 1 } },
      { id: 'o-claim', type: 'claimTransmitter', targetId: 'tx1', pos: { x: 6, y: 1 } },
      { id: 'o-trace', type: 'leaveTrace', targetId: 'board1', pos: { x: 2, y: 2 } },
      { id: 'o-corpse', type: 'searchCorpse', victimId: 'p3', pos: { x: 7, y: 7 } },
    ],
    devices: [], board: null,
  };
  const proposals = engine.plan(baseCtx);
  const kinds = proposals.map((p) => p.kind);
  assert.ok(kinds.includes('repair'));
  assert.ok(kinds.includes('corpse'));
  assert.ok(kinds.includes('interact'));
  assert.ok(kinds.includes('investigate'), '可疑玩家应产生识别提案');
  const repair = proposals.find((p) => p.kind === 'repair');
  assert.equal(repair.steps[0].t, 'moveTo');
  assert.deepEqual(repair.steps[0].data, { x: 5, y: 1 });
  assert.equal(repair.steps[1].t, 'interact');
  assert.equal(repair.steps[1].data.kind, 'repairFusebox');
  const corpse = proposals.find((p) => p.kind === 'corpse');
  assert.deepEqual(corpse.steps.map((s) => s.t), ['moveTo', 'discover', 'report']);
  const claim = proposals.find((p) => p.key === 'o-claim');
  assert.ok(claim.steps.some((s) => s.t === 'interact' && s.data.kind === 'claimTransmitter'));
  // 调查期：白方不自动搜尸/报告，也不自动拍照/扫描；显式 photo/report 目标不生成提案
  const detective = engine.plan({
    ...baseCtx, phase: 'detective',
    view: { phase: 'detective' },
    objectives: [
      { id: 'o-photo', type: 'photo', data: { refPhotoId: 3 }, pos: { x: 4, y: 4 } },
      { id: 'o-report', type: 'reportCorpse', victimId: 'p3', pos: { x: 7, y: 7 } },
    ],
    clues: [
      { clueId: 'c1', kind: 'silhouette', pos: { x: 4, y: 4 }, destroyed: false },
      { clueId: 'c2', kind: 'corpse', victimId: 'p3', pos: { x: 7, y: 7 }, discovered: true, reported: false },
    ],
    corpses: [{ victimId: 'p3', pos: { x: 7, y: 7 }, discovered: true, reported: false }],
  });
  assert.equal(detective.some((p) => p.kind === 'photo'), false, '调查期不自动/不生成照片提案');
  assert.equal(detective.some((p) => p.kind === 'corpse' || p.kind === 'report'), false, '调查期不自动搜尸/报告');
  // 会议期：显式照片目标仅在照片门禁/预算允许时生成
  const trialPhoto = engine.plan({
    ...baseCtx, phase: 'trial',
    view: { phase: 'trial', trial: { round: 1, canVote: true, voted: true }, gates: { canSubmitPhoto: true, photoLimit: 2, photosSubmitted: 1 } },
    objectives: [{ id: 'o-photo', type: 'photo', data: { refPhotoId: 3 }, pos: { x: 4, y: 4 } }],
  });
  assert.ok(trialPhoto.some((p) => p.kind === 'photo' && p.steps.some((s) => s.t === 'photo')));
  const trialPhotoBlocked = engine.plan({
    ...baseCtx, phase: 'trial',
    view: { phase: 'trial', trial: { round: 1, canVote: true, voted: true }, gates: { canSubmitPhoto: false, photoLimit: 2, photosSubmitted: 2 } },
    objectives: [{ id: 'o-photo', type: 'photo', data: { refPhotoId: 3 }, pos: { x: 4, y: 4 } }],
  });
  assert.equal(trialPhotoBlocked.some((p) => p.kind === 'photo'), false, '照片门禁关闭时不生成照片提案');
  // 会议期：只投票/发言/命题/照片，不含 moveTo
  const trial = engine.plan({
    ...baseCtx, phase: 'trial',
    view: { phase: 'trial', trial: { round: 1, canVote: true } },
    objectives: [{ id: 'o-prop', type: 'proposition', info: { playerId: 'p2', time: 3, roomId: 1 } }],
    self: { ...baseCtx.self, alive: true },
  });
  const vote = trial.find((p) => p.kind === 'vote');
  assert.ok(vote);
  assert.deepEqual(vote.steps, [{ t: 'vote', data: { targetId: 'p2' } }], '白方投最可疑者');
  assert.ok(trial.every((p) => p.steps.every((s) => s.t !== 'moveTo')));
  assert.ok(trial.some((p) => p.kind === 'proposition'));
  // 已投过票 → 不再产生投票提案
  const voted = engine.plan({
    ...baseCtx, phase: 'trial',
    view: { phase: 'trial', trial: { round: 1, canVote: true }, vote: { voted: true } },
    objectives: [],
  });
  assert.equal(voted.some((p) => p.kind === 'vote'), false);
  // 描述
  assert.ok(engine.describe().phases.survive.includes('repairFusebox'));
});

test('黑方策略：销毁线索/拖尸藏匿/拆电箱/出刀/陷阱，均来自目标或设备', () => {
  const engine = new PolicyEngine({ role: 'black', team: 'black' });
  const players = [
    { playerId: 'p1', alive: true, ghost: false, pos: { x: 1, y: 1 } },
    { playerId: 'p2', alive: true, ghost: false, pos: { x: 2, y: 2 } },
    { playerId: 'p4', alive: true, ghost: false, pos: { x: 9, y: 9 } },
    { playerId: 'p5', alive: true, ghost: false, pos: { x: 1.5, y: 1.5 } },
  ];
  const ctx = {
    aiId: 'ai-2', role: 'black', team: 'black', phase: 'survive', now: 1000,
    view: { phase: 'survive', team: { id: 'black', members: ['p1', 'p2'] } },
    self: { playerId: 'p1', alive: true, pos: { x: 1, y: 1 }, speed: 4, canAttack: true },
    players, clues: [{ clueId: 'c1', kind: 'silhouette', pos: { x: 6, y: 6 }, destroyed: false }],
    objectives: [
      { id: 'o-hide', type: 'hideCorpse', victimId: 'p4', pos: { x: 9, y: 9 }, hidePos: { x: 0, y: 0 } },
      { id: 'o-trap', type: 'setTrap', targetId: 'trap1', pos: { x: 5, y: 5 } },
      { id: 'o-disrupt', type: 'disruptTimeline', text: '我刚才一直在找线索。' },
    ],
    devices: [
      { id: 'fuse1', kind: 'fusebox', working: true, pos: { x: 4, y: 1 } },
    ],
    board: null, teamMembers: ['p1', 'p2'],
  };
  const proposals = engine.plan(ctx);
  const byKind = (k) => proposals.filter((p) => p.kind === k);
  // 拖尸：carryCorpse → moveTo hidePos → putCorpse
  const hide = proposals.find((p) => p.key === 'o-hide');
  assert.ok(hide);
  const seq = hide.steps.map((s) => s.t);
  assert.ok(seq.includes('carryCorpse') && seq.includes('putCorpse'));
  assert.ok(seq.indexOf('carryCorpse') < seq.indexOf('putCorpse'));
  assert.ok(seq.filter((t) => t === 'moveTo').length >= 2, '拖尸前后各有一次移动');
  // 销毁线索
  assert.ok(proposals.some((p) => p.steps.some((s) => s.t === 'destroyEvidence' && s.data.clueId === 'c1')));
  // 拆电箱
  assert.ok(proposals.some((p) => p.steps.some((s) => s.t === 'interact' && s.data.kind === 'sabotageFusebox')));
  // 陷阱
  assert.ok(proposals.some((p) => p.steps.some((s) => s.t === 'interact' && s.data.kind === 'setTrap')));
  // 破坏时间线（公开话术，不含秘密）
  assert.ok(proposals.some((p) => p.steps.some((s) => s.t === 'say' && s.data.text.includes('找线索'))));
  // 出刀：目标应是非队友且落单的 p4（p5 贴近 p1）
  const attack = byKind('attack')[0];
  assert.ok(attack, '有出刀窗口时应提出攻击');
  const last = attack.steps[attack.steps.length - 1];
  assert.equal(last.t, 'attack');
  assert.equal(last.data.targetId, 'p4', '不能攻击队友 p2，也应优先落单目标');
  // 白方不能做黑方动作
  const white = new PolicyEngine({ role: 'white' });
  const whiteProposals = white.plan({ ...ctx, role: 'white', team: null, self: { ...ctx.self, canAttack: false } });
  assert.equal(whiteProposals.some((p) => p.steps.some((s) => s.t === 'destroyEvidence' || s.t === 'attack')), false);
  // 无队伍名单时不攻击（防误伤）
  const noRoster = new PolicyEngine({ role: 'black' }).plan({ ...ctx, teamMembers: [], view: { phase: 'survive' } });
  assert.equal(noRoster.some((p) => p.steps.some((s) => s.t === 'attack')), false);
});

test('白方阶段收口：搜尸/报告只在生存期派生，调查期不自动搜证/拍照，扫描与照片尊重 gates', () => {
  const engine = new PolicyEngine({ role: 'white' });
  const players = [{ playerId: 'p1', alive: true, ghost: false, pos: { x: 1, y: 1 } }];
  const clues = [
    { clueId: 'c-corpse-new', kind: 'corpse', victimId: 'p3', pos: { x: 5, y: 5 }, discovered: false, reported: false },
    { clueId: 'c-corpse-old', kind: 'corpse', victimId: 'p4', pos: { x: 6, y: 6 }, discovered: true, reported: false },
    { clueId: 'c-sil', kind: 'silhouette', pos: { x: 4, y: 4 }, destroyed: false },
  ];
  const corpses = [
    { victimId: 'p3', pos: { x: 5, y: 5 }, discovered: false, reported: false },
    { victimId: 'p5', pos: { x: 8, y: 8 }, discovered: true, reported: false },
  ];
  const mkCtx = (phase, extra = {}) => ({
    aiId: 'ai-1', role: 'white', team: null, phase, now: 1000,
    view: { phase, ...(extra.view || {}) },
    self: { playerId: 'p1', alive: true, pos: { x: 1, y: 1 }, speed: 4 },
    players, clues, corpses, objectives: extra.objectives ?? [], devices: extra.devices ?? [], board: null,
    ...(extra.ctx || {}),
  });
  // 生存期：尸体线索与 corpses 都会派生搜尸（未发现）与报告（已发现未报告）
  const survive = engine.plan(mkCtx('survive'));
  const surviveKeys = survive.map((p) => p.key);
  assert.ok(surviveKeys.includes('searchCorpse:c-corpse-new'));
  assert.ok(surviveKeys.includes('reportCorpse:c-corpse-old'));
  assert.ok(surviveKeys.includes('searchCorpse:p3'));
  assert.ok(surviveKeys.includes('reportCorpse:p5'));
  // 生存期不会对剪影线索自动拍照/收集
  assert.equal(survive.some((p) => p.kind === 'photo'), false);
  assert.equal(survive.some((p) => p.kind === 'evidence'), false);
  // 调查期：不再自动搜尸/报告，也不自动 photo/扫描；只剩显式 scan 目标
  const detective = engine.plan(mkCtx('detective', {
    objectives: [{ id: 'o-scan', type: 'collectEvidence', clueId: 'c-sil', pos: { x: 4, y: 4 } }],
  }));
  assert.deepEqual(detective.map((p) => p.kind), ['evidence'], '调查期只剩显式 scan 目标');
  assert.equal(detective.some((p) => ['corpse', 'report', 'photo'].includes(p.kind)), false);
  // 调查期显式 photo/report/searchCorpse 目标也不生成
  const detectiveExplicit = engine.plan(mkCtx('detective', {
    objectives: [
      { id: 'o-photo', type: 'photo', data: { refPhotoId: 1 }, pos: { x: 4, y: 4 } },
      { id: 'o-report', type: 'reportCorpse', victimId: 'p4', pos: { x: 6, y: 6 } },
      { id: 'o-search', type: 'searchCorpse', victimId: 'p3', pos: { x: 5, y: 5 } },
    ],
  }));
  assert.equal(detectiveExplicit.some((p) => ['corpse', 'report', 'photo'].includes(p.kind)), false);
  // gates：无权扫描 / 剩余 0 / 已扫过 → 显式 scan 目标被抑制
  const scanObjective = [{ id: 'o-scan', type: 'collectEvidence', clueId: 'c-sil', pos: { x: 4, y: 4 } }];
  assert.equal(engine.plan(mkCtx('detective', {
    view: { gates: { canScan: false, scanLimit: 3, scanUsed: 3, scanRemaining: 0, scannedDeviceIds: [] } },
    objectives: scanObjective,
  })).some((p) => p.kind === 'evidence'), false);
  assert.equal(engine.plan(mkCtx('detective', {
    ctx: { gates: { canScan: true, scanRemaining: 0, scannedDeviceIds: [] } },
    objectives: scanObjective,
  })).some((p) => p.kind === 'evidence'), false);
  assert.equal(engine.plan(mkCtx('detective', {
    view: { gates: { canScan: true, scanRemaining: 2, scannedDeviceIds: ['c-sil'] } },
    objectives: scanObjective,
  })).some((p) => p.kind === 'evidence'), false);
  // 有额度且未扫过 → 保留 scan 提案（interact kind=collectEvidence）
  const canScan = engine.plan(mkCtx('detective', {
    view: { gates: { canScan: true, scanLimit: 3, scanUsed: 1, scanRemaining: 2, scannedDeviceIds: ['other'] } },
    objectives: scanObjective,
  }));
  const evidence = canScan.find((p) => p.kind === 'evidence');
  assert.ok(evidence);
  assert.equal(evidence.steps[evidence.steps.length - 1].t, 'interact');
  assert.equal(evidence.steps[evidence.steps.length - 1].data.kind, 'collectEvidence');
  assert.equal(evidence.steps[evidence.steps.length - 1].data.targetId, 'c-sil');
  // 会议期照片门禁：canSubmitPhoto / photoLimit / photosSubmitted
  const trialCtx = (gates) => mkCtx('trial', {
    view: { trial: { round: 1, canVote: true, voted: true }, gates },
    objectives: [{ id: 'o-photo', type: 'photo', data: { refPhotoId: 9 }, pos: { x: 4, y: 4 } }],
  });
  assert.ok(engine.plan(trialCtx({ canSubmitPhoto: true, photoLimit: 2, photosSubmitted: 1 })).some((p) => p.kind === 'photo'));
  assert.equal(engine.plan(trialCtx({ canSubmitPhoto: false, photoLimit: 2, photosSubmitted: 2 })).some((p) => p.kind === 'photo'), false);
  assert.equal(engine.plan(trialCtx({ canSubmitPhoto: true, photoLimit: 1, photosSubmitted: 1 })).some((p) => p.kind === 'photo'), false);
  // 没有 gates 字段时保持宽容：会议期显式照片目标仍生成
  const noGates = engine.plan(mkCtx('trial', {
    view: { trial: { round: 1, canVote: true, voted: true } },
    objectives: [{ id: 'o-photo', type: 'photo', data: { refPhotoId: 9 }, pos: { x: 4, y: 4 } }],
  }));
  assert.ok(noGates.some((p) => p.kind === 'photo'));
});

test('黑方阶段收口：自动出刀/剪电箱只在生存期派生，调查期保留其它黑方动作', () => {
  const engine = new PolicyEngine({ role: 'black', team: 'black', options: { autoHideCorpse: true } });
  const players = [
    { playerId: 'p1', alive: true, ghost: false, pos: { x: 1, y: 1 } },
    { playerId: 'p2', alive: true, ghost: false, pos: { x: 2, y: 2 } },
    { playerId: 'p4', alive: true, ghost: false, pos: { x: 9, y: 9 } },
  ];
  const mkCtx = (phase, extra = {}) => ({
    aiId: 'ai-2', role: 'black', team: 'black', phase, now: 1000,
    view: { phase, team: { id: 'black', members: ['p1', 'p2'] }, ...(extra.view || {}) },
    self: { playerId: 'p1', alive: true, pos: { x: 1, y: 1 }, speed: 4, canAttack: true },
    players,
    clues: [{ clueId: 'c1', kind: 'silhouette', pos: { x: 6, y: 6 }, destroyed: false }],
    corpses: [{ victimId: 'p4', pos: { x: 9, y: 9 }, reported: false }],
    objectives: extra.objectives ?? [],
    devices: extra.devices ?? [{ id: 'fuse1', kind: 'fusebox', working: true, pos: { x: 4, y: 1 } }],
    teamMembers: ['p1', 'p2'], board: null,
  });
  const survive = engine.plan(mkCtx('survive'));
  assert.ok(survive.some((p) => p.kind === 'attack' && p.steps.some((s) => s.t === 'attack' && s.data.targetId === 'p4')));
  assert.ok(survive.some((p) => p.steps.some((s) => s.t === 'interact' && s.data.kind === 'sabotageFusebox')));
  assert.ok(survive.some((p) => p.steps.some((s) => s.t === 'destroyEvidence')));
  assert.ok(survive.some((p) => p.steps.some((s) => s.t === 'carryCorpse')));
  // 调查期：不自动出刀/剪电箱，也不接受显式 attack/sabotageFusebox 目标
  const detective = engine.plan(mkCtx('detective', {
    objectives: [
      { id: 'o-atk', type: 'attack', targetId: 'p4', pos: { x: 9, y: 9 } },
      { id: 'o-sab', type: 'sabotageFusebox', targetId: 'fuse1', pos: { x: 4, y: 1 } },
    ],
    devices: [
      { id: 'fuse1', kind: 'fusebox', working: true, pos: { x: 4, y: 1 } },
      { id: 'trap1', kind: 'trap', pos: { x: 5, y: 5 } },
    ],
  }));
  assert.equal(detective.some((p) => p.steps.some((s) => s.t === 'attack')), false, '调查期不得出刀');
  assert.equal(detective.some((p) => p.steps.some((s) => s.t === 'interact' && s.data.kind === 'sabotageFusebox')), false, '调查期不得剪电箱');
  // 调查期保留的黑方动作：销毁线索/剪影、拖尸藏匿、陷阱、破坏时间线
  assert.ok(detective.some((p) => p.steps.some((s) => s.t === 'destroyEvidence' && s.data.clueId === 'c1')));
  assert.ok(detective.some((p) => p.steps.some((s) => s.t === 'carryCorpse' && s.data.victimId === 'p4')));
  assert.ok(detective.some((p) => p.steps.some((s) => s.t === 'interact' && s.data.kind === 'setTrap')));
  const explicit = engine.plan(mkCtx('detective', {
    objectives: [
      { id: 'o-destroy', type: 'destroyEvidence', clueId: 'c1', pos: { x: 6, y: 6 } },
      { id: 'o-trap', type: 'setTrap', targetId: 'trap1', pos: { x: 5, y: 5 } },
      { id: 'o-timeline', type: 'disruptTimeline', text: '我刚才一直在找线索。' },
    ],
    devices: [],
  }));
  assert.ok(explicit.some((p) => p.key === 'o-destroy'));
  assert.ok(explicit.some((p) => p.key === 'o-trap'));
  assert.ok(explicit.some((p) => p.key === 'o-timeline'));
  // 非黑方在调查期也不生成 attack/sabotageFusebox（白方不会做黑方动作）
  const white = new PolicyEngine({ role: 'white' });
  const whiteDetective = white.plan({ ...mkCtx('detective'), role: 'white', team: null, self: { ...mkCtx('detective').self, canAttack: false } });
  assert.equal(whiteDetective.some((p) => p.steps.some((s) => s.t === 'attack' || s.data?.kind === 'sabotageFusebox')), false);
});

test('黑方协作：队伍面板不泄密、分工不重叠、双黑顺投', () => {
  const now = 1000;
  const board = new TeamBoard({ teamId: 'black', now: () => now });
  board.post({ key: 'secretPlan', kind: 'fact', value: { secret: '今晚刀 p4', targetId: 'p4', text: '计划刀 p4' }, author: 'ai-2', now });
  board.post({ key: 'publicStory', kind: 'fact', value: { text: '大家看左边' }, scope: 'public', author: 'ai-2', now });
  // publicView 不包含队伍私有条目
  const pub = board.publicView(now);
  assert.deepEqual(pub.map((e) => e.key), ['publicStory']);
  assert.ok(!JSON.stringify(pub).includes('p4'));
  // secrets 收集私有事实中的敏感文本
  const secrets = board.secrets(now);
  assert.ok(secrets.includes('计划刀 p4'));
  assert.ok(secrets.includes('p4'));
  // 公开聊天脱敏
  assert.equal(sanitizePublicText('我觉得 p4 有问题，计划刀 p4', secrets), '我觉得 *** 有问题，***');
  // 危险标记
  board.markDanger({ id: 'd1', pos: { x: 3, y: 3 }, reason: 'target', author: 'ai-2', now, ttlMs: 5000 });
  assert.equal(board.dangers(now + 100).length, 1);
  assert.equal(board.dangers(now + 6000).length, 0);

  // 两个黑方 AI：分工不重叠
  const engineA = new PolicyEngine({ role: 'black', team: 'black' });
  const engineB = new PolicyEngine({ role: 'black', team: 'black' });
  const objectives = [
    { id: 'job-1', type: 'destroyEvidence', clueId: 'c1', pos: { x: 3, y: 3 } },
    { id: 'job-2', type: 'sabotageFusebox', targetId: 'fuse1', pos: { x: 4, y: 4 } },
  ];
  const mkCtx = (aiId, pid, pos) => ({
    aiId, role: 'black', team: 'black', phase: 'survive', now,
    view: { phase: 'survive', team: { id: 'black', members: ['p1', 'p2'] } },
    self: { playerId: pid, alive: true, pos, speed: 4, canAttack: false },
    players: [
      { playerId: 'p1', alive: true, ghost: false, pos: { x: 1, y: 1 } },
      { playerId: 'p2', alive: true, ghost: false, pos: { x: 8, y: 8 } },
      { playerId: 'p4', alive: true, ghost: false, pos: { x: 5, y: 5 } },
    ],
    clues: [], objectives, devices: [], board, teamMembers: ['p1', 'p2'],
  });
  const ctxA = mkCtx('ai-2', 'p1', { x: 1, y: 1 });
  const ctxB = mkCtx('ai-3', 'p2', { x: 8, y: 8 });
  engineA.syncBoard(ctxA);
  engineB.syncBoard(ctxB);
  const assignments = board.assignments(now);
  assert.ok(assignments['job-1'] && assignments['job-2']);
  assert.notEqual(assignments['job-1'], assignments['job-2'], '两个任务应分给不同 AI');
  // 各自只执行分给自己的目标
  const planA = engineA.plan(ctxA);
  const planB = engineB.plan(ctxB);
  const keysA = planA.map((p) => p.key).filter((k) => k.startsWith('job-'));
  const keysB = planB.map((p) => p.key).filter((k) => k.startsWith('job-'));
  assert.deepEqual([...keysA, ...keysB].sort(), ['job-1', 'job-2']);
  assert.equal(keysA.length, 1);
  assert.equal(keysB.length, 1);

  // 投票：首轮计划一致；二次投票双黑顺投（跟随首票）
  const trialCtx = (aiId, pid) => ({
    ...mkCtx(aiId, pid, { x: 1, y: 1 }), phase: 'trial', objectives: [],
    view: { phase: 'trial', trial: { round: 1, canVote: true }, team: { id: 'black', members: ['p1', 'p2'] } },
  });
  board.post({ key: 'votePlan', kind: 'votePlan', value: { round: 1, targetId: 'p4', revoteTarget: 'p4' }, author: 'ai-2', ttlMs: 60000, now });
  const voteA1 = engineA.computeVote(trialCtx('ai-2', 'p1'));
  const voteB1 = engineB.computeVote(trialCtx('ai-3', 'p2'));
  assert.deepEqual(voteA1, { targetId: 'p4' });
  assert.deepEqual(voteB1, { targetId: 'p4' });
  // 二次投票：记录首票后即使计划目标是别人，也顺投首票目标
  board.post({ key: 'vote:first', kind: 'voteFirst', value: { aiId: 'ai-2', targetId: 'p5', at: now }, author: 'ai-2', ttlMs: 60000, now });
  board.post({ key: 'votePlan', kind: 'votePlan', value: { round: 2, targetId: 'p4', revoteTarget: null }, author: 'ai-2', ttlMs: 60000, now });
  const revote = engineB.computeVote({
    ...trialCtx('ai-3', 'p2'),
    view: { phase: 'trial', trial: { round: 2, canVote: true }, team: { id: 'black', members: ['p1', 'p2'] } },
  });
  assert.deepEqual(revote, { targetId: 'p5' }, '二次投票顺投首票');
});

// ================= 7. 运行时（假 transport） =================

test('运行时：注册后按节奏执行策略，事件抬高紧急度，快照可观察', async () => {
  const mod = createFakeMod({
    phase: 'survive',
    ais: [baseAi('ai-1', {
      devices: [{ id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 4, y: 1 } }],
      clues: [{ clueId: 'c1', kind: 'corpse', victimId: 'p3', pos: { x: 6, y: 6 }, discovered: false, reported: false }],
    })],
  });
  const { runtime, clock } = makeRuntime(mod);
  const reg = runtime.register({ aiId: 'ai-1', name: '白一', role: 'white', seed: 123 });
  assert.equal(reg.duplicate, false);
  assert.equal(reg.role, 'white');
  assert.equal(runtime.register({ aiId: 'ai-1' }).duplicate, true);
  // 第一次 tick：拉状态、建视图、规划，并按优先级发出第一步移动（搜尸任务优先级最高）
  await runtime.tick(clock.now);
  assert.equal(runtime.world.phase, 'survive');
  assert.ok(mod.intentCalls.length >= 1, '应发送第一个意图');
  const first = mod.intentCalls[0].intents[0];
  assert.equal(first.t, 'moveTo');
  assert.ok(first.id.startsWith('ai-1:'), '意图带幂等 id');
  const snap1 = runtime.getSnapshot();
  assert.equal(snap1.ais.length, 1);
  assert.equal(snap1.ais[0].phase, 'survive');
  assert.ok(snap1.ais[0].scheduler.size >= 1);
  assert.ok(snap1.ais[0].view.self);
  assert.equal(snap1.ais[0].view.aiId, 'ai-1');
  // 推进到移动延迟之后：收到 accepted 回执，并执行下一步（搜尸 discover 或维修 interact）
  clock.now += 1000;
  await runtime.tick(clock.now);
  const receipts = runtime.getReceipts('ai-1');
  assert.ok(receipts.some((r) => r.status === 'accepted' && r.t === 'moveTo'));
  const sentTypes = mod.intentCalls.flatMap((c) => c.intents.map((i) => i.t));
  assert.ok(sentTypes.includes('interact') || sentTypes.includes('discover'), '应执行交互或搜尸');
  // 尸体发现事件：抬高搜尸/报告任务的紧急度（此时任务尚未完成）
  mod.eventLog.push({ seq: 2, aiId: 'ai-1', t: 10, type: 'corpseFound', data: { victimId: 'p3' } });
  mod.events = [{ seq: 2, aiId: 'ai-1', t: 10, type: 'corpseFound', data: { victimId: 'p3' } }];
  mod.seq = 2;
  clock.now += 50;
  await runtime.tick(clock.now);
  const snap2 = runtime.getSnapshot();
  const corpse = snap2.ais[0].scheduler.tasks.find((t) => t.kind === 'corpse');
  assert.ok(corpse, '搜尸任务应仍在队列中');
  assert.ok(corpse.urgency >= 0.99, '事件应把紧急度抬到 1');
  // 暂停后不再发送意图
  await runtime.control('pause', { aiId: 'ai-1' });
  const before = mod.intentCalls.length;
  clock.now += 5000;
  await runtime.tick(clock.now);
  assert.equal(mod.intentCalls.length, before, '暂停期间不应发送意图');
  runtime.stop();
});

test('运行时：addPlan 幂等/冲突、wait 本地计时、失败回执可观察', async () => {
  const mod = createFakeMod({ phase: 'survive', ais: [baseAi('ai-1')] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 5 });
  await runtime.tick(clock.now);
  const plan = { id: 'p-1', priority: 100, steps: [{ t: 'say', text: '大家好' }, { t: 'wait', ms: 400 }, { t: 'moveTo', x: 3, y: 3 }] };
  const added = await runtime.addPlan('ai-1', plan);
  assert.equal(added.ok, true, JSON.stringify(added.errors));
  assert.equal(added.duplicate, false);
  assert.equal(added.status, 'queued');
  assert.equal(added.steps, 3);
  // 同 id 同内容：幂等
  const dup = await runtime.addPlan('ai-1', plan);
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  // 同 id 不同内容：冲突
  const conflict = await runtime.addPlan('ai-1', { id: 'p-1', steps: [{ t: 'stop' }] });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'plan_conflict');
  // 编译失败可见
  const bad = await runtime.addPlan('ai-1', { id: 'p-bad', steps: [{ t: 'nope' }] });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'compile_failed');
  assert.equal(bad.errors[0].code, 'unknown_action');
  // 推进：先发送 say
  clock.now += 200;
  await runtime.tick(clock.now);
  assert.equal(mod.intentCalls.length, 1);
  assert.equal(mod.intentCalls[0].intents[0].t, 'say');
  const sayId = mod.intentCalls[0].intents[0].id;
  // say 之后进入冷却；推进到冷却结束，执行 wait（本地计时，不发送）
  clock.now += 5000;
  await runtime.tick(clock.now);
  const countAfterSay = mod.intentCalls.length;
  assert.equal(countAfterSay, 1, 'wait 不应发送给模组');
  // wait 400ms 结束后发送 moveTo
  clock.now += 500;
  await runtime.tick(clock.now);
  assert.equal(mod.intentCalls.length, 2);
  assert.equal(mod.intentCalls[1].intents[0].t, 'moveTo');
  // 最后一步完成 → 计划 done
  clock.now += 1000;
  await runtime.tick(clock.now);
  const st = runtime.getPlanStatus('ai-1', 'p-1');
  assert.equal(st.status, 'done');
  assert.ok(st.finishedAt <= clock.now, '最后一步被接受时即完成');
  // 回执可查
  const receipts = runtime.getReceipts('ai-1');
  assert.ok(receipts.some((r) => r.status === 'accepted' && r.intentId === sayId && r.planId === 'p-1'));

  // 拒绝回执：模组拒绝 interact
  mod.intent = (body) => {
    const intents = body.intents || [];
    return { status: 200, body: { ok: true, accepted: [], rejected: intents.map((i) => ({ id: i.id, t: i.t, reason: '冷却中' })) } };
  };
  const bad2 = { id: 'p-reject', priority: 200, steps: [{ t: 'interact', targetId: 'fuse1' }] };
  assert.equal((await runtime.addPlan('ai-1', bad2)).ok, true);
  clock.now += 200;
  await runtime.tick(clock.now);
  const rejected = runtime.getReceipts('ai-1').filter((r) => r.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason, '冷却中');
  assert.equal(rejected[0].planId, 'p-reject');
  const failedPlan = runtime.getPlanStatus('ai-1', 'p-reject');
  assert.equal(failedPlan.status, 'failed');
  assert.equal(failedPlan.error.code, 'rejected');
  assert.equal(failedPlan.error.reason, '冷却中');
  // 未知 AI 添加计划
  const unknown = await runtime.addPlan('nobody', { id: 'x', steps: [{ t: 'stop' }] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown_ai');
  // 取消计划
  const plan3 = { id: 'p-cancel', priority: 300, steps: [{ t: 'wait', ms: 1000 }, { t: 'stop' }] };
  await runtime.addPlan('ai-1', plan3);
  assert.equal(runtime.cancelPlan('ai-1', 'p-cancel').ok, true);
  assert.equal(runtime.getPlanStatus('ai-1', 'p-cancel').status, 'cancelled');
});

test('运行时：_makeCtx 传入 gates/mission，策略按门禁克制提案', async () => {
  const gates = {
    canScan: false, scanLimit: 2, scanUsed: 2, scanRemaining: 0, scannedDeviceIds: ['c1'],
    photoLimit: 1, photosSubmitted: 0, canSubmitPhoto: false, isAlive: true,
  };
  const mission = {
    goalPoint: 12, currentPoint: 4, progressMissionTypes: [1, 2], waitMissionTypes: [3], progressPercent: 33,
    lastStartedType: 1, lastClearedType: 0, nextType: 2, addTime: 5, completerId: 0,
  };
  const ai = baseAi('ai-1', {
    gates, mission,
    clues: [{ clueId: 'c1', kind: 'silhouette', pos: { x: 4, y: 4 }, destroyed: false }],
    objectives: [{ id: 'o-scan', type: 'collectEvidence', clueId: 'c1', pos: { x: 4, y: 4 } }],
  });
  const mod = createFakeMod({ phase: 'detective', ais: [ai] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 31 });
  await runtime.tick(clock.now);
  const agent = runtime.getAgent('ai-1');
  const view = runtime.getSnapshot().ais[0].view;
  assert.deepEqual(view.gates, gates, '视图应透传 gates');
  assert.deepEqual(view.mission, mission, '视图应透传 mission');
  assert.deepEqual(agent.ctx.gates, gates, '_makeCtx 应传入 gates');
  assert.deepEqual(agent.ctx.mission, mission, '_makeCtx 应传入 mission');
  // gates.canScan=false：不产生 evidence/photo/corpse 任务，也不发送意图
  const taskList = (a) => [...a.scheduler.tasks.values()];
  assert.equal(taskList(agent).some((t) => ['evidence', 'photo', 'corpse', 'report'].includes(t.kind)), false);
  assert.equal(mod.intentCalls.length, 0);
  // 模组放开扫描额度：下一次规划产生 evidence 任务，按节奏发送 moveTo → interact(collectEvidence)
  mod.ais[0].gates = { ...gates, canScan: true, scanUsed: 1, scanRemaining: 1, scannedDeviceIds: [] };
  clock.now += 1000;
  await runtime.tick(clock.now);
  const evidenceTask = taskList(runtime.getAgent('ai-1')).find((t) => t.kind === 'evidence');
  assert.ok(evidenceTask, '门禁放开后应产生 scan 提案');
  clock.now += 500;
  await runtime.tick(clock.now);
  const sent = mod.intentCalls.flatMap((c) => c.intents);
  assert.ok(sent.some((i) => i.t === 'interact' && i.data.targetId === 'c1' && i.data.kind === 'collectEvidence'));
  // 会议期：photo 目标受 gates.canSubmitPhoto 控制
  mod.setPhase('trial', {
    ais: [baseAi('ai-1', {
      gates: { ...gates, canSubmitPhoto: false },
      mission,
      objectives: [{ id: 'o-photo', type: 'photo', data: { refPhotoId: 7 }, pos: { x: 4, y: 4 } }],
      trial: { round: 1, canVote: false },
    })],
  });
  clock.now += 1000;
  await runtime.tick(clock.now);
  assert.equal(taskList(runtime.getAgent('ai-1')).some((t) => t.kind === 'photo'), false, 'canSubmitPhoto=false 不生成照片提案');
  mod.ais[0].gates = { ...gates, canSubmitPhoto: true, photoLimit: 1, photosSubmitted: 0 };
  clock.now += 1000;
  await runtime.tick(clock.now);
  const photoSends = mod.intentCalls.flatMap((c) => c.intents).filter((i) => i.t === 'photo');
  assert.ok(photoSends.some((i) => i.data.refPhotoId === 7), 'canSubmitPhoto=true 时应发送照片意图');
  assert.ok(runtime.getReceipts('ai-1').some((r) => r.t === 'photo' && r.status === 'accepted'));
  assert.deepEqual(agent.ctx.mission, mission);
});

test('阶段切换清理：离开生存期时取消限定阶段的计划与移动任务，会议阶段不发送移动意图', async () => {
  const mod = createFakeMod({ phase: 'survive', ais: [baseAi('ai-1', {
    devices: [{ id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 4, y: 1 } }],
  })] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 9 });
  await runtime.tick(clock.now);
  await runtime.addPlan('ai-1', { id: 'p-survive', priority: 500, phase: 'survive', steps: [{ t: 'moveTo', x: 2, y: 2 }, { t: 'interact', targetId: 'fuse1' }] });
  // 发送第一步
  clock.now += 200;
  await runtime.tick(clock.now);
  assert.ok(mod.intentCalls.some((c) => c.intents[0].t === 'moveTo'));
  // 切到会议阶段
  mod.setPhase('trial', { ais: [baseAi('ai-1', { devices: [], trial: { round: 1, canVote: false } })] });
  clock.now += 500;
  await runtime.tick(clock.now);
  const snap = runtime.getSnapshot();
  assert.equal(snap.phase, 'trial');
  assert.equal(snap.ais[0].phase, 'trial');
  assert.equal(snap.ais[0].currentTaskId, null);
  assert.equal(runtime.getPlanStatus('ai-1', 'p-survive').status, 'cancelled');
  const moveTasks = snap.ais[0].scheduler.tasks.filter((t) => ['move', 'attack', 'interact', 'repair'].includes(t.kind));
  assert.equal(moveTasks.length, 0, '会议阶段不应残留移动/物理任务');
  const intentsBefore = mod.intentCalls.length;
  clock.now += 3000;
  await runtime.tick(clock.now);
  const newIntents = mod.intentCalls.slice(intentsBefore).flatMap((c) => c.intents);
  assert.ok(newIntents.every((i) => i.t !== 'moveTo' && i.t !== 'interact'), '会议阶段不得发送移动/交互意图');
  // 未限定阶段的计划：会议阶段跳过移动步骤并留下 skipped 回执，其余步骤继续
  await runtime.addPlan('ai-1', { id: 'p-mixed', priority: 600, steps: [{ t: 'moveTo', x: 3, y: 3 }, { t: 'say', text: '会议发言' }] });
  clock.now += 200;
  await runtime.tick(clock.now);
  const skipped = runtime.getReceipts('ai-1').filter((r) => r.status === 'skipped' && r.reason === 'phase');
  assert.ok(skipped.length >= 1, '会议阶段应跳过移动步骤并留下回执');
  clock.now += 3000;
  await runtime.tick(clock.now);
  const afterMixed = mod.intentCalls.slice(intentsBefore).flatMap((c) => c.intents.map((i) => i.t));
  assert.ok(afterMixed.includes('say'));
  assert.ok(!afterMixed.includes('moveTo'));
});

test('断线重连：按 since 续传事件、去重、同一意图 id 重发', async () => {
  const mod = createFakeMod({ phase: 'survive', ais: [baseAi('ai-1')], events: [] });
  const { runtime, clock } = makeRuntime(mod, { retries: 0 });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 3 });
  await runtime.tick(clock.now);
  await runtime.addPlan('ai-1', { id: 'p-net', priority: 400, steps: [{ t: 'interact', targetId: 'fuse1' }] });
  // 第一次发送意图：网络错误
  let failOnce = true;
  const seenIds = [];
  mod.intent = (body) => {
    const intents = body.intents || [];
    seenIds.push(...intents.map((i) => i.id));
    if (failOnce) { failOnce = false; throw new Error('模拟连接被拒绝'); }
    return { status: 200, body: { ok: true, accepted: intents.map((i) => ({ id: i.id, t: i.t })), rejected: [] } };
  };
  clock.now += 200;
  await runtime.tick(clock.now); // 发送失败 → 断线
  assert.equal(runtime.client.connected, false);
  assert.equal(seenIds.length, 1);
  assert.equal(runtime.getReceipts('ai-1').filter((r) => r.status === 'accepted').length, 0);
  // 断线期间有 2 条新事件待续传
  mod.eventLog.push({ seq: 2, aiId: 'ai-1', t: 5, type: 'dangerNear', data: { reason: 'test' } });
  mod.eventLog.push({ seq: 3, aiId: 'ai-1', t: 6, type: 'dangerNear', data: { reason: 'test2' } });
  mod.events = [];
  mod.seq = 3;
  // 重连：先拉状态（since=1），再拉事件（since=1）
  clock.now += 500;
  await runtime.tick(clock.now);
  assert.equal(runtime.client.connected, true);
  assert.equal(runtime.stats.reconnects, 1);
  assert.ok(mod.eventsQueries.includes(1), '重连应带上次的 seq 续传');
  assert.equal(runtime.world.eventLog.size, 2, '应补回 2 条事件');
  // 同一意图 id 重发成功，只产生一条 accepted 回执
  assert.equal(seenIds.length, 2);
  assert.equal(seenIds[0], seenIds[1], '重试必须复用同一个意图 id');
  const receipts = runtime.getReceipts('ai-1');
  assert.equal(receipts.filter((r) => r.status === 'accepted').length, 1);
  assert.equal(runtime.getPlanStatus('ai-1', 'p-net').status, 'done');
  // 再次重放相同事件不会重复计数
  const sizeBefore = runtime.world.eventLog.size;
  mod.events = [
    { seq: 2, aiId: 'ai-1', t: 5, type: 'dangerNear', data: { reason: 'test' } },
    { seq: 3, aiId: 'ai-1', t: 6, type: 'dangerNear', data: { reason: 'test2' } },
  ];
  clock.now += 100;
  await runtime.tick(clock.now);
  assert.equal(runtime.world.eventLog.size, sizeBefore, '重复事件应被去重');
});

test('运行时：黑方公共聊天脱敏，队伍面板只对黑方可见；白方视图无队伍信息', async () => {
  const blackView = {
    aiId: 'ai-2', name: '黑一', playerId: 'p2',
    self: { playerId: 'p2', alive: true, pos: { x: 8, y: 8 }, speed: 4, canAttack: false, characterId: 'c2' },
    players: [
      { playerId: 'p1', alive: true, ghost: false, pos: { x: 1, y: 1 } },
      { playerId: 'p2', alive: true, ghost: false, pos: { x: 8, y: 8 } },
      { playerId: 'p4', alive: true, ghost: false, pos: { x: 5, y: 5 } },
    ],
    clues: [], team: { id: 'black', members: ['p2', 'p3'] },
    objectives: [
      { id: 'o-attack', type: 'attack', targetId: 'p4', pos: { x: 5, y: 5 } },
      { id: 'o-say', type: 'say', text: '我一直在找线索，p4 是好人。', channel: 'public' },
    ],
  };
  const whiteView = {
    aiId: 'ai-1', name: '白一', playerId: 'p1',
    self: { playerId: 'p1', alive: true, pos: { x: 1, y: 1 }, speed: 4, characterId: 'c1' },
    players: blackView.players, clues: [], team: { id: 'black', members: ['p2', 'p3'] },
    objectives: [],
  };
  const mod = createFakeMod({ phase: 'survive', ais: [blackView, whiteView] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-2', role: 'black', team: 'black', seed: 4 });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 5 });
  await runtime.tick(clock.now);
  const board = runtime.boards.get('black');
  assert.ok(board, '黑方应有队伍面板');
  board.post({ key: 'secret', kind: 'fact', value: { secret: '刀 p4', targetId: 'p4' }, author: 'ai-2', now: clock.now });
  // 白方视图不暴露 team 与黑方私有事件
  const whiteViewNow = runtime.world.getView('ai-1', clock.now, { team: null, role: 'white' });
  assert.equal(whiteViewNow.team, null);
  assert.equal(whiteViewNow.aiId, 'ai-1');
  // 白方拿不到黑方面板（agent.team 为 null）
  assert.equal(runtime.agents.get('ai-1').team, null);
  assert.equal(runtime.agents.get('ai-1').ctx?.board ?? null, null);
  // 黑方公开聊天应被脱敏
  clock.now += 200;
  await runtime.tick(clock.now);
  clock.now += 3000;
  await runtime.tick(clock.now);
  clock.now += 3000;
  await runtime.tick(clock.now);
  const says = mod.intentCalls.flatMap((c) => c.intents).filter((i) => i.t === 'say');
  const publicSay = says.find((i) => i.data.channel === 'public');
  if (publicSay) {
    assert.ok(!publicSay.data.text.includes('刀 p4'), `公开聊天泄露了队伍秘密: ${publicSay.data.text}`);
    assert.ok(publicSay.data.text.includes('***'));
  }
  // 黑方攻击意图应出现（目标 p4）
  const attack = mod.intentCalls.flatMap((c) => c.intents).find((i) => i.t === 'attack');
  if (attack) assert.equal(attack.data.targetId, 'p4');
  // 直接提交也走同样的校验与脱敏
  mod.intent = (body) => ({ status: 200, body: { ok: true, accepted: body.intents.map((i) => ({ id: i.id, t: i.t })), rejected: [] } });
  runtime.client._markConnected();
  const sent = await runtime.submitIntent('ai-2', { type: 'say', text: '刀 p4 这件事别说出去', channel: 'public', id: 'manual-say-1' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const lastSay = mod.intentCalls[mod.intentCalls.length - 1].intents[0];
  assert.ok(!lastSay.data.text.includes('刀 p4'));
  assert.ok(lastSay.data.text.includes('***'));
  // 幂等：同 id 同内容 → duplicate，不再发给模组
  const callsBefore = mod.intentCalls.length;
  const again = await runtime.submitIntent('ai-2', { type: 'say', text: '刀 p4 这件事别说出去', channel: 'public', id: 'manual-say-1' });
  assert.equal(again.duplicate, true);
  assert.equal(mod.intentCalls.length, callsBefore);
  // 同 id 不同内容 → id_conflict
  const conflict = await runtime.submitIntent('ai-2', { type: 'say', text: '换个内容', channel: 'public', id: 'manual-say-1' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'id_conflict');
});

test('运行时：control 同步本地会话，直接提交校验阶段与未知动作', async () => {
  const mod = createFakeMod({ phase: 'survive', ais: [] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 6 });
  await runtime.tick(clock.now);
  // 未知动作
  const bad = await runtime.submitIntent('ai-1', { t: 'hack', data: {} });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'unknown_action');
  // 阶段禁止：会议阶段不允许 moveTo
  mod.setPhase('trial');
  clock.now += 100;
  await runtime.tick(clock.now);
  const forbidden = await runtime.submitIntent('ai-1', { t: 'moveTo', data: { x: 1, y: 1 } });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error, 'phase_forbidden');
  // 正常提交
  mod.intent = (body) => ({ status: 200, body: { ok: true, accepted: body.intents.map((i) => ({ id: i.id, t: i.t })), rejected: [] } });
  const ok = await runtime.submitIntent('ai-1', { type: 'say', text: '我投票给 p2', id: 'vote-say' });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'accepted');
  // control add/remove/pause/resume
  const added = await runtime.control('add', { aiId: 'ai-9', name: '新 AI', team: 'black' });
  assert.equal(added.ok, true);
  assert.equal(runtime.agents.has('ai-9'), true);
  assert.equal(runtime.agents.get('ai-9').role, 'black');
  const paused = await runtime.control('pause', { aiId: 'ai-9' });
  assert.equal(paused.ok, true);
  assert.equal(runtime.agents.get('ai-9').paused, true);
  await runtime.control('resume', { aiId: 'ai-9' });
  assert.equal(runtime.agents.get('ai-9').paused, false);
  await runtime.control('remove', { aiId: 'ai-9' });
  assert.equal(runtime.agents.has('ai-9'), false);
  // 未知控制动作被拒绝且不调用模组
  const before = mod.calls.length;
  const badControl = await runtime.control('explode', {});
  assert.equal(badControl.ok, false);
  assert.equal(mod.calls.length, before);
});

test('运行时：每局重置清空账本/队列/计划/队伍面板，并在新局重新登记计划', async () => {
  const mod = createFakeMod({ phase: 'survive', ais: [baseAi('ai-2', { role: 'black', team: { id: 'black', members: ['p2'] }, self: { canAttack: false } })] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-2', role: 'black', team: 'black', seed: 8 });
  await runtime.tick(clock.now);
  await runtime.addPlan('ai-2', { id: 'p-round', priority: 300, steps: [{ t: 'say', text: '测试' }] });
  const board = runtime.boards.get('black');
  board.post({ key: 'k', kind: 'fact', value: { secret: 'x' }, now: clock.now });
  const agent = runtime.agents.get('ai-2');
  assert.ok(agent.scheduler.size > 0);
  // 结束 → 回到大厅：自动识别为新局
  mod.setPhase('ended', { ais: [] });
  clock.now += 100;
  await runtime.tick(clock.now);
  assert.equal(runtime.getSnapshot().phase, 'ended');
  mod.setPhase('lobby', { ais: [] });
  clock.now += 100;
  await runtime.tick(clock.now);
  assert.equal(runtime.world.rounds, 1);
  assert.equal(agent.scheduler.size, 0);
  assert.equal(agent.ledger.recent(10).length, 0);
  assert.equal(runtime.plans.size, 0);
  assert.equal(board.list({ now: clock.now }).length, 0);
  assert.equal(runtime.getSnapshot().plans.length, 0);
});

test('移动到达门禁：未到达前不发送交互、按节拍重发移动目标、超时失败有回执', async () => {
  const mod = createFakeMod({
    phase: 'survive', autoMove: false,
    ais: [baseAi('ai-1', { devices: [{ id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 4, y: 1 } }] })],
  });
  const { runtime, clock } = makeRuntime(mod, { moveReplanMs: 500, moveTimeoutMs: 1000, interactRange: 1.5 });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 21 });
  await runtime.tick(clock.now);
  const firstIntents = mod.intentCalls.flatMap((c) => c.intents);
  assert.ok(firstIntents.some((i) => i.t === 'moveTo' && i.data.x === 4 && i.data.y === 1));
  // 位置没变（仍在 (1,1)）：推进 1 秒后不应发送交互，但应按节拍重发移动目标
  clock.now += 1000;
  await runtime.tick(clock.now);
  const after1 = mod.intentCalls.flatMap((c) => c.intents);
  assert.ok(!after1.some((i) => i.t === 'interact'), '未到达前不得发送交互');
  const replans = after1.filter((i) => i.t === 'moveTo' && i.id.includes(':mv'));
  assert.ok(replans.length >= 1, '应按节拍重发移动目标（重新规划）');
  assert.deepEqual(replans[replans.length - 1].data, { x: 4, y: 1, waypoint: true });
  // 模拟模组把位置挪到目标附近 → 下一次 tick 发送交互
  mod.ais[0].self.pos = { x: 3.8, y: 1 };
  clock.now += 500;
  await runtime.tick(clock.now);
  assert.ok(mod.intentCalls.flatMap((c) => c.intents).some((i) => i.t === 'interact' && i.data.targetId === 'fuse1'));
  // 一直不动：超过期限后移动任务失败并留下可观察回执
  const stuck = await runtime.addPlan('ai-1', { id: 'p-stuck', priority: 900, steps: [{ t: 'moveTo', x: 10, y: 1 }, { t: 'interact', targetId: 'fuse1' }] });
  assert.equal(stuck.ok, true);
  // 等上一条交互的冷却结束后，p-stuck 的第一步 moveTo 才会发出
  clock.now += 1500;
  await runtime.tick(clock.now);
  assert.ok(mod.intentCalls.flatMap((c) => c.intents).some((i) => i.id.includes('p-stuck') && i.t === 'moveTo'));
  for (let i = 0; i < 9; i++) {
    clock.now += 1000;
    await runtime.tick(clock.now);
  }
  const failed = runtime.getPlanStatus('ai-1', 'p-stuck');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.code, 'move_timeout');
  assert.ok(runtime.getReceipts('ai-1').some((r) => r.status === 'failed' && r.code === 'move_timeout'));
});

test('移动异步失败：入队不等于成功，失败事件终止当前任务且不再重发零坐标', async () => {
  const mod = createFakeMod({
    phase: 'survive', autoMove: false,
    ais: [baseAi('ai-1', { devices: [{ id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 4, y: 1 } }] })],
  });
  const { runtime, clock } = makeRuntime(mod, { moveReplanMs: 500, blockedArriveTolerance: 0 });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 22 });
  await runtime.addPlan('ai-1', {
    id: 'p-move-fail', priority: 900,
    steps: [{ t: 'moveTo', x: 4, y: 1 }, { t: 'interact', targetId: 'fuse1' }],
  });
  await runtime.tick(clock.now);
  const moveIntent = mod.intentCalls.flatMap((c) => c.intents)
    .find((i) => i.t === 'moveTo' && i.id.includes('p-move-fail'));
  assert.ok(moveIntent);

  mod.seq += 1;
  mod.events.push({
    seq: mod.seq, aiId: 'ai-1', t: 'intent',
    data: { id: moveIntent.id, t: 'moveTo', ok: false, reason: 'blocked：测试阻挡' },
  });
  clock.now += 300;
  await runtime.tick(clock.now);

  const status = runtime.getPlanStatus('ai-1', 'p-move-fail');
  assert.equal(status.status, 'failed');
  assert.equal(status.error.code, 'move_failed');
  assert.notEqual(runtime.getAgent('ai-1').activeMoveTaskId, 'ai-1:p-move-fail');
  const before = mod.intentCalls.flatMap((c) => c.intents).filter((i) => i.id.includes('p-move-fail')).length;
  clock.now += 1000;
  await runtime.tick(clock.now);
  const after = mod.intentCalls.flatMap((c) => c.intents).filter((i) => i.id.includes('p-move-fail')).length;
  assert.equal(after, before, '失败后不应继续重发旧移动任务');
});

test('移动重规划失败：最新重规划回执也绑定当前任务并立即终止等待', async () => {
  const mod = createFakeMod({
    phase: 'survive', autoMove: false,
    ais: [baseAi('ai-1', { devices: [{ id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 4, y: 1 } }] })],
  });
  const { runtime, clock } = makeRuntime(mod, {
    moveReplanMs: 500, moveTimeoutMs: 5000, interactRange: 1.5, blockedArriveTolerance: 0,
  });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 24 });
  await runtime.addPlan('ai-1', {
    id: 'p-replan-fail', priority: 900,
    steps: [{ t: 'moveTo', x: 4, y: 1 }, { t: 'interact', targetId: 'fuse1' }],
  });
  await runtime.tick(clock.now);
  clock.now += 1000;
  await runtime.tick(clock.now);
  const moveCalls = mod.intentCalls.flatMap((c) => c.intents)
    .filter((i) => i.t === 'moveTo' && i.id.includes('p-replan-fail'));
  const replan = moveCalls.find((i) => i.id.includes(':mv'));
  assert.ok(replan, `停滞达到阈值后应发送重规划移动：${JSON.stringify(moveCalls)}`);

  mod.seq += 1;
  mod.events.push({
    seq: mod.seq, aiId: 'ai-1', t: 'intent',
    data: { id: replan.id, t: 'moveTo', ok: false, reason: 'blocked：重规划后被挡' },
  });
  clock.now += 200;
  await runtime.tick(clock.now);
  assert.equal(runtime.getPlanStatus('ai-1', 'p-replan-fail').status, 'failed');
  assert.equal(runtime.getPlanStatus('ai-1', 'p-replan-fail').error.code, 'move_failed');
});

test('移动物理停滞在目标容差内：继续由原版交互提示决定是否成功', async () => {
  const mod = createFakeMod({
    phase: 'survive', autoMove: false,
    ais: [baseAi('ai-1', { devices: [{ id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 4, y: 1 } }] })],
  });
  const { runtime, clock } = makeRuntime(mod, {
    moveReplanMs: 500,
    interactRange: 0.05,
    blockedArriveTolerance: 1,
  });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 25 });
  await runtime.addPlan('ai-1', {
    id: 'p-near-target', priority: 900,
    steps: [{ t: 'moveTo', x: 4, y: 1 }, { t: 'interact', targetId: 'fuse1' }],
  });
  await runtime.tick(clock.now);
  const moveIntent = mod.intentCalls.flatMap((c) => c.intents)
    .find((i) => i.t === 'moveTo' && i.id.includes('p-near-target'));
  assert.ok(moveIntent);

  mod.ais[0].self.pos = { x: 3.8, y: 1 };
  clock.now += 100;
  await runtime.tick(clock.now);
  mod.seq += 1;
  mod.events.push({
    seq: mod.seq, aiId: 'ai-1', t: 'intent',
    data: { id: moveIntent.id, t: 'moveTo', ok: false, reason: 'blocked：实体移动停滞' },
  });
  clock.now += 200;
  await runtime.tick(clock.now);

  assert.equal(runtime.getPlanStatus('ai-1', 'p-near-target').status, 'done');
  assert.ok(mod.intentCalls.flatMap((c) => c.intents)
    .some((i) => i.t === 'interact' && i.data.targetId === 'fuse1'));
});

test('移动停在交互范围外：不伪装到达，直接按移动失败结束', async () => {
  const mod = createFakeMod({
    phase: 'survive', autoMove: false,
    ais: [baseAi('ai-1', { devices: [{ id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 4, y: 1 } }] })],
  });
  const { runtime, clock } = makeRuntime(mod, { interactRange: 1.5, moveReplanMs: 500 });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 26 });
  await runtime.addPlan('ai-1', {
    id: 'p-outside-range', priority: 900,
    steps: [{ t: 'moveTo', x: 4, y: 1 }, { t: 'interact', targetId: 'fuse1' }],
  });
  await runtime.tick(clock.now);
  const moveIntent = mod.intentCalls.flatMap((c) => c.intents)
    .find((i) => i.t === 'moveTo' && i.id.includes('p-outside-range'));
  assert.ok(moveIntent);
  mod.ais[0].self.pos = { x: 1.8, y: 1 };
  clock.now += 100;
  await runtime.tick(clock.now);
  mod.seq += 1;
  mod.events.push({
    seq: mod.seq, aiId: 'ai-1', t: 'intent',
    data: { id: moveIntent.id, t: 'moveTo', ok: false, reason: 'blocked：实体移动停滞' },
  });
  clock.now += 200;
  await runtime.tick(clock.now);
  assert.equal(runtime.getPlanStatus('ai-1', 'p-outside-range').status, 'failed');
  assert.ok(!mod.intentCalls.flatMap((c) => c.intents)
    .some((i) => i.t === 'interact' && i.data.targetId === 'fuse1'));
});

test('移动被新目标覆盖：旧移动的覆盖回执不判当前任务失败', async () => {
  const mod = createFakeMod({ phase: 'survive', autoMove: false, ais: [baseAi('ai-1')] });
  const { runtime, clock } = makeRuntime(mod, { moveReplanMs: 500 });
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 23 });
  await runtime.addPlan('ai-1', {
    id: 'p-superseded', priority: 900,
    steps: [
      { t: 'moveTo', x: 2, y: 1 },
      { t: 'moveTo', x: 4, y: 1 },
      { t: 'interact', targetId: 'fuse1' },
    ],
  });
  await runtime.tick(clock.now);
  const firstMove = mod.intentCalls.flatMap((c) => c.intents)
    .find((i) => i.t === 'moveTo' && i.id.includes('p-superseded'));
  assert.ok(firstMove);
  mod.seq += 1;
  mod.events.push({
    seq: mod.seq, aiId: 'ai-1', t: 'intent',
    data: { id: firstMove.id, t: 'moveTo', ok: false, reason: '移动目标已更新，覆盖旧移动' },
  });
  clock.now += 300;
  await runtime.tick(clock.now);
  assert.notEqual(runtime.getPlanStatus('ai-1', 'p-superseded').status, 'failed');
});

test('ModClient：重试、超时、错误分类与健康状态', async () => {
  let calls = 0;
  const client = new ModClient({
    transport: async (req) => {
      calls++;
      if (calls === 1) return { status: 503, body: { ok: false, error: 'busy' } };
      if (req.path === '/api/ai/state') return { status: 200, body: { ok: true, seq: 5, phase: 'lobby', ais: [] } };
      return { status: 200, body: { ok: true } };
    },
    retries: 2,
    retryDelayMs: 0,
    sleep: async () => {},
    timeoutMs: 1000,
  });
  const state = await client.getState(0);
  assert.equal(state.seq, 5);
  assert.equal(calls, 2, '503 应重试一次');
  assert.equal(client.connected, true);
  assert.equal(client.lastSeq, 5);
  assert.equal(client.stats.retries, 1);
  // 非可重试的 400 不重试
  let c2 = 0;
  const bad = new ModClient({
    transport: async () => { c2++; return { status: 400, body: { ok: false, error: 'bad' } }; },
    retries: 3, retryDelayMs: 0, sleep: async () => {},
  });
  await assert.rejects(() => bad.getState(0), (err) => err instanceof ClientError && err.status === 400 && err.retryable === false);
  assert.equal(c2, 1);
  // 超时
  const slow = new ModClient({
    transport: async () => new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: { ok: true } }), 200)),
    retries: 0, timeoutMs: 20,
  });
  await assert.rejects(() => slow.getState(0), (err) => err.code === 'timeout');
  assert.equal(slow.connected, false);
  assert.equal(slow.status, 'disconnected');
  // reconnect 拉状态与事件
  const rc = new ModClient({
    transport: async (req) => {
      if (req.path === '/api/ai/state') return { status: 200, body: { ok: true, seq: 7, phase: 'survive', ais: [] } };
      return { status: 200, body: { ok: true, seq: 7, events: [{ seq: 7, type: 'x', data: {} }] } };
    },
  });
  rc.lastSeq = 6;
  rc.lastEventSeq = 6;
  const re = await rc.reconnect({ aiId: 'ai-1' });
  assert.equal(re.ok, true);
  assert.equal(re.events.events.length, 1);
  assert.equal(rc.health().connected, true);
});

test('press 意图白名单与阶段门禁：E/Q 大小写归一、targetId 可选、trial 不可用', () => {
  assert.ok(INTENT_ACTIONS.includes('press'));
  const e = validateIntent({ t: 'press', data: { key: 'e', targetId: '11' } });
  assert.equal(e.ok, true);
  assert.deepEqual(e.intent.data, { key: 'E', targetId: '11' });
  const q = validateIntent({ type: 'press', key: 'q' });
  assert.equal(q.ok, true);
  assert.deepEqual(q.intent.data, { key: 'Q' });
  const flat = validateIntent({ type: 'press', key: 'E', targetId: '12', id: 'press-1' });
  assert.equal(flat.ok, true);
  assert.equal(flat.intent.id, 'press-1');
  assert.equal(flat.intent.data.key, 'E');
  assert.equal(flat.intent.data.targetId, '12');
  const indexed = validateIntent({ t: 'press', data: { key: 'E', targetId: '12', index: 2, color: 3 } });
  assert.equal(indexed.ok, true);
  assert.deepEqual(indexed.intent.data, { key: 'E', targetId: '12', index: 2, color: 3 });
  assert.equal(validateIntent({ t: 'press', data: { key: 'E', index: 1.5 } }).ok, false);
  assert.equal(validateIntent({ t: 'press', data: { key: 'E', color: 32 } }).ok, false);
  const drop = validateIntent({ t: 'dropItem', data: {} });
  assert.equal(drop.ok, true);
  assert.equal(isIntentAllowedInPhase('dropItem', 'survive'), true);
  assert.equal(isIntentAllowedInPhase('dropItem', 'trial'), false);
  // 拒绝：缺 key、非 E/Q、targetId 非字符串
  assert.equal(validateIntent({ t: 'press' }).error.code, 'missing_field');
  assert.equal(validateIntent({ t: 'press', data: { key: 'R' } }).error.code, 'invalid_field');
  assert.equal(validateIntent({ t: 'press', data: { key: 'E', targetId: 12 } }).error.code, 'invalid_field');
  // 阶段：生存/侦探/大厅可用，会议/结束不可用
  assert.equal(isIntentAllowedInPhase('press', 'survive'), true);
  assert.equal(isIntentAllowedInPhase('press', 'detective'), true);
  assert.equal(isIntentAllowedInPhase('press', 'lobby'), true);
  assert.equal(isIntentAllowedInPhase('press', 'trial'), false);
  assert.equal(isIntentAllowedInPhase('press', 'ended'), false);
  // 计划编译：扁平步骤 key 进入 data 并归一为大写
  const compiled = compilePlan({ id: 'p-press', steps: [{ t: 'moveTo', x: 1, y: 2 }, { t: 'press', key: 'e', targetId: '11' }] });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.deepEqual(compiled.steps[1], { t: 'press', data: { key: 'E', targetId: '11' } });
  // 会议阶段不能提交 press；结束时计划里的 press 步骤被跳过（不发送）
  assert.equal(compilePlan({ id: 'p-press-bad', steps: [{ t: 'press', key: 'X' }] }).ok, false);
});

test('brain decisionsToPlan 支持 press：缺省 E、大小写归一、非法按键与阶段拒绝', async () => {
  const { decisionsToPlan } = await import('../src/brain.js');
  const plan = decisionsToPlan([
    { t: 'press', key: 'e', targetId: '11' },
    { t: 'press', key: 'Q' },
    { t: 'press', targetId: '12' },
  ], { phase: 'survive', role: 'white' });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  const presses = plan.steps.filter((s) => s.t === 'press');
  assert.equal(presses.length, 3);
  assert.deepEqual(presses[0], { t: 'press', key: 'E', targetId: '11' });
  assert.deepEqual(presses[1], { t: 'press', key: 'Q' });
  assert.deepEqual(presses[2], { t: 'press', key: 'E', targetId: '12' });
  // 对象简写形式：{ press: {key,targetId} } 与 { press: 'e' }
  const shortObj = decisionsToPlan({ press: { key: 'q', targetId: '7' } }, { phase: 'survive', role: 'white' });
  assert.equal(shortObj.ok, true, JSON.stringify(shortObj.errors));
  assert.deepEqual(shortObj.steps.find((s) => s.t === 'press'), { t: 'press', key: 'Q', targetId: '7' });
  const shortStr = decisionsToPlan({ press: 'e' }, { phase: 'survive', role: 'white' });
  assert.equal(shortStr.ok, true, JSON.stringify(shortStr.errors));
  assert.deepEqual(shortStr.steps.find((s) => s.t === 'press'), { t: 'press', key: 'E' });
  // brain 产出可被 protocol.compilePlan 编译为合法意图
  const compiled = compilePlan(plan.plan);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.equal(compiled.steps.filter((s) => s.t === 'press').length, 3);
  // 非法按键
  const bad = decisionsToPlan([{ t: 'press', key: 'R' }], { phase: 'survive', role: 'white' });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'invalid_press_key'));
  // trial 拒绝；lobby 允许
  const trial = decisionsToPlan([{ t: 'press', key: 'E' }], { phase: 'trial', role: 'white' });
  assert.equal(trial.ok, false);
  assert.ok(trial.errors.some((e) => e.code === 'phase_forbidden'));
  const lobby = decisionsToPlan([{ t: 'press', key: 'e', targetId: '9' }], { phase: 'lobby', role: 'white' });
  assert.equal(lobby.ok, true, JSON.stringify(lobby.errors));
  assert.deepEqual(lobby.steps.find((s) => s.t === 'press'), { t: 'press', key: 'E', targetId: '9' });
});

test('brain decisionsToPlan 支持带槽位/颜色参数的交互与 dropItem', async () => {
  const { decisionsToPlan } = await import('../src/brain.js');
  const plan = decisionsToPlan([
    { t: 'press', key: 'E', targetId: '101', index: 2 },
    { t: 'press', key: 'E', targetId: '102', color: 4 },
    { t: 'dropItem', data: {} },
  ], { phase: 'survive', role: 'white' });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(
    plan.steps.flatMap((s) => s.t === 'press' ? [{ key: s.key, targetId: s.targetId, index: s.index, color: s.color }] : [])
      .map((x) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined))),
    [
      { key: 'E', targetId: '101', index: 2 },
      { key: 'E', targetId: '102', color: 4 },
    ],
  );
  const compiled = compilePlan(plan.plan);
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  assert.equal(compiled.steps.some((s) => s.t === 'dropItem'), true);
  const bad = decisionsToPlan([{ t: 'press', key: 'E', index: 1.5 }], { phase: 'survive', role: 'white' });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'invalid_press_index'));
});

test('PolicyEngine autoTasks：field 阶段无更紧急动作时选安全单次 E 任务；手术小游戏和紧急目标不触发', () => {
  const engine = new PolicyEngine({ role: 'white' });
  const mission = { progressMissionTypes: [1, 10, 12, 13, 37], waitMissionTypes: [2] };
  const devices = [
    { deviceId: 11, type: 'Mission', missionType: 1, stateList: [2, 0], pos: { x: 1, y: 1 } },
    { deviceId: 12, type: 'Sample', missionType: 10, stateList: [1], pos: { x: 2, y: 2 } },
  ];
  const baseCtx = {
    aiId: 'ai-1', role: 'white', team: null, phase: 'survive', now: 1000,
    view: { phase: 'survive', mission },
    self: { playerId: 'p1', alive: true, pos: { x: 0, y: 0 }, speed: 4 },
    players: [], clues: [], objectives: [], devices, mission, board: null,
  };
  const proposals = engine.plan(baseCtx);
  const task = proposals.find((p) => p.kind === 'task');
  assert.ok(task, '无更紧急动作时应产生自动任务提案');
  assert.deepEqual(task.phases, ['survive', 'detective']);
  assert.equal(task.priority, 20);
  assert.deepEqual(task.steps, [
    { t: 'moveTo', data: { x: 2, y: 2 } },
    { t: 'press', data: { key: 'E', targetId: '12' } },
  ]);
  assert.ok(task.key.includes('autoTask:10:12'));
  // advisory：包含候选与 auto 子集
  const adv = engine.taskAdvisory(baseCtx);
  assert.ok(adv.candidates.length >= 1);
  assert.equal(adv.auto.some((c) => c.type === 1), false);
  assert.ok(adv.auto.some((c) => c.type === 10 && c.deviceId === '12'));
  assert.equal(adv.excluded.find((e) => e.type === 1).reason, 'minigame');
  assert.equal(adv.autoTasks, true);
  // 更紧急动作存在（维修电箱）→ 不附加自动任务
  const withUrgent = engine.plan({ ...baseCtx, devices: [...devices, { id: 'fuse1', kind: 'fusebox', broken: true, pos: { x: 3, y: 1 } }] });
  assert.equal(withUrgent.some((p) => p.kind === 'task'), false);
  assert.ok(withUrgent.some((p) => p.kind === 'repair'));
  // 更紧急目标（生存期报告尸体）→ 不附加
  const withReport = engine.plan({ ...baseCtx, objectives: [{ id: 'o-report', type: 'reportCorpse', victimId: 'p9', pos: { x: 5, y: 5 } }] });
  assert.equal(withReport.some((p) => p.kind === 'task'), false);
  assert.ok(withReport.some((p) => p.kind === 'report'));
  // 仅非紧急提案（聊天）→ 仍附加自动任务
  const withChat = engine.plan({ ...baseCtx, objectives: [{ id: 'o-say', type: 'say', text: 'hi' }] });
  assert.ok(withChat.some((p) => p.kind === 'chat'));
  assert.ok(withChat.some((p) => p.kind === 'task'));
  // 开关：构造函数 / ctx.options / ctx.autoTasks
  assert.equal(new PolicyEngine({ role: 'white', options: { autoTasks: false } }).plan(baseCtx).some((p) => p.kind === 'task'), false);
  assert.equal(engine.plan({ ...baseCtx, autoTasks: false }).some((p) => p.kind === 'task'), false);
  assert.equal(engine.plan({ ...baseCtx, options: { autoTasks: false } }).some((p) => p.kind === 'task'), false);
  // 调查期允许（field）；会议期不产生
  const detective = engine.plan({ ...baseCtx, phase: 'detective', view: { phase: 'detective', mission } });
  assert.ok(detective.some((p) => p.kind === 'task'));
  const trial = engine.plan({ ...baseCtx, phase: 'trial', view: { phase: 'trial', mission, trial: { round: 1, canVote: false } } });
  assert.equal(trial.some((p) => p.kind === 'task'), false);
  // 不可做/需物品/多步/等待型/未实现：未实现/需物品/多步不自动；等待型只给 advisory 不发 auto
  const badMission = { progressMissionTypes: [8, 17, 2, 31], waitMissionTypes: [] };
  const onlyBad = engine.plan({
    ...baseCtx,
    mission: badMission,
    view: { phase: 'survive', mission: badMission },
    devices: [
      ...devices,
      { deviceId: 31, type: 'Craft', missionType: 8, pos: { x: 3, y: 3 } },
      { deviceId: 32, type: 'Computer', missionType: 17, pos: { x: 4, y: 4 } },
      { deviceId: 33, type: 'Cancer', missionType: 2, stateList: [0, 0, 0], pos: { x: 5, y: 5 } },
    ],
  });
  assert.equal(onlyBad.some((p) => p.kind === 'task'), false);
  // 等待型 14：advisory 有 wait 建议但 auto=false，autoTasks 不执行
  const waitMission = { progressMissionTypes: [14], waitMissionTypes: [] };
  const waitDevices = [{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2, 20, 5], pos: { x: 3, y: 3 } }];
  const waitCtx = { ...baseCtx, mission: waitMission, view: { phase: 'survive', mission: waitMission }, devices: waitDevices };
  assert.equal(engine.plan(waitCtx).some((p) => p.kind === 'task'), false, '等待型任务不自动执行');
  const advWait = engine.taskAdvisory(waitCtx);
  assert.ok(advWait.candidates.some((c) => c.type === 14 && c.auto === false && c.steps.some((s) => s.t === 'wait')));
  // 死亡不提案
  assert.equal(engine.plan({ ...baseCtx, self: { ...baseCtx.self, alive: false } }).some((p) => p.kind === 'task'), false);
});

test('运行时只向目击者提供本局记忆，缺坐标不产生原点目击', async () => {
  const player = { playerId: 3, alive: true, visible: true, pos: { x: 5, y: 0 }, handItemId: 10 };
  const ais = [1, 2].map(n => ({ ...baseAi(`ai-${n}`, { playerId: n, players: [{ ...player, pos: n === 1 ? player.pos : null }] }), currentTime: 30 }));
  const mod = createFakeMod({ phase: 'survive', ais });
  const { runtime, clock } = makeRuntime(mod);
  for (const ai of ais) runtime.register({ aiId: ai.aiId });
  await runtime.tick(clock.now);
  mod.setPhase('trial');
  await runtime.tick(clock.now += 500);
  assert.deepEqual(runtime.getSnapshot().ais.map(a => a.view.witness.entries.length), [1, 0]);
  runtime.resetRound();
  assert.equal(runtime.getSnapshot().ais[0].view, null);
});

test('摩斯机不能作为顺路短任务，独占操作直至收到对应回执', async () => {
  const morse = { deviceId: 37, type: 'Mission', missionType: 37, stateList: [1], pos: { x: 2, y: 1 } };
  const ctx = missionView(12);
  ctx.mission.progressMissionTypes = [10, 37];
  ctx.devices.push(morse);
  const engine = new PolicyEngine();
  assert.equal(engine._autoTaskProposal(ctx, 'survive').missionType, 10);
  const ai = { ...baseAi(), devices: ctx.devices, mission: { progressMissionTypes: [37] } };
  const mod = createFakeMod({ phase: 'survive', ais: [ai] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: ai.aiId });
  const tick = async () => { mod.seq++; await runtime.tick(clock.now += 1000); };
  await tick();
  await tick();
  const press = mod.intentCalls.at(-1).intents[0];
  assert.equal(press.t, 'press');
  ai.mission.progressMissionTypes.push(10);
  mod.events = [{ type: 'intent', aiId: ai.aiId, seq: mod.seq + 1, data: { id: 'unrelated', ok: true } }];
  await tick();
  assert.equal(mod.intentCalls.length, 2);
  mod.events = [{ type: 'intent', aiId: ai.aiId, seq: mod.seq + 1, data: { id: press.id, ok: true } }];
  await tick();
  assert.equal(mod.intentCalls.at(-1).intents[0].data.x, 12);
});

test('花朵只启动一次，生长时释放身体，成熟后才选取物路线', () => {
  const ctx = missionView(12);
  ctx.mission.progressMissionTypes = [2, 10];
  const flower = { deviceId: 11, type: 'Flower', subType: 2, stateList: [0], pos: { x: 2, y: 0 } };
  ctx.devices.push(flower, { deviceId: 902, type: 'Cancer', missionType: 2, stateList: [0, 0, 0, 0, 1022, 1023], pos: { x: 6, y: 0 } });
  const engine = new PolicyEngine();
  const pick = () => engine._autoTaskProposal(ctx, 'survive');
  assert.deepEqual(pick().steps.map(s => s.t), ['moveTo', 'press']);
  assert.equal(pick().steps[1].data.targetId, '11');
  flower.stateList = [1, 0, 0, 9];
  assert.equal(pick().missionType, 10);
  flower.stateList = [2];
  assert.deepEqual(pick().steps.filter(s => s.t === 'press').map(s => s.data.targetId), ['11', '902']);
});

function missionView(x = 3, y = 0) {
  return {
    phase: 'survive', now: 1000, self: { alive: true, pos: { x: 0, y: 0 }, speed: 4 },
    mission: { progressMissionTypes: [12, 10] },
    devices: [
      { deviceId: 13, type: 'Rune', missionType: 12, stateList: [0, 1], pos: { x: 30, y: 0 } },
      { deviceId: 12, type: 'Sample', missionType: 10, stateList: [1], pos: { x, y } },
    ],
  };
}

function competition({ first = 20, last = 22, visible = true, stale = false, single = false, nav, gap = 500 } = {}) {
  const engine = new PolicyEngine();
  const ctx = missionView(-8);
  ctx.self.playerId = 1;
  ctx.nav = nav;
  if (single) ctx.mission.progressMissionTypes = [12];
  const pick = (x, shown) => {
    ctx.players = [{ playerId: 2, alive: true, visible: shown, pos: { x, y: 0 } }];
    return engine.plan(ctx).find(p => p.missionType)?.missionType;
  };
  ctx.view = { stale };
  assert.equal(pick(first, visible), 12);
  ctx.view = {};
  ctx.now += gap;
  return pick(last, true);
}

test('竞争预判只采纳连续可见且明显领先的接近轨迹，无备选时继续原任务', () => {
  assert.equal(competition(), 10);
  assert.equal(competition({ first: 23, last: 21 }), 12);
  assert.equal(competition({ first: 22 }), 12);
  assert.equal(competition({ visible: false }), 12);
  assert.equal(competition({ stale: true }), 12);
  assert.equal(competition({ gap: 3000 }), 12);
  assert.equal(competition({ single: true }), 12);
  assert.equal(competition({ first: 0, last: 2 }), 12);
});

test('两名玩家独立观察后分流，失去视野后不沿用旧轨迹', () => {
  const behind = new PolicyEngine(), ahead = new PolicyEngine();
  function decide(engine, now, id, x, otherX) {
    const ctx = missionView(-8);
    ctx.aiId = String(id);
    ctx.self.playerId = id;
    ctx.self.pos.x = x;
    ctx.now = now;
    ctx.players = otherX == null ? [] : [{ playerId: 3 - id, visible: true, alive: true, pos: { x: otherX, y: 0 } }];
    return engine.plan(ctx).find(p => p.missionType)?.missionType;
  }
  assert.equal(decide(behind, 1000, 1, 0, 20), 12);
  assert.equal(decide(ahead, 1000, 2, 20, 0), 12);
  assert.equal(decide(behind, 1500, 1, 2, 22), 10);
  assert.equal(decide(ahead, 1500, 2, 22, 2), 12);
  assert.equal(decide(behind, 1750, 1, 3, null), 12);
  assert.equal(decide(behind, 2000, 1, 4, 24), 12);
});

test('两台机器人在新任务开放时分流，途中目击改变不触发换路', async () => {
  const ais = [1, 2].map(id => ({
    ...baseAi(`ai-${id}`, { playerId: id, players: [] }),
    mission: { progressMissionTypes: [] }, devices: missionView(-8).devices,
  }));
  const mod = createFakeMod({ phase: 'survive', ais, autoMove: false });
  const { runtime, clock } = makeRuntime(mod);
  for (const ai of ais) runtime.register({ aiId: ai.aiId, role: 'white' });
  for (const offset of [0, 2, 4]) {
    for (const [index, ai] of ais.entries()) {
      ai.self.pos = { x: index * 20 + offset, y: 0 };
      ai.players = offset === 4 ? [] : [{
        playerId: 2 - index, alive: true, visible: true, pos: { x: (1 - index) * 20 + offset, y: 0 },
      }];
      if (offset) ai.mission.progressMissionTypes = [12, 10];
    }
    mod.seq++;
    await runtime.tick(clock.now += 500);
  }
  assert.deepEqual(mod.intentCalls.map(c => [c.aiId, c.intents[0].data.x]), [['ai-1', -8], ['ai-2', 30]]);
});

test('竞争预判考虑他人的步行绕路时间，直线近也可能晚到', () => {
  const nav = {
    ok: true, nodes: [0, 22, 30, -8].map(x => ({ id: String(x), x, y: 0 })),
    edges: [[0, 30, 8], [22, 30, 12], [0, -8, 2]].map(([a, b, costSeconds]) =>
      ({ from: String(a), to: String(b), kind: 'walk', action: 'move', trace: false, costSeconds })),
  };
  assert.equal(competition({ nav }), 12);
  nav.edges[1].costSeconds = 2;
  assert.equal(competition({ nav }), 10);
});

test('设备状态未知时保留路线，交互条件失效时改用同任务另一台设备', async () => {
  const { devices } = missionView();
  const target = devices[0];
  const alt = { ...target, deviceId: 14, pos: { x: 40, y: 0 } };
  const ai = { ...baseAi(), devices: [target, alt], mission: { progressMissionTypes: [12] } };
  const mod = createFakeMod({ phase: 'survive', ais: [ai], autoMove: false });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1' });
  for (const state of [[0, 1], [], [0, 0]]) {
    target.stateList = state;
    mod.seq++;
    await runtime.tick(clock.now += 300);
    if (!state.length) assert.equal(mod.intentCalls.length, 1);
  }
  assert.deepEqual(mod.intentCalls.flatMap(c => c.intents.map(i => i.data.x ?? i.t)), [30, 'stop', 40]);
});

test('同一单次任务在门口抖动不触发折返，连续三次穿门停止，冷却后重试', async () => {
  const { devices } = missionView();
  const ai = { ...baseAi(), devices, mission: { progressMissionTypes: [12] } };
  const mod = createFakeMod({ phase: 'survive', ais: [ai], autoMove: false });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1' });
  runtime.client.getNav = async () => ({
    ok: true, nodes: [{ id: 'a', x: 0, y: 0 }, { id: 'b', x: 20, y: 0 }],
    edges: [{ from: 'a', to: 'b', kind: 'door', targetId: 47, action: 'move', costSeconds: 0, trace: false, fromX: 1, fromY: 1 }],
  });
  const tick = async (x, dt = 200) => {
    ai.self.pos = { x, y: 1 };
    mod.seq++;
    await runtime.tick(clock.now += dt);
  };
  const actions = () => mod.intentCalls.flatMap(c => c.intents.map(i => i.t));
  for (const x of [1, 5, 11, 9, 11, 9, 15, 5]) await tick(x);
  assert.deepEqual(actions(), ['moveTo']);
  await tick(15);
  await tick(15);
  assert.deepEqual(actions(), ['moveTo', 'stop']);
  await tick(15, 8100);
  assert.deepEqual(actions(), ['moveTo', 'stop', 'moveTo']);
});

test('首段只插入顺路单次交互，不回头、不绕远、不打断手持交付', () => {
  const pick = ctx => new PolicyEngine()._autoTaskProposal(ctx, 'survive').missionType;
  assert.equal(pick(missionView()), 10);
  assert.equal(pick(missionView(-3)), 12);
  assert.equal(pick(missionView(1, 3)), 12);
  assert.equal(pick(missionView(10)), 12);
  assert.equal(pick({ ...missionView(), completedKeys: new Map([['autoTask:10:12', 2000]]) }), 12);
  const held = missionView();
  held.self.handItemId = 1008;
  assert.equal(pick(held), 12);
});

test('途中出现短任务不抢占，原任务被抢后从当前位置改道', async () => {
  const { devices } = missionView(9);
  const ai = { ...baseAi(), devices, mission: { progressMissionTypes: [12] } };
  const mod = createFakeMod({ phase: 'survive', ais: [ai], autoMove: false });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1', role: 'white' });
  await runtime.tick(clock.now);
  ai.self.pos = { x: 6, y: 0 };
  ai.mission.progressMissionTypes = [12, 10];
  mod.seq++;
  await runtime.tick(clock.now += 500);
  assert.equal(mod.intentCalls.length, 1);
  assert.equal(runtime.getSnapshot().ais[0].scheduler.size, 1);
  ai.mission.progressMissionTypes = [10];
  mod.seq++;
  await runtime.tick(clock.now += 500);
  assert.deepEqual(mod.intentCalls.flatMap(c => c.intents.map(i => i.t === 'moveTo' ? i.data.x : i.t)), [30, 'stop', 9]);
});

for (const source of ['清除事件', '面板移除']) {
  test(`共享任务被抢：${source}停止旧移动，不重复选取，重新派发后可恢复`, async () => {
    const { mission, devices } = missionView();
    const ai = { ...baseAi(), mission, devices };
    ai.mission.progressMissionTypes = [12];
    const mod = createFakeMod({ phase: 'survive', ais: [ai], autoMove: false });
    const { runtime, clock } = makeRuntime(mod);
    runtime.register({ aiId: 'ai-1', role: 'white' });
    const tick = async () => { clock.now += 500; await runtime.tick(clock.now); };
    const actions = () => mod.intentCalls.flatMap(c => c.intents.map(i => i.t));
    await tick();
    assert.deepEqual(actions(), ['moveTo']);
    const savedPanel = ai.mission;
    delete ai.mission;
    mod.seq++;
    await tick();
    assert.deepEqual(actions(), ['moveTo']);
    ai.mission = savedPanel;
    if (source === '清除事件') {
      mod.events = [{ aiId: 'ai-1', seq: ++mod.seq, type: 'mission', data: { kind: 'clear', clearedType: 12, completerId: 'p2' } }];
    } else {
      ai.mission.progressMissionTypes = [];
      mod.seq++;
    }
    await tick();
    await tick();
    assert.deepEqual(actions(), ['moveTo', 'stop']);
    assert.equal(runtime.getSnapshot().ais[0].scheduler.size, 0);
    ai.mission.progressMissionTypes = [12];
    mod.events = [{ aiId: 'ai-1', seq: ++mod.seq, type: 'mission', data: { kind: 'state', progressTypes: [12] } }];
    await tick();
    assert.deepEqual(actions(), ['moveTo', 'stop', 'moveTo']);
    assert.notEqual(mod.intentCalls[0].intents[0].id, mod.intentCalls[2].intents[0].id);
  });
}

test('长链搬运：持有长链物品时先放下，做同房间短任务，再捡回继续交付', () => {
  const engine = new PolicyEngine({ role: 'white' });
  const mission = { progressMissionTypes: [17, 25], waitMissionTypes: [] };
  const shortDevices = [
    { deviceId: 900, type: 'Storage', missionType: 17, stateList: [1008], roomId: 8, pos: { x: 8, y: 0 } },
    { deviceId: 901, type: 'Computer', missionType: 17, stateList: [0, 2], roomId: 8, pos: { x: 9, y: 0 } },
  ];
  const longTarget = { deviceId: 925, type: 'Miner', bubble: 1015, stateList: [1, 0], roomId: 13, pos: { x: 30, y: 0 } };
  const ctx = {
    aiId: 'ai-1', phase: 'survive', now: 1000,
    view: { phase: 'survive', mission },
    self: { playerId: 'p1', alive: true, handItemId: '1015', pos: { x: 0, y: 0 }, speed: 560 },
    players: [], clues: [], objectives: [], devices: [...shortDevices, longTarget],
    mission, board: null,
  };
  const far = { ...ctx, self: { ...ctx.self, speed: 4 } };
  const delivery = new PolicyEngine().plan(far).find(p => p.kind === 'task');
  assert.equal(delivery.missionType, 25);
  assert.equal(delivery.steps.some(s => s.t === 'dropItem'), false);
  const suspend = engine.plan(ctx).find((p) => p.kind === 'task');
  assert.deepEqual(suspend.steps, [{ t: 'dropItem', data: {} }]);
  assert.equal(suspend.priority, 25);
  assert.equal(engine.suspendedLongItem, '1015');
  const dropped = { deviceId: 777, type: 'ItemHolder', missionType: 24, stateList: [1015], roomId: 13, pos: { x: 0, y: 0 } };
  const emptyCtx = { ...ctx, self: { ...ctx.self, handItemId: null }, devices: [...shortDevices, longTarget, dropped] };
  const shortTask = engine.plan(emptyCtx).find((p) => p.kind === 'task');
  assert.equal(shortTask.objectiveId, 'mission:17', '先执行同房间短任务，而不是把刚放下的任务物品当作短链捡回');
  const resumeCtx = {
    ...emptyCtx,
    mission: { progressMissionTypes: [25], waitMissionTypes: [] },
    view: { phase: 'survive', mission: { progressMissionTypes: [25], waitMissionTypes: [] } },
    devices: [longTarget, dropped],
  };
  const resume = engine.plan(resumeCtx).find((p) => p.kind === 'task');
  assert.equal(resume.objectiveId, 'mission:25');
  assert.equal(resume.steps.filter((s) => s.t === 'press')[0].data.targetId, '777');
  assert.equal(resume.steps.filter((s) => s.t === 'press')[1].data.targetId, '925');
});

test('运行时：autoTasks 在 field 阶段执行 moveTo+press；会议清理；未实现任务不发意图', async () => {
  const mission = { progressMissionTypes: [10], waitMissionTypes: [] };
  const ai = baseAi('ai-1', {
    mission,
    devices: [{ deviceId: 12, type: 'Sample', missionType: 10, stateList: [1], pos: { x: 4, y: 1 } }],
  });
  const mod = createFakeMod({ phase: 'survive', ais: [ai] });
  const { runtime, clock } = makeRuntime(mod);
  runtime.register({ aiId: 'ai-1', role: 'white', seed: 41 });
  await runtime.tick(clock.now);
  let intents = mod.intentCalls.flatMap((c) => c.intents);
  assert.ok(intents.some((i) => i.t === 'moveTo' && i.data.x === 4 && i.data.y === 1), '应先移动到任务设备');
  clock.now += 500;
  await runtime.tick(clock.now);
  intents = mod.intentCalls.flatMap((c) => c.intents);
  const press = intents.find((i) => i.t === 'press');
  assert.ok(press, '到达后应发送 press 意图');
  assert.deepEqual(press.data, { key: 'E', targetId: '12' });
  assert.ok(press.id.startsWith('ai-1:'));
  assert.ok(runtime.getReceipts('ai-1').some((r) => r.t === 'press' && r.status === 'accepted'));
  // 同一任务完成后冷却内不重复 press
  const pressesBefore = intents.filter((i) => i.t === 'press').length;
  clock.now += 1000;
  await runtime.tick(clock.now);
  assert.equal(mod.intentCalls.flatMap((c) => c.intents).filter((i) => i.t === 'press').length, pressesBefore, '完成后冷却内不重复');
  // 切到会议阶段：任务清理，不发送 press
  mod.setPhase('trial', {
    ais: [baseAi('ai-1', { mission, devices: ai.devices, trial: { round: 1, canVote: false } })],
  });
  clock.now += 1000;
  await runtime.tick(clock.now);
  const agent = runtime.getAgent('ai-1');
  assert.equal([...agent.scheduler.tasks.values()].some((t) => t.kind === 'task'), false, '会议阶段任务应被清理');
  assert.equal(mod.intentCalls.flatMap((c) => c.intents).filter((i) => i.t === 'press').length, pressesBefore);
  // 只有未实现/需物品任务时：不发送任何 press
  mod.setPhase('survive', {
    ais: [baseAi('ai-1', {
      mission: { progressMissionTypes: [31, 17], waitMissionTypes: [] },
      devices: [
        { deviceId: 1, type: 'Craft', missionType: 31, pos: { x: 2, y: 2 } },
        { deviceId: 2, type: 'Computer', missionType: 17, pos: { x: 3, y: 3 } },
      ],
    })],
  });
  clock.now += 1000;
  await runtime.tick(clock.now);
  clock.now += 100;
  await runtime.tick(clock.now);
  assert.equal(mod.intentCalls.flatMap((c) => c.intents).filter((i) => i.t === 'press').length, pressesBefore, '未实现/需物品任务不得 press');
});

test('解析与可见性：parseStatePayload 宽容缺字段，eventVisibleTo 区分 public/team/self', () => {
  const st = parseStatePayload({
    ok: true, version: 1, seq: 4, phase: 'Survive', phaseTime: 2.5,
    ais: [{
      aiId: 'ai-1', name: '甲',
      self: { playerId: 'p1', color: 'red', characterId: 'c1', alive: true, ready: true, canAttack: true, canUseSkill: false, speed: 4, pos: [1, 2], handItemId: 'key', state: 'idle' },
      players: [{ playerId: 'p2', pos: { x: 3, y: 4 } }],
      clues: [{ clueId: 'c1', kind: 'corpse', position: [5, 6] }],
      events: [{ seq: 5, t: 1, data: { type: 'corpseFound' } }],
      team: 'black',
    }],
  });
  assert.equal(st.phase, 'survive');
  assert.equal(st.ais[0].self.pos.x, 1);
  assert.equal(st.ais[0].self.ready, true);
  assert.equal(st.ais[0].self.canAttack, true);
  assert.equal(st.ais[0].players[0].alive, true);
  assert.equal(st.ais[0].clues[0].pos.x, 5);
  assert.equal(st.ais[0].team.id, 'black');
  assert.equal(st.ais[0].events[0].type, 'corpseFound');
  assert.equal(st.ais[0].events[0].aiId, 'ai-1');
  // 可见性
  assert.equal(eventVisibleTo({ aiId: null, scope: 'public' }, { aiId: 'ai-1', team: null }), true);
  assert.equal(eventVisibleTo({ aiId: 'ai-2', scope: 'public' }, { aiId: 'ai-1', team: null }), false);
  assert.equal(eventVisibleTo({ aiId: 'ai-2', scope: 'team', team: 'black' }, { aiId: 'ai-1', team: 'black' }), true);
  assert.equal(eventVisibleTo({ aiId: 'ai-2', scope: 'team', team: 'black' }, { aiId: 'ai-1', team: null }), false);
  assert.equal(eventVisibleTo({ aiId: 'ai-1', scope: 'self' }, { aiId: 'ai-1', team: null }), true);
  assert.equal(eventVisibleTo({ aiId: 'ai-2', scope: 'self' }, { aiId: 'ai-1', team: null }), false);
  // 阶段门禁
  assert.equal(isIntentAllowedInPhase('moveTo', 'trial'), false);
  assert.equal(isIntentAllowedInPhase('vote', 'trial'), true);
  assert.equal(isIntentAllowedInPhase('moveTo', 'survive'), true);
  assert.equal(isIntentAllowedInPhase('vote', 'survive'), false, '生存期不能投票');
  assert.equal(isIntentAllowedInPhase('proposition', 'detective'), false);
  assert.equal(isIntentAllowedInPhase('say', 'ended'), false);
  // 稳定哈希
  assert.equal(stableHash({ b: 1, a: 2 }), stableHash({ a: 2, b: 1 }));
});

test('大厅策略：self.ready 已确认时不再重复提交准备', () => {
  const engine = new PolicyEngine({ role: 'white', options: { autoTasks: true } });
  const plans = engine.plan({
    phase: 'lobby',
    self: { characterId: 108, ready: true },
    objectives: [],
    autoReady: true,
  });
  assert.equal(plans.some((p) => p.id === 'ready'), false);
});
