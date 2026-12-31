// 作用：纯 Node 导航图规划器，按 fastest/avoidTrace/traceHeavy/avoidWitness 成本模式选路并产出 moveTo/press/wait 步骤；不访问游戏、不调用服务器。
//
// 图契约：
//   nodes: [{ id, x, y, roomId?, kind?, witnessRisk? }]
//   edges: [{ from, to, kind, targetId?, costSeconds, openSeconds?, trace?, requires?, witnessRisk?, waitSeconds?, disabled? }]
//   kind: walk | door | operatingDoor | portal | cabinet | leverTeleport | warp
// 研究依据（0.2.4）：普通门无留痕；Operating 拉杆 5 Survive tick（约 5s，不是 6s）且留痕；Teleport 拉杆与 Warp 留痕；
// 柜子（杰西米/不确定跳跃）不留痕，但仅在角色符合时可用；缺失字段或未知 require 不默认放行。

export const NAV_MODES = Object.freeze(['fastest', 'avoidTrace', 'traceHeavy', 'avoidWitness']);
export const NAV_EDGE_KINDS = Object.freeze([
  'walk', 'door', 'operatingDoor', 'portal', 'cabinet', 'leverTeleport', 'warp',
]);
// 与服务端 0.2.4 一致的边类型留痕默认值；edge.trace 显式布尔值优先。
export const TRACE_BY_KIND = Object.freeze({
  walk: false,
  door: false,
  operatingDoor: true,
  portal: true,
  cabinet: false,
  leverTeleport: true,
  warp: true,
});
export const OPERATING_DOOR_OPEN_SECONDS = 5;
export const INTERACTIVE_KINDS = Object.freeze(['door', 'operatingDoor', 'portal', 'cabinet', 'leverTeleport', 'warp']);

const MODE_DEFAULTS = Object.freeze({
  fastest: { tracePenaltySeconds: 0, witnessWeightSeconds: 0, forbidTrace: false, preferTrace: false },
  avoidTrace: { tracePenaltySeconds: 0, witnessWeightSeconds: 0, forbidTrace: true, preferTrace: false },
  traceHeavy: { tracePenaltySeconds: 180, witnessWeightSeconds: 0, forbidTrace: false, preferTrace: false },
  avoidWitness: { tracePenaltySeconds: 0, witnessWeightSeconds: 300, forbidTrace: false, preferTrace: false },
});

const EPS = 1e-6;
const round3 = (v) => Math.round(v * 1000) / 1000;
const num = (v, fb = NaN) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
};
const keyOf = (v) => String(v);
const norm = (v) => String(v ?? '').trim().toLowerCase();

function invalid(error, message, extra = {}) {
  return { ok: false, error: { code: error, message, ...extra }, steps: [], edges: [], path: [], why: [] };
}

/** 返回边类型的默认留痕属性；不认识返回 null。 */
export function defaultTraceForKind(kind) {
  return Object.prototype.hasOwnProperty.call(TRACE_BY_KIND, kind) ? TRACE_BY_KIND[kind] : null;
}

/** 边的有效留痕属性：显式布尔优先；缺失时按已研究的边类型默认值。 */
export function edgeTrace(edge) {
  if (edge && typeof edge.trace === 'boolean') return edge.trace;
  return edge ? defaultTraceForKind(edge.kind) : null;
}

