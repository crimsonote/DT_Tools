// 作用：白方/黑方/黑幕的分阶段行为策略与黑方协作（分工、共享事实、投票计划）；只产出提案，不直接下发意图。
// 策略层（ai-player）
// 白方/黑方/黑幕在五个阶段的行为策略：把观察到的目标（objectives/devices/clues/players）
// 翻译成带优先级与低级意图步骤的提案（proposal），由 runtime 放进优先级调度器执行。
// 个人策略与团队策略分开：PolicyEngine.plan() 是个人策略，syncBoard()/computeVote() 处理黑方协作。

import { normalizePhase, sanitizePublicText } from './protocol.js';
import { buildMoveIntents, euclidean } from './spatial.js';
import { evaluateRequirement, getDefaultTaskPlanner, TaskPlanner } from './tasks.js';
import { planRoute } from './nav.js';
import { approachPointsOf, isLongCarryItem } from './mission-adapters.js';

export const ROLES = Object.freeze(['white', 'black', 'mastermind']);

export const DEFAULT_POLICY_OPTIONS = Object.freeze({
  // 黑方攻击：目标与其他玩家距离超过该值视为“落单”，才在无出刀窗口时主动靠近。
  attackIsolationRadius: 5,
  // 黑方是否在没有 canAttack 窗口时也寻找落单目标（仍要求有队伍名单）。
  seekKill: true,
  // 黑方是否自动搬运尸体；默认不自动，交由 LLM 指定 hidePos 或显式 hideCorpse 目标。
  autoHideCorpse: false,
  // 白方在会议里是否主动发言（只有提供 trialLine 时才发）。
  speakInTrial: false,
  trialLine: null,
  // 白方认领发信机的公共话术（可由上层覆盖）。
  claimLine: null,
  // 地图寻路时每段最大长度（世界单位）。
  maxSegment: 6,
  speedTolerance: 0.1,
  // 没有角色速度信息时的默认移动速度。
  defaultSpeed: 4,
  // 是否允许在 field 阶段、没有更紧急动作时自动规划一个安全的单次 E 任务（无前置物品）。
  autoTasks: true,
  // 黑方是否按设备列表自动剪电箱；测试任务链时可关闭，不影响显式目标。
  autoSabotage: true,
  // 黑方是否在持刀/可击杀时自动追人；测试任务链时可关闭，不影响显式目标。
  autoAttack: true,
  // 自动任务跨房间路线成本模式：fastest / avoidTrace / traceHeavy / avoidWitness。
  taskNavMode: 'fastest',
});

// 不阻止自动任务的“非紧急”提案类型：聊天/纯移动/等待。
const NON_URGENT_KINDS = new Set(['chat', 'move', 'wait']);

function routeStepToIntent(raw) {
  if (!raw || typeof raw !== 'object' || !raw.t) return null;
  if (raw.t === 'moveTo') {
    const x = Number(raw.x ?? raw.data?.x);
    const y = Number(raw.y ?? raw.data?.y);
    return Number.isFinite(x) && Number.isFinite(y)
      ? { t: 'moveTo', data: { x, y, waypoint: true } }
      : null;
  }
  if (raw.t === 'wait') {
    const ms = Number(raw.ms ?? raw.data?.ms);
    return Number.isFinite(ms) ? { t: 'wait', data: { ms: Math.max(0, Math.round(ms)) } } : null;
  }
  if (raw.t === 'press') {
    const key = String(raw.key ?? raw.data?.key ?? 'E').toUpperCase();
    const targetId = raw.targetId ?? raw.data?.targetId;
    if (key !== 'E' && key !== 'Q') return null;
    return { t: 'press', data: { key, ...(targetId != null ? { targetId: String(targetId) } : {}) } };
  }
  if (raw.t === 'useSkill') {
    const data = raw.data && typeof raw.data === 'object'
      ? { ...raw.data }
      : { ...(raw.skill != null ? { skill: raw.skill } : {}), ...(raw.targetId != null ? { targetId: raw.targetId } : {}) };
    return { t: 'useSkill', data };
  }
  if (raw.data && typeof raw.data === 'object') return { t: raw.t, data: { ...raw.data } };
  return null;
}