/** 判断 requires 是否满足。无法验证的键一律失败，不默认放行。返回 {ok, reason}。 */
export function evaluateRequirements(requires, self = {}) {
  if (requires === undefined || requires === null) return { ok: true };
  if (typeof requires !== 'object' || Array.isArray(requires)) return { ok: false, reason: 'invalid_requires' };
  for (const [k, v] of Object.entries(requires)) {
    if (k === 'any') {
      if (!Array.isArray(v) || v.length === 0) return { ok: false, reason: 'invalid_any' };
      if (!v.some((x) => evaluateRequirements(x, self).ok)) return { ok: false, reason: 'any_unmet' };
    } else if (k === 'all') {
      if (!Array.isArray(v)) return { ok: false, reason: 'invalid_all' };
      for (const x of v) {
        const r = evaluateRequirements(x, self);
        if (!r.ok) return r;
      }
    } else if (k === 'not') {
      if (evaluateRequirements(v, self).ok) return { ok: false, reason: 'not_unmet' };
    } else if (k === 'role') {
      const roles = (Array.isArray(v) ? v : [v]).map(norm);
      const mine = norm(self.role ?? self.Role ?? self.character);
      if (!mine) return { ok: false, reason: 'role_missing' };
      if (!roles.includes(mine)) return { ok: false, reason: 'role_mismatch' };
    } else if (k === 'skill' || k === 'skills') {
      const want = (Array.isArray(v) ? v : [v]).map(norm);
      const have = Array.isArray(self.skills) ? self.skills.map(norm) : (self.skill ? [norm(self.skill)] : []);
      if (!have.some((s) => want.includes(s))) return { ok: false, reason: 'skill_missing' };
    } else if (k === 'phase') {
      const want = (Array.isArray(v) ? v : [v]).map(norm);
      const mine = norm(self.phase ?? self.state);
      if (!mine) return { ok: false, reason: 'phase_missing' };
      if (!want.includes(mine)) return { ok: false, reason: 'phase_mismatch' };
    } else if (k === 'hidden') {
      if (typeof self.hidden !== 'boolean') return { ok: false, reason: 'hidden_unknown' };
      if (self.hidden !== v) return { ok: false, reason: 'hidden_mismatch' };
    } else if (k === 'item' || k === 'items' || k === 'hasItem') {
      const want = (Array.isArray(v) ? v : [v]).map(String);
      const inv = Array.isArray(self.items) ? self.items : (Array.isArray(self.inventory) ? self.inventory : []);
      const have = inv.map(String);
      if (!want.every((x) => have.includes(x))) return { ok: false, reason: 'item_missing' };
    } else if (k === 'flags') {
      if (!v || typeof v !== 'object') return { ok: false, reason: 'invalid_flags' };
      const flags = self.flags && typeof self.flags === 'object' ? self.flags : {};
      for (const [name, want] of Object.entries(v)) {
        if (flags[name] === undefined) return { ok: false, reason: `flag_unknown:${name}` };
        if (Boolean(flags[name]) !== Boolean(want)) return { ok: false, reason: `flag_mismatch:${name}` };
      }
    } else {
      // 不认识的 require 键不能验证，必须失败。
      return { ok: false, reason: `unknown_requirement:${k}` };
    }
  }
  return { ok: true };
}

function effectiveRequirements(edge) {
  const req = edge.requires && typeof edge.requires === 'object' && !Array.isArray(edge.requires) ? { ...edge.requires } : {};
  if (edge.role !== undefined && req.role === undefined) req.role = edge.role;
  if (edge.skill !== undefined && req.skill === undefined) req.skill = edge.skill;
  if (edge.phase !== undefined && req.phase === undefined) req.phase = edge.phase;
  if (edge.hidden !== undefined && req.hidden === undefined) req.hidden = edge.hidden;
  if (Object.keys(req).length === 0) return null;
  return req;
}

function riskOf(spec, kind, key, item) {
  if (spec === undefined || spec === null) return 0;
  const clean = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  if (typeof spec === 'number') return clean(spec);
  if (typeof spec === 'function') return clean(spec(item));
  if (typeof spec === 'object') {
    const map = kind === 'edge' ? spec.edges : spec.nodes;
    let v;
    if (typeof map === 'function') v = map(item);
    else if (map && typeof map === 'object') {
      if (key !== undefined && Object.prototype.hasOwnProperty.call(map, key)) v = map[key];
      else if (item && item.id !== undefined && Object.prototype.hasOwnProperty.call(map, String(item.id))) v = map[String(item.id)];
    }
    if (v === undefined) v = spec.default;
    return clean(v);
  }
  return 0;
}

function nodeRisk(node, external) {
  const own = num(node.witnessRisk, 0);
  const base = own > 0 ? own : riskOf(external, 'node', keyOf(node.id), node);
  return Math.max(0, base);
}

function edgeRisk(edge, external) {
  const own = num(edge.witnessRisk, 0);
  const key = edge.id !== undefined ? keyOf(edge.id) : `${keyOf(edge.from)}->${keyOf(edge.to)}`;
  const base = own > 0 ? own : riskOf(external, 'edge', key, edge);
  return Math.max(0, base);
}

function compareKeys(a, b) {
  if (Math.abs(a.cost - b.cost) > EPS) return a.cost - b.cost;
  if (a.traceCount !== b.traceCount) return a.traceCount - b.traceCount;
  if (a.hops !== b.hops) return a.hops - b.hops;
  if (Math.abs(a.witnessRisk - b.witnessRisk) > EPS) return a.witnessRisk - b.witnessRisk;
  return a.pathKey < b.pathKey ? -1 : (a.pathKey > b.pathKey ? 1 : 0);
}

class MinHeap {
  constructor(compare) { this.a = []; this.compare = compare; }
  get size() { return this.a.length; }
  push(v) {
    const a = this.a; a.push(v);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.compare(a[i], a[p]) >= 0) break;
      [a[i], a[p]] = [a[p], a[i]]; i = p;
    }
  }
  pop() {
    const a = this.a;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1; let m = i;
        if (l < a.length && this.compare(a[l], a[m]) < 0) m = l;
        if (r < a.length && this.compare(a[r], a[m]) < 0) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]]; i = m;
      }
    }
    return top;
  }
}

/**
 * 导航规划入口。
 * @param {object} input
 *   nodes, edges（或 graph:{nodes,edges}）；
 *   from / to：节点 id、{id}、或 {x,y}（按最近节点吸附；from 缺省时用 self.position/self.nodeId）；
 *   self：{ position|pos|{x,y}, role, phase, skills, hidden, items, flags }；
 *   mode：fastest | avoidTrace | traceHeavy | avoidWitness；
 *   witnessRisk：数字、函数、或 { edges:{ id|"from->to": number|fn }, nodes:{ id:number|fn }, default }；
 *   options：{ tracePenaltySeconds, witnessWeightSeconds, traceCostPerEdge, heuristic, maxSpeed, tolerance, waitMsFromEdge }
 */