function validPoint(p) {
  const x = Number(p?.x ?? p?.X);
  const y = Number(p?.y ?? p?.Y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function chooseDoorApproach(edge, u, v, devices) {
  const targetId = String(edge?.targetId ?? '');
  if (!targetId || !Array.isArray(devices)) return null;
  const target = devices.find((d) => d && String(d.deviceId ?? d.id) === targetId);
  const raw = target?.approachPoints ?? target?.ApproachPoints ?? target?.interactPoints ?? target?.InteractPoints;
  if (!Array.isArray(raw) || !raw.length) return null;
  const points = raw.map(validPoint).filter(Boolean);
  if (!points.length) return null;
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const nearSide = points.filter((p) => distance(p, u) <= distance(p, v));
  const pool = nearSide.length ? nearSide : points;
  const others = [];
  for (const device of devices) {
    if (!device || String(device.deviceId ?? device.id) === targetId) continue;
    const list = device.approachPoints ?? device.ApproachPoints ?? device.interactPoints ?? device.InteractPoints;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const p = validPoint(item);
      if (p) others.push(p);
    }
  }
  if (!others.length) return null;
  const clearance = (p) => {
    let best = Infinity;
    for (const q of others) best = Math.min(best, distance(p, q));
    return best;
  };
  const fallback = validPoint({ x: edge?.fromX, y: edge?.fromY }) ?? u;
  const safe = pool.filter((p) => clearance(p) >= 96);
  if (safe.length) {
    safe.sort((a, b) => distance(a, fallback) - distance(b, fallback));
    return safe[0];
  }
  pool.sort((a, b) => clearance(b) - clearance(a) || distance(a, fallback) - distance(b, fallback));
  return pool[0] ?? null;
}

function chooseFarDoorApproach(edge, u, v, devices, near, nav) {
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const targetId = String(edge?.targetId ?? '');
  const target = Array.isArray(devices)
    ? devices.find((d) => d && String(d.deviceId ?? d.id) === targetId)
    : null;
  const raw = target?.approachPoints ?? target?.ApproachPoints ?? target?.interactPoints ?? target?.InteractPoints;
  const points = Array.isArray(raw) ? raw.map(validPoint).filter(Boolean) : [];
  const farSide = points.filter((p) => distance(p, v) < distance(p, u));
  if (farSide.length) {
    farSide.sort((a, b) => distance(a, near) - distance(b, near));
    return farSide[0];
  }
  const reverse = (nav?.edges || []).find((e) =>
    String(e?.kind ?? '') === 'door'
    && String(e?.targetId ?? '') === targetId
    && String(e?.from ?? '') === String(v.id)
    && String(e?.to ?? '') === String(u.id));
  if (reverse) {
    const p = validPoint({ x: reverse.fromX, y: reverse.fromY });
    if (p) return p;
  }
  return null;
}

// 门的接近点可能落在身后或越过终点，侧向偏离超过半个节点间距时保留绕行。
function betweenDoorPoints(point, start, end, u, v) {
  if (!point || !start || !end) return false;
  const dx = v.x - u.x, dy = v.y - u.y;
  const length = Math.hypot(dx, dy);
  if (!length) return false;
  const progress = p => ((p.x - start.x) * dx + (p.y - start.y) * dy) / length;
  const along = progress(point);
  const span = progress(end);
  if (along <= 0 || along >= span) return false;
  const ratio = along / span;
  return Math.hypot(point.x - start.x - ratio * (end.x - start.x),
    point.y - start.y - ratio * (end.y - start.y)) <= length / 2;
}

function compactRouteSteps(route, nav, target, startPos = null, devices = null) {
  const nodes = new Map((nav.nodes ?? []).map((n) => [String(n.id), n]));
  const steps = [];
  let current = startPos ? { x: Number(startPos.x), y: Number(startPos.y) } : null;
  const moveToPoint = (point) => {
    if (!point) return;
    const p = { x: Number(point.x), y: Number(point.y) };
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    if (current && Math.hypot(current.x - p.x, current.y - p.y) <= 0.5) return;
    steps.push({ t: 'moveTo', data: { x: p.x, y: p.y, waypoint: true } });
    current = p;
  };
  const edges = Array.isArray(route.edgeActions) ? route.edgeActions : [];
  for (const edge of edges) {
    const u = nodes.get(String(edge.from));
    const v = nodes.get(String(edge.to));
    if (!u || !v) continue;
    const kind = String(edge.kind ?? '');
    if (kind === 'walk') {
      if (Number(edge.waitMs) > 0) steps.push({ t: 'wait', data: { ms: Math.round(Number(edge.waitMs)) } });
      continue;
    }
    const hasFromX = edge?.fromX !== null && edge?.fromX !== undefined && edge.fromX !== '';
    const hasFromY = edge?.fromY !== null && edge?.fromY !== undefined && edge.fromY !== '';
    const fromX = hasFromX ? Number(edge.fromX) : NaN;
    const fromY = hasFromY ? Number(edge.fromY) : NaN;
    const targetDevice = Array.isArray(devices)
      ? devices.find((d) => d && String(d.deviceId ?? d.id) === String(edge.targetId ?? ''))
      : null;
    const rawDoorState = targetDevice?.stateList?.[0] ?? targetDevice?.state;
    const doorState = rawDoorState === undefined || rawDoorState === null ? NaN : Number(rawDoorState);
    const passThrough = kind === 'door' &&
      (Number.isFinite(doorState) ? doorState === 0 : String(edge.action ?? '').toLowerCase() === 'move');
    const interactionPoint = chooseDoorApproach(edge, u, v, devices);
    if (kind === 'door') {
      const near = interactionPoint
        || (Number.isFinite(fromX) && Number.isFinite(fromY) ? { x: fromX, y: fromY } : { x: Number(u.x), y: Number(u.y) });
      const far = chooseFarDoorApproach(edge, u, v, devices, near, nav);
      if (!passThrough || !betweenDoorPoints(current, near, far ?? v, u, v)) moveToPoint(near);
      if (!passThrough) {
        if (Number(edge.waitMs) > 0) steps.push({ t: 'wait', data: { ms: Math.round(Number(edge.waitMs)) } });
        steps.push({ t: 'press', data: { key: String(edge.key ?? 'E').toUpperCase(), targetId: String(edge.targetId) } });
        steps.push({ t: 'wait', data: { ms: 250 } });
      }
      if (far && (edge !== edges.at(-1) || !betweenDoorPoints(target, current, far, u, v))) moveToPoint(far);
      continue;
    }
    const interaction = interactionPoint
      || (Number.isFinite(fromX) && Number.isFinite(fromY) ? { x: fromX, y: fromY } : null);
    if (!interaction) return null;
    moveToPoint(interaction);
    if (!passThrough) {
      if (Number(edge.waitMs) > 0) steps.push({ t: 'wait', data: { ms: Math.round(Number(edge.waitMs)) } });
      steps.push({ t: 'press', data: { key: String(edge.key ?? 'E').toUpperCase(), targetId: String(edge.targetId) } });
      if (kind === 'cabinet') {
        steps.push({ t: 'useSkill', data: { skill: edge.skill ?? 'MindControl', targetId: String(edge.targetId) } });
        if (edge.exitTargetId != null) {
          steps.push({ t: 'press', data: { key: 'E', targetId: String(edge.exitTargetId) } });
        }
      }
    }
    if (!passThrough && ['walk', 'door', 'operatingDoor', 'cabinet'].includes(kind)) current = { x: Number(v.x), y: Number(v.y) };
    else if (['portal', 'leverTeleport', 'warp'].includes(kind)) current = { x: Number(v.x), y: Number(v.y) };
  }
  if (!edges.length) {
    // No edges means start and goal resolved to the same coarse node.
    current = null;
  }
  if (current && Math.hypot(current.x - target.x, current.y - target.y) <= 0.5) return steps;
  steps.push({ t: 'moveTo', data: { x: target.x, y: target.y, waypoint: true } });
  return steps;
}

/**
 * 把提案开头连续的 moveTo 航点替换成当前导航图的完整路线。
 * nav=undefined 表示旧运行时/离线策略环境，保留原步骤；nav=null 表示真实运行时尚未拿到图，暂缓提案。
 */
export function routeLeadingMoveSteps(steps, { self = {}, role = 'white', phase = 'survive', nav = undefined, mode = 'fastest', devices = null } = {}, travel = null) {
  const original = (Array.isArray(steps) ? steps : []).map((s) => ({ t: s.t, data: { ...(s.data ?? {}) } }));
  let moveEnd = 0;
  while (moveEnd < original.length && original[moveEnd].t === 'moveTo') moveEnd++;
  if (moveEnd === 0) return original;
  if (nav === undefined) return original;
  if (!nav || nav.ok === false || !Array.isArray(nav.nodes) || !Array.isArray(nav.edges)) return null;
  const target = {
    x: Number(original[moveEnd - 1].data?.x),
    y: Number(original[moveEnd - 1].data?.y),
  };
  if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) return null;
  const route = planRoute({
    graph: nav,
    from: self?.pos ?? null,
    to: target,
    self: { ...(self ?? {}), role, phase },
    mode,
    options: { maxSpeed: Number(self?.speed) > 0 ? Number(self.speed) : 560, tolerance: 0.5 },
  });
  if (!route.ok) return null;
  if (travel) {
    travel.doors = route.edgeActions.filter(e => e.kind === 'door');
    travel.seconds = route.etaSeconds + travel.doors.filter(e => e.action !== 'move').length * 0.25;
    travel.special = route.edgeActions.some(e => !['door', 'walk'].includes(e.kind));
  }
  const compacted = compactRouteSteps(route, nav, target, self?.pos ?? null, devices);
  if (!Array.isArray(compacted)) return null;
  return [...compacted, ...original.slice(moveEnd)];
}

const ASSIGNABLE_TYPES = new Set([
  'repairFusebox', 'repair', 'sabotageFusebox', 'sabotage', 'destroyEvidence', 'destroyClue',
  'destroySilhouette', 'hideCorpse', 'carryCorpse', 'setTrap', 'trap', 'photo', 'collectEvidence',
  'investigateClue', 'investigate', 'identifySuspect', 'claimTransmitter', 'leaveTrace', 'disruptTimeline',
]);

// 只能在生存期自动派生/提交的目标：调查期服务端会拒绝这些动作（搜尸/报告/出刀/剪电箱）。
// 白方的 repairFusebox、claimTransmitter、identifySuspect，黑方的 destroyEvidence、hideCorpse、
// setTrap、disruptTimeline 不受此表影响（调查期仍维持，交给模组最终校验）。
const SURVIVE_ONLY_TYPES = new Set([
  'attack', 'kill', 'sabotageFusebox', 'sabotage', 'searchCorpse', 'discoverCorpse', 'reportCorpse', 'report',
]);