export function planRoute(input = {}) {
  if (!input || typeof input !== 'object') return invalid('invalid_input', '输入必须是对象');
  const graph = input.graph && typeof input.graph === 'object' ? input.graph : input;
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const edgesIn = Array.isArray(graph.edges) ? graph.edges : [];
  const mode = input.mode === undefined ? 'fastest' : String(input.mode);
  if (!NAV_MODES.includes(mode)) return invalid('invalid_mode', `未知成本模式: ${mode}`);
  const options = input.options && typeof input.options === 'object' ? input.options : {};
  const selfRaw = input.self && typeof input.self === 'object' ? input.self : {};
  const self = {
    ...selfRaw,
    role: selfRaw.role ?? input.role,
    phase: selfRaw.phase ?? input.phase,
    skills: selfRaw.skills ?? input.skills,
    hidden: selfRaw.hidden ?? input.hidden,
    items: selfRaw.items ?? input.items,
    flags: selfRaw.flags ?? input.flags,
  };
  if (self.position === undefined) {
    if (selfRaw.pos) self.position = selfRaw.pos;
    else if (input.position) self.position = input.position;
    else if (input.pos) self.position = input.pos;
  }
  const selfPos = normalizePos(self.position ?? self.pos ?? null);

  // 节点索引与校验
  const nodeMap = new Map();
  for (const n of nodes) {
    if (!n || n.id === undefined || n.id === null) return invalid('invalid_graph', '节点缺少 id');
    const k = keyOf(n.id);
    if (nodeMap.has(k)) return invalid('invalid_graph', `节点 id 重复: ${k}`);
    if (!Number.isFinite(Number(n.x)) || !Number.isFinite(Number(n.y))) return invalid('invalid_graph', `节点 ${k} 坐标非法`);
    nodeMap.set(k, n);
  }
  if (nodeMap.size === 0) return invalid('invalid_graph', '图为空');

  const from = resolveEndpoint(input.from, nodeMap, selfPos, self.nodeId, 'start');
  if (from.error) return invalid(from.error, from.message);
  const goalInput = input.to !== undefined ? input.to : input.targetId;
  const goal = resolveEndpoint(goalInput, nodeMap, null, null, 'goal');
  if (goal.error) return invalid(goal.error, goal.message);
  const startNode = from.node, goalNode = goal.node;
  const startKey = keyOf(startNode.id), goalKey = keyOf(goalNode.id);

  const extRisk = input.witnessRisk !== undefined ? input.witnessRisk : options.witnessRisk;
  const modeDef = { ...MODE_DEFAULTS[mode] };
  if (options.tracePenaltySeconds !== undefined) modeDef.tracePenaltySeconds = Math.max(0, num(options.tracePenaltySeconds, modeDef.tracePenaltySeconds));
  if (options.witnessWeightSeconds !== undefined) modeDef.witnessWeightSeconds = Math.max(0, num(options.witnessWeightSeconds, modeDef.witnessWeightSeconds));
  const traceCostPerEdge = options.traceCostPerEdge !== undefined ? Math.max(0, num(options.traceCostPerEdge, 1)) : 1;

  // 邻接表与边校验（失效/条件不满足/字段缺失的边跳过并记录原因）
  const adjacency = new Map();
  for (const n of nodes) adjacency.set(keyOf(n.id), []);
  const skipped = [];
  let edgeSeq = 0;
  for (const e of edgesIn) {
    const idx = edgeSeq++;
    const id = e && e.id !== undefined ? keyOf(e.id) : `edge${idx}`;
    const record = (reason) => skipped.push({ edgeId: id, from: e?.from, to: e?.to, kind: e?.kind || null, reason });
    if (!e || typeof e !== 'object') { record('invalid_edge'); continue; }
    const fromKey = keyOf(e.from), toKey = keyOf(e.to);
    if (!nodeMap.has(fromKey) || !nodeMap.has(toKey)) { record('unknown_node'); continue; }
    if (!NAV_EDGE_KINDS.includes(e.kind)) { record('unknown_kind'); continue; }
    if (e.disabled === true || e.enabled === false || e.available === false || e.blocked === true) { record('edge_disabled'); continue; }
    const costSeconds = Number(e.costSeconds);
    if (!Number.isFinite(costSeconds) || costSeconds < 0) { record('missing_or_invalid_cost'); continue; }
    const interactive = INTERACTIVE_KINDS.includes(e.kind);
    if (interactive && (e.targetId === undefined || e.targetId === null || e.targetId === '')) { record('missing_targetId'); continue; }
    const trace = edgeTrace(e);
    if (trace === null) { record('unknown_trace'); continue; }
    if (trace && modeDef.forbidTrace) { record('trace_forbidden'); continue; }

    // 定时门：默认 5 tick（约 5s），不是 6s；穿越时间必须落在开启窗口内。
    let openSeconds = null;
    if (e.kind === 'operatingDoor') {
      openSeconds = e.openSeconds === undefined || e.openSeconds === null ? OPERATING_DOOR_OPEN_SECONDS : Number(e.openSeconds);
      if (!Number.isFinite(openSeconds) || openSeconds <= 0) { record('invalid_open_window'); continue; }
      if (costSeconds > openSeconds + EPS) { record('door_window_too_short'); continue; }
    } else if (e.openSeconds !== undefined && e.openSeconds !== null) {
      openSeconds = Number(e.openSeconds);
      if (!Number.isFinite(openSeconds) || openSeconds <= 0) { record('invalid_open_window'); continue; }
    }

    const req = effectiveRequirements(e);
    // cabinet（杰西米传送）必须有角色/技能条件；无条件的 cabinet 不猜、不放行。
    if (e.kind === 'cabinet' && (!req || (req.role === undefined && req.skill === undefined))) {
      record('cabinet_role_unknown'); continue;
    }
    if (req) {
      const okReq = evaluateRequirements(req, self);
      if (!okReq.ok) { record(`requires:${okReq.reason}`); continue; }
    }

    const waitMs = e.waitMs !== undefined ? Math.max(0, Number(e.waitMs) || 0)
      : (e.waitSeconds !== undefined ? Math.max(0, Number(e.waitSeconds) || 0) * 1000 : 0);
    const risk = edgeRisk(e, extRisk);
    const kind = e.kind;
    // 原版 Door state=0 时图边 Action=move（已开，直接穿过）；关闭时才是 press:E。
    // 不能对已开的门再按 E：结合原版 Door.Interact 会把门重新关上。
    const edgeAction = e.action ? String(e.action).trim().toLowerCase() : '';
    const passThrough = interactive && kind === 'door' && edgeAction === 'move';
    // 行走/门的步骤是 moveTo(to)；传送类按 E 后直接到达 to。costSeconds 为通过该边的服务端/行走耗时。
    const stepKind = kind === 'walk' ? 'moveTo' : (interactive ? 'container' : 'unknown');
    adjacency.get(fromKey).push({
      edge: e, index: idx, id, fromKey, toKey, kind, trace, costSeconds, waitMs,
      openSeconds, risk, stepKind, targetId: e.targetId !== undefined ? String(e.targetId) : null,
      key: e.key ? String(e.key).toUpperCase() : 'E', skill: e.skill ? String(e.skill) : null,
      exitTargetId: e.exitTargetId !== undefined ? String(e.exitTargetId) : null,
      waitSeconds: waitMs / 1000, action: edgeAction, passThrough,
    });
  }

  // Dijkstra / A*
  const heuristicFn = makeHeuristic(options, goalNode);
  const startRisk = nodeRisk(startNode, extRisk);
  const startKeyState = `${startKey}`;
  const startState = {
    nodeKey: startKey, cost: mode === 'avoidWitness' ? modeDef.witnessWeightSeconds * startRisk : 0,
    etaSeconds: 0, traceCount: 0, witnessRisk: startRisk,
    hops: 0, path: [startKey], pathEdges: [], pathKey: startKeyState, prev: null,
  };
  const best = new Map([[startKey, startState]]);
  const heap = new MinHeap(compareKeys);
  heap.push({ ...startState, g: 0, f: heuristicFn(startNode) });
  let found = null;
  while (heap.size > 0) {
    const cur = heap.pop();
    const curBest = best.get(cur.nodeKey);
    if (!curBest || compareKeys(curBest, { cost: cur.cost, traceCount: cur.traceCount, hops: cur.hops, witnessRisk: cur.witnessRisk, pathKey: cur.pathKey }) !== 0) continue;
    if (cur.nodeKey === goalKey) { found = curBest; break; }
    for (const a of adjacency.get(cur.nodeKey)) {
      const traceCost = a.trace ? traceCostPerEdge : 0;
      let edgeCost = a.costSeconds + a.waitSeconds;
      if (mode === 'traceHeavy') edgeCost += a.trace ? modeDef.tracePenaltySeconds : 0;
      if (mode === 'avoidWitness') edgeCost += modeDef.witnessWeightSeconds * a.risk;
      // 目标节点风险计入；起点风险已在初始 state。
      const toNode = nodeMap.get(a.toKey);
      const riskAdd = a.risk + nodeRisk(toNode, extRisk);
      const next = {
        nodeKey: a.toKey,
        cost: cur.cost + edgeCost,
        etaSeconds: cur.etaSeconds + a.costSeconds + a.waitSeconds,
        traceCount: cur.traceCount + (a.trace ? 1 : 0),
        witnessRisk: cur.witnessRisk + riskAdd,
        hops: cur.hops + 1,
        path: [...cur.path, a.toKey],
        pathEdges: [...cur.pathEdges, a],
        pathKey: `${cur.pathKey}/${a.toKey}`,
        prev: cur.nodeKey,
      };
      const old = best.get(next.nodeKey);
      const nextKey = { cost: next.cost, traceCount: next.traceCount, hops: next.hops, witnessRisk: next.witnessRisk, pathKey: next.pathKey };
      if (old) {
        const oldKey = { cost: old.cost, traceCount: old.traceCount, hops: old.hops, witnessRisk: old.witnessRisk, pathKey: old.pathKey };
        if (compareKeys(oldKey, nextKey) <= 0) continue;
      }
      best.set(next.nodeKey, next);
      heap.push({ ...next, g: next.cost, f: next.cost + heuristicFn(toNode) });
    }
  }
  if (!found) {
    const blocked = summarizeSkipped(skipped);
    const traceBlocked = skipped.some((s) => s.reason === 'trace_forbidden');
    return invalid(
      traceBlocked ? 'no_trace_free_path' : 'no_path',
      traceBlocked ? 'avoidTrace 下没有不含留痕边的路径' : '没有可用路径',
      { skipped: skipped.slice(0, 50), blocked, from: startKey, to: goalKey, mode },
    );
  }

  // 生成步骤
  const steps = [];
  let currentPos = selfPos ? { ...selfPos } : { x: Number(startNode.x), y: Number(startNode.y) };
  const tolerance = options.tolerance !== undefined ? Math.max(0, num(options.tolerance, 0.5)) : 0.5;
  const edgeActions = [];
  const moveIfNeeded = (pos) => {
    if (Math.hypot(currentPos.x - pos.x, currentPos.y - pos.y) > tolerance) {
      steps.push({ t: 'moveTo', x: round3(pos.x), y: round3(pos.y) });
      currentPos = { x: Number(pos.x), y: Number(pos.y) };
    }
  };
  for (const a of found.pathEdges) {
    const u = nodeMap.get(a.fromKey), v = nodeMap.get(a.toKey);
    let waitMsUsed = 0;
    if (a.kind === 'walk') {
      if (a.waitMs > 0) { const ms = Math.round(a.waitMs); steps.push({ t: 'wait', ms }); waitMsUsed = ms; }
      moveIfNeeded({ x: Number(v.x), y: Number(v.y) });
    } else if (a.passThrough) {
      // 门本来就开着（Action=move）：像普通通道一样直接移动到 to，不按 E。
      moveIfNeeded({ x: Number(u.x), y: Number(u.y) });
      moveIfNeeded({ x: Number(v.x), y: Number(v.y) });
    } else {
      moveIfNeeded({ x: Number(u.x), y: Number(u.y) });
      if (a.waitMs > 0) { const ms = Math.round(a.waitMs); steps.push({ t: 'wait', ms }); waitMsUsed = ms; }
      steps.push({ t: 'press', key: a.key, targetId: a.targetId });
      if (a.kind === 'door') {
        // 普通门 C_INTERACT_DOOR 后服务端异步开关门；给一次短等待，避免紧随的
        // moveTo 立即撞上尚未打开的物理碰撞体。等待计入步骤但不改变图边成本。
        steps.push({ t: 'wait', ms: 250 });
      }
      if (a.kind === 'cabinet') {
        // 杰西米/不确定跳跃：进入柜子后用技能传送到同类型配对柜。技能名可由 edge.skill 覆盖。
        steps.push({ t: 'useSkill', data: { skill: a.skill ?? 'MindControl', targetId: a.targetId } });
        if (a.exitTargetId) steps.push({ t: 'press', key: 'E', targetId: a.exitTargetId });
        currentPos = { x: Number(v.x), y: Number(v.y) };
      } else if (a.kind === 'door' || a.kind === 'operatingDoor') {
        // 门打开后穿过到 to。
        moveIfNeeded({ x: Number(v.x), y: Number(v.y) });
      } else {
        // portal / leverTeleport / warp：按 E 后由服务端把玩家移到 to。
        currentPos = { x: Number(v.x), y: Number(v.y) };
      }
    }
    edgeActions.push({
      edgeId: a.id, from: a.fromKey, to: a.toKey, kind: a.kind, action: a.action, targetId: a.targetId,
      fromX: a.edge?.fromX ?? null, fromY: a.edge?.fromY ?? null,
      key: a.key, trace: a.trace, costSeconds: a.costSeconds, waitMs: waitMsUsed,
      openSeconds: a.openSeconds, etaSeconds: a.costSeconds + a.waitSeconds,
      skill: a.kind === 'cabinet' ? (a.skill ?? 'MindControl') : null,
      exitTargetId: a.exitTargetId,
    });
  }

  const traceCount = found.traceCount;
  const traceCost = traceCount * traceCostPerEdge;
  const tracePenalty = mode === 'traceHeavy' ? traceCount * modeDef.tracePenaltySeconds : 0;
  const witnessPenalty = mode === 'avoidWitness' ? modeDef.witnessWeightSeconds * found.witnessRisk : 0;
  const totalCost = found.cost;
  const why = [];
  const modeText = {
    fastest: '按 ETA 最小（同步数时优先留痕更少、跳数更少）',
    avoidTrace: '禁止任何留痕边，仅在无留痕子图中按 ETA 最小',
    traceHeavy: `按 ETA + 每条留痕边 ${modeDef.tracePenaltySeconds}s 软惩罚`,
    avoidWitness: `按 ETA + 目击风险×${modeDef.witnessWeightSeconds}s 软惩罚`,
  }[mode];
  why.push(`模式 ${mode}：${modeText}`);
  why.push(`路径 ${found.path.join(' → ')}，共 ${found.pathEdges.length} 段，ETA ${round3(found.etaSeconds)}s，总成本 ${round3(totalCost)}`);
  why.push(traceCount > 0 ? `经过 ${traceCount} 条留痕边（${found.pathEdges.filter((x) => x.trace).map((x) => x.kind).join('、')}）` : '全程无留痕边');
  if (tracePenalty > 0) why.push(`留痕软惩罚：${traceCount}×${modeDef.tracePenaltySeconds}s=${round3(tracePenalty)}s`);
  if (mode === 'avoidWitness') why.push(`目击风险合计 ${round3(found.witnessRisk)}，风险成本 ${round3(witnessPenalty)}s`);
  const waitTotal = found.pathEdges.reduce((s, x) => s + x.waitSeconds, 0);
  if (waitTotal > 0) why.push(`含等待 ${round3(waitTotal)}s（已计入 ETA）`);
  if (skipped.length > 0) why.push(`跳过 ${skipped.length} 条不可用/条件不满足/失效边`);
  if (options.heuristic) why.push(`A* 启发已启用（默认无启发即 Dijkstra；启发必须可采纳）`);

  const pathNodeIds = found.path.map((k) => nodeMap.get(k).id);
  return {
    ok: true, mode, from: startNode.id, to: goalNode.id,
    path: pathNodeIds, nodes: pathNodeIds,
    edges: found.pathEdges.map((a) => ({ ...a.edge })),
    steps,
    edgeActions,
    totalCost: round3(totalCost),
    etaSeconds: round3(found.etaSeconds),
    waitSeconds: round3(waitTotal),
    traceCost: round3(traceCost),
    traceCount,
    tracePenalty: round3(tracePenalty),
    witnessRisk: round3(found.witnessRisk),
    witnessPenalty: round3(witnessPenalty),
    traceEdges: found.pathEdges.filter((x) => x.trace).map((x) => x.id),
    skipped: skipped.slice(0, 50),
    why,
  };
}

function normalizePos(p) {
  if (!p) return null;
  if (Array.isArray(p)) {
    const x = num(p[0]), y = num(p[1]);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  if (typeof p === 'object') {
    const x = num(p.x ?? p.X), y = num(p.y ?? p.Y);
    return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
  }
  return null;
}

function resolveEndpoint(value, nodeMap, selfPos, selfNodeId, role) {
  let id;
  if (value === undefined || value === null) {
    if (role === 'goal') return { error: 'missing_goal', message: '缺少目标 to' };
    if (selfNodeId !== undefined && selfNodeId !== null) id = selfNodeId;
    else if (selfPos) return { node: nearestNode(nodeMap, selfPos) };
    else return { error: 'missing_start', message: '缺少起点 from 或 self.position' };
  } else if (typeof value === 'object' && !Array.isArray(value)) {
    if (value.id !== undefined && value.id !== null) {
      const n = nodeMap.get(keyOf(value.id));
      if (!n) return { error: role === 'goal' ? 'unknown_goal' : 'unknown_start', message: `未知节点: ${value.id}` };
      return { node: n };
    }
    const p = normalizePos(value);
    if (p) return { node: nearestNode(nodeMap, p) };
    return { error: role === 'goal' ? 'invalid_goal' : 'invalid_start', message: '端点对象缺少 id 或 x/y' };
  } else {
    id = value;
  }
  const n = nodeMap.get(keyOf(id));
  if (!n) return { error: role === 'goal' ? 'unknown_goal' : 'unknown_start', message: `未知节点: ${id}` };
  return { node: n };
}

function nearestNode(nodeMap, pos) {
  let best = null, bestD = Infinity;
  const sorted = [...nodeMap.values()].sort((a, b) => keyOf(a.id).localeCompare(keyOf(b.id)));
  for (const n of sorted) {
    const d = Math.hypot(Number(n.x) - pos.x, Number(n.y) - pos.y);
    if (d < bestD - 1e-9) { bestD = d; best = n; }
  }
  return best;
}

function makeHeuristic(options, goalNode) {
  if (!options || options.heuristic === undefined || options.heuristic === null) return () => 0;
  if (typeof options.heuristic === 'function') {
    return (node) => {
      const v = Number(options.heuristic(node, goalNode));
      return Number.isFinite(v) && v > 0 ? v : 0;
    };
  }
  const mode = String(options.heuristic).toLowerCase();
  if (mode === 'euclidean' || mode === 'manhattan') {
    const speed = Math.max(1e-9, num(options.maxSpeed ?? options.speed, 1));
    return (node) => {
      const dx = Math.abs(Number(node.x) - Number(goalNode.x));
      const dy = Math.abs(Number(node.y) - Number(goalNode.y));
      return (mode === 'manhattan' ? dx + dy : Math.hypot(dx, dy)) / speed;
    };
  }
  return () => 0;
}

function summarizeSkipped(skipped) {
  const out = {};
  for (const s of skipped) out[s.reason] = (out[s.reason] || 0) + 1;
  return out;
}

export default { planRoute, evaluateRequirements, edgeTrace, defaultTraceForKind };