function numberOr(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

/**
 * 策略引擎：一个 AI 一个实例。
 * ctx（由 runtime 构造）: {aiId, role, team, phase, phaseTime, now, view, self, players, clues,
 *   objectives, devices, corpses, trial, board, map, rng, pacer, flags, vars, recentEvents}
 */
export class PolicyEngine {
  constructor({ role = 'white', team = null, options = {} } = {}) {
    this.role = ROLES.includes(role) ? role : 'white';
    this.team = this.role === 'white' ? null : (team ?? 'black');
    this.options = { ...DEFAULT_POLICY_OPTIONS, ...(options || {}) };
    this.taskPlanner = options.taskPlanner instanceof TaskPlanner ? options.taskPlanner : null;
    this.longCarryItems = new Map();
    this.carryKindById = new Map();
    this.suspendedLongItem = null;
    this.resumedLongItems = new Set();
  }

  get isBlack() {
    return this.role !== 'white';
  }

  describe() {
    return {
      role: this.role,
      team: this.team,
      autoTasks: this.options.autoTasks !== false,
      autoSabotage: this.options.autoSabotage !== false,
      autoAttack: this.options.autoAttack !== false,
      phases: {
        lobby: ['pick', 'ready'],
        survive: this.isBlack
          ? ['destroyEvidence', 'hideCorpse', 'sabotageFusebox', 'setTrap', 'attack', 'disruptTimeline', 'teamSync']
          : ['repairFusebox', 'searchCorpse', 'reportCorpse', 'leaveTrace', 'claimTransmitter', 'identifySuspect', 'collectEvidence'],
        detective: this.isBlack
          ? ['destroyEvidence', 'hideCorpse', 'setTrap', 'disruptTimeline', 'teamSync']
          : ['repairFusebox', 'claimTransmitter', 'identifySuspect', 'collectEvidence'],
        trial: ['proposition', 'photo', 'say', 'vote'],
        ended: [],
      },
    };
  }

  // ---- 队伍名单 ----

  /** 返回队伍成员 playerId 的字符串集合（含自己）；名单未知时只含自己。 */
  teamMemberIds(ctx) {
    const out = new Set();
    const selfId = ctx.aiId ?? ctx.self?.playerId ?? null;
    const add = (v) => {
      if (v == null) return;
      const id = typeof v === 'object' ? (v.playerId ?? v.id) : v;
      if (id != null) out.add(String(id));
    };
    const roster = ctx.teamMembers ?? ctx.view?.team?.members ?? ctx.view?.team?.memberIds ?? ctx.team?.members ?? null;
    if (Array.isArray(roster)) for (const m of roster) add(m);
    if (selfId != null) add(selfId);
    return out;
  }

  // ---- 黑方协作（队伍面板） ----

  /**
   * 把个人观察到的事实写入队伍面板并协调分工/投票计划。
   * 只在 ctx.board 存在且是黑方时生效；白方不接触队伍面板。
   */
  syncBoard(ctx) {
    if (!this.isBlack) return;
    const board = ctx.board;
    if (!board) return;
    const now = ctx.now ?? 0;
    const selfId = ctx.aiId ?? ctx.self?.playerId ?? null;
    const self = ctx.self || {};
    const phase = normalizePhase(ctx.phase ?? ctx.view?.phase, 'lobby');
    // 1) 共享自身事实（是否存活、是否有出刀窗口、位置）
    board.post({
      key: `fact:${selfId}`,
      kind: 'fact',
      value: { aiId: selfId, playerId: self.playerId ?? null, alive: self.alive !== false, canAttack: !!self.canAttack, pos: self.pos ?? null, phase, at: now },
      author: selfId,
      ttlMs: 15000,
      now,
    });
    if (self.canAttack) {
      board.post({
        key: 'killWindow',
        kind: 'killWindow',
        value: { aiId: selfId, pos: self.pos ?? null, at: now },
        author: selfId,
        ttlMs: 8000,
        now,
      });
    }
    // 2) 危险标记
    for (const o of ctx.objectives ?? []) {
      if ((o.type === 'danger' || o.type === 'hazard') && o.pos) {
        board.markDanger({
          id: o.id ?? `${Math.round(o.pos.x)}_${Math.round(o.pos.y)}`,
          pos: o.pos,
          reason: o.reason ?? 'danger',
          author: selfId,
          now,
        });
      }
    }
    // 3) 分工
    this._assignJobs(ctx);
    // 4) 投票计划（仅会议阶段）
    if (phase === 'trial') this._syncVotePlan(ctx);
  }

  _assignJobs(ctx) {
    const board = ctx.board;
    const now = ctx.now ?? 0;
    const phase = normalizePhase(ctx.phase ?? ctx.view?.phase, 'lobby');
    const jobs = [];
    for (const o of ctx.objectives ?? []) {
      const type = String(o.type ?? o.action ?? '');
      if (!ASSIGNABLE_TYPES.has(type)) continue;
      if (phase !== 'survive' && SURVIVE_ONLY_TYPES.has(type)) continue;
      if (o.role && o.role !== this.role) continue;
      const id = o.id ?? `${type}:${o.targetId ?? o.clueId ?? o.victimId ?? ''}`;
      if (!id) continue;
      jobs.push({ id: String(id), priority: numberOr(o.priority, 50) });
    }
    if (!jobs.length) return;
    const players = ctx.players ?? [];
    const alive = new Set(players.filter((p) => p && p.alive !== false && !p.ghost && p.playerId != null).map((p) => String(p.playerId)));
    const selfId = String(ctx.aiId ?? ctx.self?.playerId ?? '');
    const teamIds = this.teamMemberIds(ctx);
    // 队伍名单是 playerId；分工要落到 aiId 上：用各 AI 在面板上登记的 fact 做映射。
    const idByPlayer = new Map();
    for (const f of board.list({ kind: 'fact', now })) {
      const v = f.value;
      if (v && v.playerId != null && v.aiId != null) idByPlayer.set(String(v.playerId), String(v.aiId));
    }
    const members = [...teamIds].filter((id) => alive.size === 0 || alive.has(id)).map((pid) => idByPlayer.get(pid) ?? pid);
    if (selfId && !members.includes(selfId)) members.push(selfId);
    if (!members.length) return;
    members.sort();
    const existing = board.assignments(now);
    const load = new Map(members.map((m) => [m, 0]));
    for (const who of Object.values(existing)) if (load.has(who)) load.set(who, load.get(who) + 1);
    jobs.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    for (const job of jobs) {
      if (existing[job.id] && members.includes(existing[job.id])) continue;
      const who = members.slice().sort((a, b) => (load.get(a) - load.get(b)) || a.localeCompare(b))[0];
      board.assign({ task: job.id, aiId: who, author: selfId, now, ttlMs: 120000 });
      existing[job.id] = who;
      load.set(who, load.get(who) + 1);
    }
  }

  _syncVotePlan(ctx) {
    const board = ctx.board;
    const now = ctx.now ?? 0;
    const view = ctx.view ?? {};
    const trial = ctx.trial ?? view.trial ?? {};
    const round = Number(trial.round ?? trial.voteRound ?? view.vote?.round ?? 1) || 1;
    const plan = board.get('votePlan', now)?.value ?? null;
    if (plan && plan.round === round) return;
    const selfId = String(ctx.aiId ?? ctx.self?.playerId ?? '');
    const players = ctx.players ?? [];
    const teamIds = this.teamMemberIds(ctx);
    const candidates = players
      .filter((p) => p && p.alive !== false && !p.ghost && p.playerId != null)
      .filter((p) => String(p.playerId) !== selfId && !teamIds.has(String(p.playerId)));
    candidates.sort((a, b) => {
      const sa = numberOr(a.suspicion ?? a.suspectScore, a.suspicious ? 1 : 0);
      const sb = numberOr(b.suspicion ?? b.suspectScore, b.suspicious ? 1 : 0);
      return sb - sa || String(a.playerId).localeCompare(String(b.playerId));
    });
    const explicit = (ctx.objectives ?? []).find((o) => o.type === 'vote');
    let target = explicit?.targetId ?? null;
    const firstVote = board.get('vote:first', now)?.value ?? null;
    if (round >= 2) {
      target = plan?.revoteTarget ?? firstVote?.targetId ?? plan?.targetId ?? target ?? candidates[0]?.playerId ?? null;
    }
    if (target == null) target = candidates[0]?.playerId ?? null;
    if (target == null) return;
    board.post({
      key: 'votePlan',
      kind: 'votePlan',
      value: { round, targetId: String(target), revoteTarget: String(target), by: ctx.aiId ?? null, at: now },
      author: ctx.aiId ?? null,
      ttlMs: 180000,
      now,
    });
  }

  /** 白方/黑方通用的投票决策；黑方在二次投票时“顺投”队伍首票。 */
  computeVote(ctx) {
    const view = ctx.view ?? {};
    const trial = ctx.trial ?? view.trial ?? {};
    const round = Number(trial.round ?? trial.voteRound ?? view.vote?.round ?? 1) || 1;
    const explicit = (ctx.objectives ?? []).find((o) => o.type === 'vote' && (!o.aiId || o.aiId === ctx.aiId));
    if (explicit) {
      if (explicit.skip) return { skip: true };
      if (explicit.targetId != null) return { targetId: String(explicit.targetId) };
    }
    const selfId = ctx.self?.playerId ?? view.playerId ?? null;
    const players = ctx.players ?? [];
    const alive = players.filter((p) => p && p.alive !== false && !p.ghost && p.playerId != null && String(p.playerId) !== String(selfId));
    if (this.isBlack) {
      const board = ctx.board;
      const now = ctx.now ?? 0;
      const teamIds = this.teamMemberIds(ctx);
      const plan = board?.get?.('votePlan', now)?.value ?? null;
      const first = board?.get?.('vote:first', now)?.value ?? null;
      if (round >= 2) {
        // 二次投票：双黑顺投——跟随队伍首票 / 当前票型
        const target = plan?.revoteTarget ?? first?.targetId ?? plan?.targetId ?? null;
        if (target != null) return { targetId: String(target) };
      }
      if (plan && plan.round === round && plan.targetId != null) return { targetId: String(plan.targetId) };
      const candidates = alive.filter((p) => !teamIds.has(String(p.playerId)));
      if (!candidates.length) return { skip: true };
      candidates.sort((a, b) => {
        const sa = numberOr(a.suspicion ?? a.suspectScore, a.suspicious ? 1 : 0);
        const sb = numberOr(b.suspicion ?? b.suspectScore, b.suspicious ? 1 : 0);
        return sb - sa || String(a.playerId).localeCompare(String(b.playerId));
      });
      return { targetId: String(candidates[0].playerId) };
    }
    // 白方：投最可疑者；无线索则跳过
    if (!alive.length) return { skip: true };
    const scored = alive
      .map((p) => ({ p, s: numberOr(p.suspicion ?? p.suspectScore, p.suspicious ? 1 : 0) }))
      .sort((a, b) => b.s - a.s || String(a.p.playerId).localeCompare(String(b.p.playerId)));
    if (scored[0].s > 0) return { targetId: String(scored[0].p.playerId) };
    return { skip: true };
  }

  // ---- 个人策略入口 ----

  plan(ctx) {
    const phase = normalizePhase(ctx.phase ?? ctx.view?.phase, 'lobby');
    this._observePlayers(ctx, phase);
    let list = [];
    if (phase === 'ended') return [];
    if (phase === 'lobby') list = this._lobby(ctx);
    else if (phase === 'trial') list = this._trial(ctx, phase);
    else list = this._field(ctx, phase);
    // 去重（同 id 只留第一个）并过滤空步骤
    const seen = new Set();
    const out = [];
    for (const p of list) {
      if (!p || !Array.isArray(p.steps) || !p.steps.length) continue;
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      out.push(p);
    }
    return out;
  }

  _lobby(ctx) {
    const out = [];
    const self = ctx.self || {};
    const characterId = self.characterId ?? null;
    const pick = this.options.pickCharacterId ?? (ctx.objectives ?? []).find((o) => o.type === 'pick')?.characterId;
    const pickPending = pick != null && String(pick) !== String(characterId ?? '');
    // 准备会锁角：服务端只在 Lobby 且未 ready 时接受换角。
    // 有未完成的选角目标时先取消准备，下一 tick 再选角，选完才准备。
    if (pickPending && self.ready === true) {
      out.push({
        id: 'unready', key: 'ready', kind: 'ready', title: '取消准备',
        urgency: 0.5, tags: ['ready', 'lobby'],
        steps: [{ t: 'ready', data: { ready: false } }],
        cooldownMs: 1000,
      });
      return out;
    }
    if (pickPending) {
      out.push({
        id: `pick:${pick}`, key: 'pick', kind: 'pick', title: '选择角色',
        urgency: 0.4, tags: ['pick', 'lobby'],
        steps: [{ t: 'pick', data: { characterId: String(pick) } }],
        cooldownMs: 5000,
      });
    }
    if (self.ready !== true && ctx.autoReady !== false && !pickPending) {
      out.push({
        id: 'ready', key: 'ready', kind: 'ready', title: '准备',
        urgency: 0.3, tags: ['ready', 'lobby'],
        steps: [{ t: 'ready', data: { ready: true } }],
        cooldownMs: 5000,
      });
    }
    return out;
  }

  _trial(ctx, phase) {
    const out = [];
    const view = ctx.view ?? {};
    const self = ctx.self || {};
    const objectives = ctx.objectives ?? [];
    const now = ctx.now ?? 0;
    // 1) 命题 / 照片 / 发言：来自 objectives
    for (const o of objectives) {
      const p = this._buildObjectiveProposal(ctx, o, phase);
      if (p) out.push(p);
    }
    // 2) 会议发言（可选话术；公开文本由 runtime 再做一次秘密脱敏）
    if (this.options.speakInTrial && this.options.trialLine) {
      out.push({
        id: 'trial:speak', key: 'trial:speak', kind: 'chat', title: '会议发言',
        urgency: 0.5, tags: ['chat', 'trial'], cooldownMs: 30000,
        steps: [{ t: 'say', data: { text: sanitizePublicText(String(this.options.trialLine), ctx.board?.secrets?.(now) ?? []), channel: 'public' } }],
      });
    }
    // 3) 投票（每个投票轮次只投一次；已投过则跳过）
    const trial = ctx.trial ?? view.trial ?? {};
    const round = Number(trial.round ?? trial.voteRound ?? view.vote?.round ?? 1) || 1;
    const alreadyVoted = view.vote?.voted === true || trial.voted === true || self.voted === true || view.voteRecords?.some?.((v) => String(v.aiId ?? v.playerId) === String(ctx.aiId));
    const canVote = trial.canVote !== false && view.vote?.canVote !== false;
    if (!alreadyVoted && canVote) {
      const vote = this.computeVote(ctx);
      const voteKey = `vote:round:${round}`;
      const targetLabel = vote.skip ? 'skip' : vote.targetId;
      out.push({
        id: `vote:${round}:${targetLabel}`, key: voteKey, kind: 'vote', title: `第 ${round} 轮投票`,
        urgency: 0.8, tags: ['vote', 'trial'], cooldownMs: 0,
        steps: [{ t: 'vote', data: vote.skip ? { skip: true } : { targetId: String(vote.targetId) } }],
      });
    }
    return out;
  }

  _field(ctx, phase) {
    const view = ctx.view ?? {};
    const self = ctx.self || {};
    const objectives = Array.isArray(ctx.objectives) ? ctx.objectives : (Array.isArray(view.objectives) ? view.objectives : []);
    const isBlack = this.isBlack;
    const now = ctx.now ?? 0;
    const assignments = isBlack && ctx.board ? ctx.board.assignments(now) : {};
    const existing = new Set();
    const out = [];
    const push = (p) => {
      if (!p) return;
      existing.add(p.key);
      out.push(p);
    };

    // 1) 显式目标
    for (const o of objectives) {
      const type = String(o.type ?? o.action ?? '');
      if (o.phase && !(Array.isArray(o.phase) ? o.phase : [o.phase]).map((x) => normalizePhase(x, null)).includes(phase)) continue;
      if (phase !== 'survive' && SURVIVE_ONLY_TYPES.has(type)) continue;
      if (o.role && o.role !== this.role) continue;
      const baseKey = String(o.id ?? `${type}:${o.targetId ?? o.clueId ?? o.victimId ?? o.playerId ?? ''}`);
      if (isBlack && assignments[baseKey] && String(assignments[baseKey]) !== String(ctx.aiId)) continue;
      push(this._buildObjectiveProposal(ctx, o, phase));
    }

    // 2) 设备派生（只在没有显式目标时）
    for (const d of ctx.devices ?? view.devices ?? []) {
      if (!d || typeof d !== 'object') continue;
      const id = d.id ?? d.deviceId ?? d.targetId;
      if (id == null) continue;
      const kind = String(d.kind ?? d.type ?? '').toLowerCase();
      const pos = d.pos ?? d.position ?? null;
      if (kind === 'fusebox' || kind === 'fuse' || kind === 'electric' || kind === 'generator') {
        const broken = d.broken === true || d.needsRepair === true || d.repaired === false || d.working === false || d.state === 'broken';
        const working = d.working === true || d.repaired === true || d.broken === false || d.state === 'working' || d.state === 'ok';
        if (isBlack) {
          const key = `sabotageFusebox:${id}`;
          // 调查期服务端拒绝剪电箱：自动派生只在生存期
          if (this.options.autoSabotage !== false && phase === 'survive' && !broken && working && !existing.has(key)) {
            push(this._buildObjectiveProposal(ctx, { type: 'sabotageFusebox', targetId: id, pos, id: key }, phase));
          }
        } else {
          const key = `repairFusebox:${id}`;
          if (broken && !existing.has(key)) {
            push(this._buildObjectiveProposal(ctx, { type: 'repairFusebox', targetId: id, pos, id: key }, phase));
          }
        }
      } else if (kind === 'transmitter' || kind === 'radio') {
        const key = `claimTransmitter:${id}`;
        if (!isBlack && this.options.claimLine && d.claimed !== true && d.owner == null && !existing.has(key)) {
          push(this._buildObjectiveProposal(ctx, { type: 'claimTransmitter', targetId: id, pos, id: key, say: this.options.claimLine }, phase));
        }
      } else if (kind === 'trap' || kind === 'trapPoint') {
        const key = `setTrap:${id}`;
        if (isBlack && this.options.autoSabotage !== false && d.set !== true && !existing.has(key)) {
          push(this._buildObjectiveProposal(ctx, { type: 'setTrap', targetId: id, pos, id: key }, phase));
        }
      }
    }

    // 3) 线索派生
    for (const c of ctx.clues ?? view.clues ?? []) {
      if (!c || typeof c !== 'object') continue;
      const clueId = c.clueId ?? c.id;
      if (clueId == null) continue;
      const kind = String(c.kind ?? c.type ?? 'clue').toLowerCase();
      const pos = c.pos ?? c.position ?? null;
      const victimId = c.victimId ?? c.playerId ?? clueId;
      if (isBlack) {
        if (c.destroyed === true || c.destroyable === false) continue;
        const type = kind === 'silhouette' ? 'destroySilhouette' : 'destroyEvidence';
        const key = `${type}:${clueId}`;
        if (!existing.has(key)) push(this._buildObjectiveProposal(ctx, { type, clueId, targetId: clueId, pos, id: key }, phase));
      } else if (kind === 'corpse' || kind === 'body') {
        // 白方搜尸/报告只在生存期自动派生；调查期不再自动生成报告尸体
        if (phase !== 'survive') continue;
        if (c.discovered !== true) {
          const key = `searchCorpse:${clueId}`;
          if (!existing.has(key)) push(this._buildObjectiveProposal(ctx, { type: 'searchCorpse', victimId, pos, id: key }, phase));
        } else if (c.reported !== true) {
          const key = `reportCorpse:${clueId}`;
          if (!existing.has(key)) push(this._buildObjectiveProposal(ctx, { type: 'reportCorpse', victimId, pos, id: key }, phase));
        }
      }
    }

    // 3.5) 尸体公开状态派生
    for (const c of (ctx.corpses ?? view.corpses ?? [])) {
      if (!c || typeof c !== 'object') continue;
      const victimId = c.victimId ?? c.playerId ?? c.corpseId;
      if (victimId == null) continue;
      const pos = c.pos ?? c.position ?? null;
      if (isBlack) {
        if (!this.options.autoHideCorpse || c.reported === true) continue;
        const key = `hideCorpse:${victimId}`;
        if (!existing.has(key)) push(this._buildObjectiveProposal(ctx, { type: 'hideCorpse', victimId, pos, id: key }, phase));
      } else if (phase !== 'survive') {
        // 白方调查期不自动搜尸/报告
        continue;
      } else if (c.discovered !== true) {
        const key = `searchCorpse:${victimId}`;
        if (!existing.has(key)) push(this._buildObjectiveProposal(ctx, { type: 'searchCorpse', victimId, pos, id: key }, phase));
      } else if (c.reported !== true) {
        const key = `reportCorpse:${victimId}`;
        if (!existing.has(key)) push(this._buildObjectiveProposal(ctx, { type: 'reportCorpse', victimId, pos, id: key }, phase));
      }
    }

    // 4) 白方识别可疑玩家
    if (!isBlack) {
      for (const p of ctx.players ?? view.players ?? []) {
        if (!p || p.alive === false || p.ghost) continue;
        if (String(p.playerId) === String(self.playerId)) continue;
        if (p.suspicious === true || p.suspect === true) {
          const key = `identifySuspect:${p.playerId}`;
          if (!existing.has(key)) {
            push(this._buildObjectiveProposal(ctx, { type: 'identifySuspect', targetId: p.playerId, pos: p.pos, id: key }, phase));
          }
        }
      }
    }

    // 5) 黑方寻找出刀机会（已有同目标攻击提案时不重复）
    if (isBlack && phase === 'survive') {
      const attack = this._attackProposal(ctx);
      if (attack && !existing.has(attack.key)) {
        const targetId = attack.steps[attack.steps.length - 1]?.data?.targetId;
        const already = out.some((p) => p.kind === 'attack' && p.steps[p.steps.length - 1]?.data?.targetId === targetId);
        if (!already) push(attack);
      }
    }

    // 6) 可选自动任务（任务面板安全子集）：只在没有更紧急动作时附加一个单次 E 任务；
    //    等待型/需物品/小游戏/多步任务不会进入这里（TaskPlanner 自动子集已排除）。
    if (this._autoTasksEnabled(ctx) && !out.some((p) => !NON_URGENT_KINDS.has(p.kind))) {
      const taskProposal = this._autoTaskProposal(ctx, phase);
      if (taskProposal && !existing.has(taskProposal.key)) push(taskProposal);
    }
    return out;
  }

  // ---- 可选自动任务（taskCatalog.json / TaskPlanner） ----

  _autoTasksEnabled(ctx) {
    const override = ctx?.options?.autoTasks ?? ctx?.autoTasks;
    if (override !== undefined) return override !== false;
    return this.options.autoTasks !== false;
  }

  _planner() {
    return this.taskPlanner || getDefaultTaskPlanner();
  }

  _observePlayers(ctx, phase) {
    const previous = this.observerId === ctx.aiId ? this.observedPlayers : null;
    this.observerId = ctx.aiId;
    const current = new Map();
    this.observedPlayers = current;
    if (ctx.view?.stale || !['survive', 'detective'].includes(phase)) return;
    for (const player of ctx.players ?? []) {
      const pos = validPoint(player?.pos);
      if (!pos || player.visible !== true || player.alive === false || player.ghost || player.isSpectator ||
          player.playerId == null || String(player.playerId) === String(ctx.self?.playerId)) continue;
      const id = String(player.playerId);
      const old = previous?.get(id);
      const dt = (ctx.now - old?.at) / 1000;
      const prior = old && old.phase === phase && old.round === ctx.view?.roundId && dt > 0 && dt <= 1.5 ? old.pos : null;
      current.set(id, { pos, prior, dt, at: ctx.now, phase, round: ctx.view?.roundId });
    }
  }

  _competed(ctx, target, speed, travel) {
    if (!this.observedPlayers?.size || !target || travel.special) return false;
    const origin = validPoint(ctx.self?.pos);
    if (!origin) return false;
    const ownEta = Math.max(travel.seconds ?? 0, euclidean(origin, target) / speed);
    for (const { pos, prior, dt, at } of this.observedPlayers.values()) {
      if (!prior || at !== ctx.now) continue;
      const moved = euclidean(prior, pos);
      const distance = euclidean(pos, target);
      const gain = euclidean(prior, target) - distance;
      if (moved > speed * dt * 1.5 || moved < speed * dt * 0.15 || gain < moved * 0.85) continue;
      let eta = distance / Math.min(speed, gain / dt);
      if (eta + 0.5 >= ownEta) continue;
      if (ctx.nav) {
        // 他人的技能和开门权限未知，只在普通步行路线能解释目击时让行。
        const route = planRoute({ graph: ctx.nav, from: pos, to: target,
          self: { pos, speed, phase: ctx.phase }, mode: 'fastest', options: { maxSpeed: speed } });
        if (!route.ok || route.edgeActions.some(edge => edge.kind !== 'walk')) continue;
        eta = Math.max(eta, route.etaSeconds);
      }
      if (eta + 0.5 < ownEta) return true;
    }
    return false;
  }

  deviceUnavailable(ctx, type, id) {
    const device = ctx.devices.find(d => String(d.deviceId ?? d.id) === id);
    if (!device) return false;
    const assigned = Number(device.missionType ?? device.MissionType);
    if (assigned > 0 && assigned !== type) return true;
    const requires = this._planner().analysisOf(type)?.requires;
    if (!requires) return false;
    const result = evaluateRequirement(requires, device);
    return !result.unknown && !result.ok;
  }

  _taskPlannerView(ctx) {
    return {
      phase: normalizePhase(ctx?.phase ?? ctx?.view?.phase, 'lobby'),
      self: ctx?.self ?? null,
      players: ctx?.players ?? [],
      devices: ctx?.devices ?? (Array.isArray(ctx?.view?.devices) ? ctx.view.devices : []),
      gates: ctx?.gates ?? ctx?.view?.gates ?? null,
      mission: ctx?.mission ?? ctx?.view?.mission ?? null,
    };
  }

  /**
   * 任务建议（只读，不发送任何意图）：返回 TaskPlanner.analyze 的结果，
   * 含候选（含等待型建议，auto=false）、被排除任务及原因。供 LLM/CLI 的 advisory 使用。
   */
  taskAdvisory(ctx) {
    const res = this._planner().analyze(this._taskPlannerView(ctx));
    return { ...res, autoTasks: this._autoTasksEnabled(ctx) };
  }

  /** 从任务目录安全子集里构造一个低优先级“moveTo + press E”提案；没有则 null。 */
  _autoTaskProposal(ctx, phase) {
    const p = normalizePhase(phase, 'lobby');
    if (p !== 'survive' && p !== 'detective') return null;
    if (ctx?.self?.alive === false) return null;
    let plans = this._planner().plan(this._taskPlannerView(ctx), { autoOnly: true })
      .filter(plan => !ctx.clearedMissions?.has(Number(plan.type)));
    // 花朵生长由设备推进，回访时必须重新选择站位并确认可采摘。
    plans = plans.filter(plan => {
      if (plan.template !== 'unordered_pair') return true;
      const wait = plan.steps.findIndex(step => step.t === 'wait');
      if (wait < 0) return true;
      plan.steps = plan.steps.slice(0, wait);
      return plan.steps.some(step => step.t === 'press');
    });
    if (!plans.length) return null;
    const self = ctx?.self ?? {};
    const handRaw = self?.handItemId ?? self?.HandItemId ?? self?.heldItemId ?? null;
    const hand = handRaw == null || handRaw === '' || Number(handRaw) < 0 ? null : String(handRaw);
    const detectedLongItems = new Map();
    for (const plan of plans) {
      const carry = plan?.carry;
      const item = carry?.itemId == null ? null : String(carry.itemId);
      if (!item) continue;
      if (carry.phase === 'pickup_deliver') {
        this.carryKindById.set(item, carry.kind);
      } else if (carry.phase === 'deliver' && carry.sourceRoomId == null && this.carryKindById.has(item)) {
        carry.kind = this.carryKindById.get(item);
      }
      if (carry.kind === 'long') detectedLongItems.set(item, plan.type);
    }
    this.longCarryItems = detectedLongItems;
    if (!hand) {
      if (this.suspendedLongItem && !plans.some((plan) => String(plan?.carry?.itemId ?? '') === this.suspendedLongItem)) {
        this.suspendedLongItem = null;
        this.resumedLongItems.clear();
      }
      if (this.suspendedLongItem) {
        const isOtherShort = (plan) => plan?.carry?.kind === 'short' &&
          String(plan?.carry?.itemId ?? '') !== this.suspendedLongItem;
        plans = [
          ...plans.filter(isOtherShort),
          ...plans.filter((plan) => !isOtherShort(plan)),
        ];
      }
    } else if (this.suspendedLongItem === hand) {
      this.resumedLongItems.add(hand);
    }
    const heldLong = Boolean(hand) &&
      (this.longCarryItems.has(hand) || isLongCarryItem(hand)) &&
      !this.resumedLongItems.has(hand);
    const speed = Number(self.speed) > 0 ? Number(self.speed) : this.options.defaultSpeed;
    const start = validPoint(self.pos);
    if (heldLong) {
      const shortPlan = plans.find(plan => {
        if (!start || plan.carry?.kind !== 'short' || String(plan.carry.itemId) === hand) return false;
        const steps = this._routeAutoTaskSteps(ctx, plan, p);
        if (!steps || steps.some(s => s.t === 'wait') ||
            steps.filter(s => s.t === 'press').length !== 2) return false;
        const path = steps.filter(s => s.t === 'moveTo').map(s => s.data);
        return path.length === 2 && euclidean(start, path[0]) + euclidean(path[0], path[1]) <= speed;
      });
      if (shortPlan) {
        this.suspendedLongItem = hand;
        return {
          id: `suspend-carry:${hand}`,
          key: `suspend-carry:${hand}`,
          kind: 'task',
          title: `暂存长链任务物品 ${hand}`,
          priority: 25,
          urgency: 0.2,
          tags: ['task', 'carry', 'suspend'],
          phases: ['survive', 'detective'],
          steps: [{ t: 'dropItem', data: {} }],
          cooldownMs: 1000,
          failureCooldownMs: 8000,
          objectiveId: shortPlan.objectiveId ?? `mission:${shortPlan.type}`,
          missionType: Number(shortPlan.type),
        };
      }
    }
    if (hand && this.longCarryItems.has(hand)) {
      plans = plans.filter(plan => !plan.steps.some(step => step.t === 'dropItem'));
    }
    let primary = null;
    let contested = null;
    let waypoint = null;
    let nearby = null;
    let nearest = Infinity;
    for (const best of plans) {
      if (primary && (best.template !== 'single_e' || best.timing?.occupiedSeconds > 0 || best.type === primary.missionType)) continue;
      const variants = [];
      if (best.carry || best.pair || best.stateVector || best.sequence) {
        variants.push({
          choice: best,
          steps: (best.steps || []).map((s) => ({ t: s.t, data: { ...(s.data || {}) } })),
          approachIndex: 0,
        });
      } else {
        const deviceChoices = [best, ...(Array.isArray(best.alternates) ? best.alternates.map((alt) => ({
          ...best,
          deviceId: String(alt.deviceId),
          devicePos: alt.devicePos,
          distance: alt.distance,
          deviceType: alt.deviceType ?? best.deviceType,
          steps: [
            { t: 'moveTo', data: { x: alt.devicePos.x, y: alt.devicePos.y } },
            { t: 'press', data: { key: 'E', targetId: String(alt.deviceId) } },
          ],
        })) : [])];
        for (const choice of deviceChoices) {
          const points = this._approachCandidates(ctx, choice.deviceId, choice.devicePos);
          for (let index = 0; index < points.length; index++) {
            const point = points[index];
            const rawSteps = (choice.steps || []).map((s) => ({ t: s.t, data: { ...(s.data || {}) } }));
            if (rawSteps[0]?.t === 'moveTo') rawSteps[0].data = { ...rawSteps[0].data, x: point.x, y: point.y };
            else rawSteps.unshift({ t: 'moveTo', data: { x: point.x, y: point.y } });
            variants.push({ choice, point, steps: rawSteps, approachIndex: index });
          }
        }
      }
      let contestedChoice = null;
      for (const variant of variants) {
        if (variant.choice === contestedChoice) continue;
        const baseKey = `autoTask:${variant.choice.type}:${variant.choice.deviceId}`;
        if ((ctx.loopCooldowns?.get(baseKey) ?? 0) > ctx.now) continue;
        if ((ctx.completedKeys?.get(baseKey) ?? 0) > ctx.now) continue;
        const key = variant.approachIndex > 0 ? `${baseKey}:a${variant.approachIndex}` : baseKey;
        if ((ctx.completedKeys?.get(key) ?? 0) > ctx.now) continue;
        const failedAt = ctx?.failedKeys?.get?.(key);
        if (Number.isFinite(Number(failedAt)) && Number(failedAt) > Number(ctx?.now || 0)) continue;
        const travel = {};
        const simple = best.template === 'single_e';
        const steps = this._routeAutoTaskSteps(ctx, { ...variant.choice, steps: variant.steps }, p, simple ? travel : null);
        if (!steps || !steps.length) continue;
        if (primary) {
          if (steps.length !== 2 || steps[0].t !== 'moveTo' || steps[1].t !== 'press') continue;
          const point = steps[0].data;
          const distance = euclidean(start, point);
          const remaining = euclidean(point, waypoint);
          const direct = euclidean(start, waypoint);
          // 只考虑首段前方一秒步程内的站位，额外路程最多四分之一秒。
          if (distance > speed || distance >= direct || remaining >= direct ||
              distance + remaining - direct > speed / 4 || distance >= nearest) continue;
        }
        if (variant.choice.carry?.kind === 'long' && variant.choice.carry.itemId != null) {
          this.longCarryItems.set(String(variant.choice.carry.itemId), variant.choice.type);
        }
        const proposal = {
          id: key,
          key,
          kind: 'task',
          title: `任务 #${variant.choice.type} ${variant.choice.name ?? ''} @${variant.choice.deviceId}`.trim(),
          missionType: Number(variant.choice.type),
          timing: best.timing,
          singleDevice: simple ? String(variant.choice.deviceId) : null,
          doorEdges: travel.doors,
          priority: 20,
          urgency: 0.1,
          tags: ['task', 'mission', `mission:${variant.choice.type}`],
          phases: ['survive', 'detective'],
          steps,
          cooldownMs: 5000,
          failureCooldownMs: 8000,
          objectiveId: `mission:${variant.choice.type}`,
          navRouted: true,
        };
        if (simple && !hand && this._competed(ctx, variant.point, speed, travel)) {
          contested ??= proposal;
          contestedChoice = variant.choice;
          continue;
        }
        if (!primary) {
          primary = proposal;
          waypoint = steps[0].t === 'moveTo' ? validPoint(steps[0].data) : null;
          if (!start || !waypoint || hand || this.suspendedLongItem || euclidean(start, waypoint) <= speed) return primary;
        } else {
          nearby = proposal;
          nearest = euclidean(start, steps[0].data);
        }
        break;
      }
    }
    return nearby ?? primary ?? contested;
  }

  /** 同一设备可用的接近点：首选点在前，其余按到 AI 的距离排序，供失败后换站位。 */
  _approachCandidates(ctx, deviceId, fallbackPos) {
    const out = [];
    const push = (p) => {
      const x = Number(p?.x ?? p?.X);
      const y = Number(p?.y ?? p?.Y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (out.some((q) => Math.hypot(q.x - x, q.y - y) < 0.5)) return;
      out.push({ x, y });
    };
    const device = (Array.isArray(ctx?.devices) ? ctx.devices : [])
      .find((d) => d && String(d.deviceId ?? d.id) === String(deviceId));
    const points = approachPointsOf(device);
    if (points !== null) {
      const self = ctx?.self?.pos ?? null;
      const sorted = points
        .sort((a, b) => (self ? Math.hypot(a.x - self.x, a.y - self.y) - Math.hypot(b.x - self.x, b.y - self.y) : 0));
      for (const p of sorted) push(p);
      return out.slice(0, 12);
    }
    push(fallbackPos);
    return out.slice(0, 12);
  }

  /** 将单次交互候选的 moveTo 替换为跨房间导航步骤；有 nav 时绝不直接朝目标位置穿墙。 */
  _routeAutoTaskSteps(ctx, best, phase, travel = null) {
    const mode = this.options?.taskNavMode ?? DEFAULT_POLICY_OPTIONS.taskNavMode;
    const input = Array.isArray(best?.steps) ? best.steps : [];
    const out = [];
    let cursor = ctx?.self?.pos ? { x: Number(ctx.self.pos.x), y: Number(ctx.self.pos.y) } : null;
    for (let i = 0; i < input.length;) {
      if (input[i]?.t !== 'moveTo') {
        out.push(input[i]);
        i++;
        continue;
      }
      const run = [];
      while (i < input.length && input[i]?.t === 'moveTo') run.push(input[i++]);
      const routed = routeLeadingMoveSteps(run, {
        self: ctx?.self ? { ...ctx.self, pos: cursor } : null,
        role: ctx?.role ?? this.role,
        phase,
        nav: ctx?.nav,
        mode,
        devices: ctx?.devices ?? null,
      }, travel);
      if (!routed) return null;
      out.push(...routed);
      const end = run[run.length - 1]?.data;
      const endX = Number(end?.x);
      const endY = Number(end?.y);
      if (Number.isFinite(endX) && Number.isFinite(endY)) cursor = { x: endX, y: endY };
    }
    return out.length ? out : null;
  }

  // ---- 目标 → 提案 ----

  /** 读取门禁/预算信息（模组 state 的 gates 对象；缺省为空，表示不拦截，由模组最终校验）。 */
  _gates(ctx) {
    const g = ctx.gates ?? ctx.view?.gates ?? null;
    return g && typeof g === 'object' ? g : null;
  }

  /** 扫描（collectEvidence/investigateClue 会落到模组的 scan）预算：无权/剩余为 0/已扫过则不再提案。 */
  _canScan(ctx, clueId) {
    const g = this._gates(ctx);
    if (!g) return true;
    if (g.canScan === false) return false;
    if (g.scanRemaining != null) {
      const remaining = Number(g.scanRemaining);
      if (Number.isFinite(remaining) && remaining <= 0) return false;
    }
    if (Array.isArray(g.scannedDeviceIds) && clueId != null
      && g.scannedDeviceIds.map((x) => String(x)).includes(String(clueId))) return false;
    return true;
  }

  _playerPos(ctx, playerId) {
    if (playerId == null) return null;
    const p = (ctx.players ?? ctx.view?.players ?? []).find((x) => x && String(x.playerId) === String(playerId));
    return p?.pos ?? null;
  }

  _moveSteps(ctx, pos) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null;
    const selfPos = ctx.self?.pos ?? ctx.view?.self?.pos ?? null;
    if (selfPos && euclidean(selfPos, pos) < 0.25) return [];
    const speed = Number(ctx.self?.speed) > 0 ? Number(ctx.self.speed) : (Number(ctx.characterSpeed) > 0 ? Number(ctx.characterSpeed) : this.options.defaultSpeed);
    if (ctx.map && selfPos) {
      const res = buildMoveIntents(ctx.map, selfPos, pos, {
        maxSegment: this.options.maxSegment,
        speed,
        tolerance: this.options.speedTolerance,
      });
      if (!res.ok) return null;
      return res.intents.map((it) => ({ t: 'moveTo', data: it.data }));
    }
    return [{ t: 'moveTo', data: { x: pos.x, y: pos.y } }];
  }

  _buildObjectiveProposal(ctx, o, phase) {
    const view = ctx.view ?? {};
    const type = String(o.type ?? o.action ?? o.kind ?? '').trim();
    if (!type) return null;
    const isBlack = this.isBlack;
    const normalizedPhase = normalizePhase(phase ?? ctx.phase ?? view.phase, 'lobby');
    const now = ctx.now ?? 0;
    const baseKey = String(o.id ?? `${type}:${o.targetId ?? o.clueId ?? o.victimId ?? o.playerId ?? ''}`);
    const pos = o.pos ?? (o.position ? { x: o.position.x, y: o.position.y } : null) ?? this._playerPos(ctx, o.targetId ?? o.victimId ?? o.playerId);
    const priority = Number.isFinite(o.priority) ? o.priority : undefined;
    const urgency = Number.isFinite(o.urgency) ? o.urgency : undefined;
    const make = (kind, steps, extra = {}) => {
      if (!Array.isArray(steps) || !steps.length) return null;
      if (steps.some((s) => !s || typeof s.t !== 'string')) return null;
      return {
        id: `${kind}:${baseKey}`,
        key: baseKey,
        kind,
        title: o.title ?? type,
        priority,
        urgency,
        tags: o.tags ?? [kind],
        steps,
        ...extra,
      };
    };

    switch (type) {
      case 'repairFusebox':
      case 'repair': {
        if (isBlack) return null;
        const targetId = o.targetId ?? o.deviceId;
        if (targetId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('repair', [...mv, { t: 'interact', data: { targetId: String(targetId), kind: 'repairFusebox' } }], { urgency: urgency ?? 0.55, tags: ['repair', 'interact'] });
      }
      case 'claimTransmitter': {
        if (isBlack) return null;
        const targetId = o.targetId ?? o.deviceId;
        if (targetId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        const steps = [...mv, { t: 'interact', data: { targetId: String(targetId), kind: 'claimTransmitter' } }];
        const line = o.say ?? this.options.claimLine;
        if (line) steps.push({ t: 'say', data: { text: String(line), channel: 'public' } });
        return make('interact', steps, { urgency: urgency ?? 0.6, tags: ['interact', 'claim'] });
      }
      case 'leaveTrace': {
        const targetId = o.targetId ?? o.deviceId;
        const mv = targetId != null ? this._moveSteps(ctx, pos) : null;
        if (!mv) return null;
        return make('interact', [...mv, { t: 'interact', data: { targetId: String(targetId), kind: 'leaveTrace' } }], { urgency: urgency ?? 0.45, tags: ['interact', 'trace'] });
      }
      case 'searchCorpse':
      case 'discoverCorpse': {
        // 搜尸/发现/报告只在生存期；调查期不再自动派生，也不接受该类目标
        if (isBlack || normalizedPhase !== 'survive') return null;
        const victimId = o.victimId ?? o.targetId;
        if (victimId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        const steps = [...mv, { t: 'discover', data: { victimId: String(victimId) } }];
        if (o.report !== false) steps.push({ t: 'report', data: { victimId: String(victimId) } });
        return make('corpse', steps, { priority: o.priority ?? 85, urgency: urgency ?? 0.8, tags: ['corpse', 'discover', 'report'] });
      }
      case 'reportCorpse':
      case 'report': {
        if (isBlack || normalizedPhase !== 'survive') return null;
        const victimId = o.victimId ?? o.targetId;
        if (victimId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('report', [...mv, { t: 'report', data: { victimId: String(victimId) } }], { priority: o.priority ?? 90, urgency: urgency ?? 0.9, tags: ['report', 'corpse'] });
      }
      case 'identifySuspect':
      case 'identify':
      case 'investigate': {
        const targetId = o.targetId ?? o.playerId;
        if (targetId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('investigate', [...mv, { t: 'interact', data: { targetId: String(targetId), kind: o.interactKind ?? 'observe' } }], { urgency: urgency ?? 0.5, tags: ['investigate', 'interact'] });
      }
      case 'photo': {
        // 模组只在会议讨论阶段接受照片，且受照片门禁/预算约束；调查期不自动拍照
        if (normalizedPhase !== 'trial') return null;
        const gates = this._gates(ctx);
        if (gates) {
          if (gates.canSubmitPhoto === false) return null;
          const limit = Number(gates.photoLimit);
          const used = Number(gates.photosSubmitted);
          if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used) && used >= limit) return null;
        }
        const data = { ...(o.data ?? {}) };
        if (o.targetId != null) data.targetId = String(o.targetId);
        if (o.clueId != null) data.clueId = String(o.clueId);
        if (o.victimId != null) data.victimId = String(o.victimId);
        if (o.info && typeof o.info === 'object') data.info = o.info;
        // 会议阶段提交照片依赖已拥有的 refPhotoId，不需要也不能移动（会议阶段禁移动）
        const mv = (o.noMove || normalizedPhase === 'trial') ? [] : this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('photo', [...mv, { t: 'photo', data }], { urgency: urgency ?? 0.45, tags: ['photo', 'evidence'] });
      }
      case 'collectEvidence':
      case 'investigateClue': {
        const clueId = o.clueId ?? o.targetId;
        if (clueId == null) return null;
        if (!this._canScan(ctx, clueId)) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('evidence', [...mv, { t: 'interact', data: { targetId: String(clueId), kind: 'collectEvidence' } }], { urgency: urgency ?? 0.5, tags: ['evidence', 'interact'] });
      }
      case 'destroyEvidence':
      case 'destroyClue':
      case 'destroySilhouette': {
        if (!isBlack) return null;
        const clueId = o.clueId ?? o.targetId;
        if (clueId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('sabotage', [...mv, { t: 'destroyEvidence', data: { clueId: String(clueId) } }], { urgency: urgency ?? 0.6, tags: ['sabotage', 'evidence'] });
      }
      case 'hideCorpse':
      case 'carryCorpse': {
        if (!isBlack) return null;
        const victimId = o.victimId ?? o.targetId;
        if (victimId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        const steps = [...mv, { t: 'carryCorpse', data: { victimId: String(victimId) } }];
        const hidePos = o.hidePos ?? o.putPos ?? null;
        if (hidePos) {
          const hv = this._moveSteps(ctx, hidePos);
          if (!hv) return null;
          steps.push(...hv);
        }
        steps.push({ t: 'putCorpse', data: {} });
        return make('corpse', steps, { urgency: urgency ?? 0.6, tags: ['corpse', 'hide'] });
      }
      case 'sabotageFusebox':
      case 'sabotage': {
        // 调查期服务端拒绝剪电箱：只在生存期提案
        if (!isBlack || normalizedPhase !== 'survive') return null;
        const targetId = o.targetId ?? o.deviceId;
        if (targetId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('sabotage', [...mv, { t: 'interact', data: { targetId: String(targetId), kind: 'sabotageFusebox' } }], { urgency: urgency ?? 0.55, tags: ['sabotage', 'interact'] });
      }
      case 'attack':
      case 'kill': {
        // 调查期服务端拒绝出刀：只在生存期提案
        if (!isBlack || normalizedPhase !== 'survive') return null;
        const targetId = o.targetId ?? o.playerId;
        if (targetId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('attack', [...mv, { t: 'attack', data: { targetId: String(targetId) } }], { urgency: urgency ?? 0.7, tags: ['attack', 'kill'] });
      }
      case 'setTrap':
      case 'trap': {
        if (!isBlack) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        const steps = [...mv];
        if (o.skillId) steps.push({ t: 'useSkill', data: { skillId: String(o.skillId), ...(o.targetId != null ? { targetId: String(o.targetId) } : {}) } });
        else if (o.targetId != null) steps.push({ t: 'interact', data: { targetId: String(o.targetId), kind: 'setTrap' } });
        else return null;
        return make('skill', steps, { urgency: urgency ?? 0.45, tags: ['skill', 'sabotage'] });
      }
      case 'disruptTimeline': {
        if (!isBlack) return null;
        if (o.text) {
          return make('chat', [{ t: 'say', data: { text: String(o.text), channel: o.channel === 'team' ? 'team' : 'public' } }], { urgency: urgency ?? 0.4, tags: ['chat', 'disrupt'] });
        }
        if (o.targetId == null) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('sabotage', [...mv, { t: 'interact', data: { targetId: String(o.targetId), kind: 'disruptTimeline' } }], { urgency: urgency ?? 0.5, tags: ['sabotage', 'interact'] });
      }
      case 'proposition': {
        const data = { ...(o.data ?? {}) };
        if (o.info && typeof o.info === 'object') data.info = o.info;
        if (o.targetId != null) data.targetId = String(o.targetId);
        if (o.text != null) data.text = String(o.text);
        return make('proposition', [{ t: 'proposition', data }], { urgency: urgency ?? 0.6, tags: ['proposition', 'trial'], phases: ['trial'] });
      }
      case 'vote': {
        const data = o.skip ? { skip: true } : (o.targetId != null ? { targetId: String(o.targetId) } : null);
        if (!data) return null;
        return make('vote', [{ t: 'vote', data }], { urgency: urgency ?? 0.8, tags: ['vote', 'trial'], phases: ['trial'] });
      }
      case 'say':
      case 'chat': {
        const text = o.text ?? o.message;
        if (!text) return null;
        return make('chat', [{ t: 'say', data: { text: String(text), channel: o.channel === 'team' ? 'team' : 'public' } }], { urgency: urgency ?? 0.4, tags: ['chat'] });
      }
      case 'emote': {
        const id = o.id ?? o.emoteId;
        if (!id) return null;
        return make('chat', [{ t: 'emote', data: { id: String(id) } }], { urgency: urgency ?? 0.3, tags: ['chat'] });
      }
      case 'goto':
      case 'move': {
        if (!pos) return null;
        const mv = this._moveSteps(ctx, pos);
        if (!mv) return null;
        return make('move', mv, { urgency: urgency ?? 0.2, tags: ['move'] });
      }
      case 'wait': {
        return make('wait', [{ t: 'wait', data: { ms: Number(o.ms) || 500 } }], { urgency: 0 });
      }
      default:
        return null;
    }
  }

  _attackProposal(ctx) {
    if (this.options.autoAttack === false) return null;
    const phase = normalizePhase(ctx.phase ?? ctx.view?.phase, 'lobby');
    if (phase !== 'survive') return null;
    const self = ctx.self || {};
    const players = ctx.players ?? ctx.view?.players ?? [];
    const selfId = self.playerId ?? ctx.view?.playerId;
    const teamIds = this.teamMemberIds(ctx);
    // 队伍名单未知时不做攻击提案，避免误伤队友。
    const rosterRaw = ctx.teamMembers ?? ctx.view?.team?.members ?? ctx.view?.team?.memberIds ?? ctx.team?.members ?? null;
    if (!Array.isArray(rosterRaw) || rosterRaw.length === 0) return null;
    const canKill = self.canAttack === true;
    if (!canKill && !this.options.seekKill) return null;
    const candidates = players.filter((p) => p && p.alive !== false && !p.ghost && !p.isSpectator && p.playerId != null
      && String(p.playerId) !== String(selfId) && !teamIds.has(String(p.playerId)) && p.pos);
    if (!candidates.length) return null;
    let best = null;
    let bestScore = -Infinity;
    for (const p of candidates) {
      let nearest = Infinity;
      for (const q of players) {
        if (!q || q === p || q.alive === false || q.ghost || q.playerId == null) continue;
        if (String(q.playerId) === String(selfId)) continue;
        const d = euclidean(p.pos, q.pos);
        if (d < nearest) nearest = d;
      }
      const fromSelf = self.pos ? euclidean(self.pos, p.pos) : 0;
      const score = Math.min(nearest, this.options.attackIsolationRadius) - fromSelf * 0.01;
      if (score > bestScore) { bestScore = score; best = p; }
    }
    if (!best) return null;
    const isolated = bestScore >= this.options.attackIsolationRadius - 0.5;
    if (!canKill && !isolated) return null;
    const mv = this._moveSteps(ctx, best.pos);
    if (!mv) return null;
    const key = `attack:${best.playerId}`;
    return {
      id: `attack:${key}`,
      key,
      kind: 'attack',
      title: `寻找出刀机会: ${best.playerId}`,
      urgency: canKill ? 0.9 : 0.4,
      tags: ['attack', 'kill', 'survive'],
      steps: [...mv, { t: 'attack', data: { targetId: String(best.playerId) } }],
      cooldownMs: 12000,
    };
  }
}

export default PolicyEngine;
