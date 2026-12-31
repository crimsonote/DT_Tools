// 作用：nav.js 导航图规划器单测；覆盖成本模式、边型留痕默认值、5 tick 定时门、条件/失效门禁、A* 与错误输出。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  planRoute, NAV_MODES, NAV_EDGE_KINDS, TRACE_BY_KIND, OPERATING_DOOR_OPEN_SECONDS,
  defaultTraceForKind, edgeTrace, evaluateRequirements,
} from '../src/nav.js';

const N = (id, x, y, extra = {}) => ({ id, x, y, ...extra });
const E = (from, to, kind, costSeconds, extra = {}) => ({ from, to, kind, costSeconds, ...extra });
const selfAt = (x, y, extra = {}) => ({ role: 'white', phase: 'survive', skills: ['MindControl'], position: { x, y }, ...extra });
const typesOf = (r) => r.steps.map((s) => s.t);

test('边型留痕默认值与常数字段', () => {
  assert.equal(OPERATING_DOOR_OPEN_SECONDS, 5);
  assert.equal(TRACE_BY_KIND.walk, false);
  assert.equal(TRACE_BY_KIND.door, false);
  assert.equal(TRACE_BY_KIND.operatingDoor, true);
  assert.equal(TRACE_BY_KIND.leverTeleport, true);
  assert.equal(TRACE_BY_KIND.warp, true);
  assert.equal(TRACE_BY_KIND.portal, true);
  assert.equal(TRACE_BY_KIND.cabinet, false);
  assert.equal(defaultTraceForKind('door'), false);
  assert.equal(defaultTraceForKind('nope'), null);
  // 显式 trace 优先于边型默认值（例如 Warp 的 activate 分支不掉痕）
  assert.equal(edgeTrace({ kind: 'warp' }), true);
  assert.equal(edgeTrace({ kind: 'warp', trace: false }), false);
  assert.equal(edgeTrace({ kind: 'door', trace: true }), true);
  assert.deepEqual(NAV_MODES.slice().sort(), ['avoidTrace', 'avoidWitness', 'fastest', 'traceHeavy']);
  assert.deepEqual(NAV_EDGE_KINDS.slice().sort(), ['cabinet', 'door', 'leverTeleport', 'operatingDoor', 'portal', 'walk', 'warp']);
});

test('requires：不认识的键与缺失角色都不放行', () => {
  assert.equal(evaluateRequirements({ role: 'jesmi' }, { role: 'Jesmi' }).ok, true);
  assert.deepEqual(evaluateRequirements({ role: 'jesmi' }, { role: 'white' }), { ok: false, reason: 'role_mismatch' });
  assert.deepEqual(evaluateRequirements({ role: 'jesmi' }, {}), { ok: false, reason: 'role_missing' });
  assert.equal(evaluateRequirements({ skill: 'MindControl' }, { skills: ['mindcontrol'] }).ok, true);
  assert.deepEqual(evaluateRequirements({ phase: 'survive' }, {}), { ok: false, reason: 'phase_missing' });
  assert.deepEqual(evaluateRequirements({ weather: 'rain' }, {}), { ok: false, reason: 'unknown_requirement:weather' });
  assert.equal(evaluateRequirements({ any: [{ role: 'black' }, { role: 'white' }] }, { role: 'white' }).ok, true);
  assert.deepEqual(evaluateRequirements({ hidden: true }, {}), { ok: false, reason: 'hidden_unknown' });
});

test('requires 组合子：all/not/flags/item 与非法形状都保守判定', () => {
  const self = { role: 'white', skills: ['MindControl'], inventory: ['1001', '1008'], flags: { escape: true } };
  assert.equal(evaluateRequirements({ all: [{ role: 'white' }, { skill: 'mindcontrol' }] }, self).ok, true);
  assert.deepEqual(evaluateRequirements({ all: [{ role: 'white' }, { role: 'black' }] }, self), { ok: false, reason: 'role_mismatch' });
  assert.equal(evaluateRequirements({ not: { role: 'black' } }, self).ok, true);
  assert.deepEqual(evaluateRequirements({ not: { role: 'white' } }, self), { ok: false, reason: 'not_unmet' });
  assert.equal(evaluateRequirements({ flags: { escape: true } }, self).ok, true);
  assert.deepEqual(evaluateRequirements({ flags: { escape: false } }, self), { ok: false, reason: 'flag_mismatch:escape' });
  assert.deepEqual(evaluateRequirements({ flags: { ghost: true } }, self), { ok: false, reason: 'flag_unknown:ghost' });
  assert.equal(evaluateRequirements({ item: ['1001', '1008'] }, self).ok, true);
  assert.deepEqual(evaluateRequirements({ item: '1009' }, self), { ok: false, reason: 'item_missing' });
  assert.deepEqual(evaluateRequirements({ any: [] }, self), { ok: false, reason: 'invalid_any' });
  assert.deepEqual(evaluateRequirements({ all: 'x' }, self), { ok: false, reason: 'invalid_all' });
  assert.deepEqual(evaluateRequirements([], self), { ok: false, reason: 'invalid_requires' });
});

test('fastest 选更快的留痕传送，avoidTrace 选无痕步行，traceHeavy 软惩罚', () => {
  const graph = {
    nodes: [N('s', 0, 0), N('a', 0, 10), N('t', 10, 0)],
    edges: [
      E('s', 't', 'portal', 5, { targetId: 'p1' }),
      E('s', 'a', 'walk', 4),
      E('a', 't', 'walk', 4),
    ],
  };
  const self = selfAt(0, 0);
  const fastest = planRoute({ ...graph, from: 's', to: 't', self, mode: 'fastest' });
  assert.equal(fastest.ok, true);
  assert.deepEqual(fastest.path, ['s', 't']);
  assert.equal(fastest.etaSeconds, 5);
  assert.equal(fastest.traceCount, 1);
  assert.equal(fastest.traceCost, 1);
  assert.deepEqual(fastest.traceEdges, ['edge0']);
  assert.deepEqual(fastest.steps, [{ t: 'press', key: 'E', targetId: 'p1' }]);

  const avoid = planRoute({ ...graph, from: 's', to: 't', self, mode: 'avoidTrace' });
  assert.equal(avoid.ok, true);
  assert.deepEqual(avoid.path, ['s', 'a', 't']);
  assert.equal(avoid.traceCount, 0);
  assert.equal(avoid.etaSeconds, 8);
  assert.deepEqual(typesOf(avoid), ['moveTo', 'moveTo']);
  assert.deepEqual(avoid.steps[0], { t: 'moveTo', x: 0, y: 10 });
  assert.ok(avoid.why.some((w) => w.includes('全程无留痕边')));

  const heavy = planRoute({ ...graph, from: 's', to: 't', self, mode: 'traceHeavy' });
  assert.equal(heavy.ok, true);
  assert.deepEqual(heavy.path, ['s', 'a', 't']);
  assert.equal(heavy.tracePenalty, 0);

  // 只剩留痕边：avoidTrace 明确报无痕路径不存在；traceHeavy 仍可用并计软惩罚
  const only = { nodes: [N('s', 0, 0), N('t', 5, 0)], edges: [E('s', 't', 'portal', 5, { targetId: 'p1' })] };
  const blocked = planRoute({ ...only, from: 's', to: 't', self, mode: 'avoidTrace' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'no_trace_free_path');
  assert.ok(blocked.error.skipped.some((x) => x.reason === 'trace_forbidden'));
  const heavyOnly = planRoute({ ...only, from: 's', to: 't', self, mode: 'traceHeavy' });
  assert.equal(heavyOnly.ok, true);
  assert.equal(heavyOnly.traceCount, 1);
  assert.equal(heavyOnly.tracePenalty, 180);
  assert.equal(heavyOnly.totalCost, 185);
  // 显式 trace:false 的边在 avoidTrace 下可用（边的已知属性优先）
  const override = { nodes: only.nodes, edges: [E('s', 't', 'portal', 5, { targetId: 'p1', trace: false })] };
  assert.equal(planRoute({ ...override, from: 's', to: 't', self, mode: 'avoidTrace' }).ok, true);
});

test('fastest 与 avoidWitness 依据边/外部风险选择不同路线', () => {
  const graph = {
    nodes: [N('s', 0, 0), N('a', 5, 5), N('t', 10, 0)],
    edges: [E('s', 't', 'walk', 5), E('s', 'a', 'walk', 3), E('a', 't', 'walk', 3)],
  };
  const self = selfAt(0, 0);
  const witnessRisk = { edges: { 's->t': 1 }, nodes: {}, default: 0 };
  const fastest = planRoute({ ...graph, from: 's', to: 't', self, mode: 'fastest', witnessRisk });
  assert.deepEqual(fastest.path, ['s', 't']);
  assert.equal(fastest.witnessRisk, 1);
  assert.equal(fastest.witnessPenalty, 0);

  const avoid = planRoute({ ...graph, from: 's', to: 't', self, mode: 'avoidWitness', witnessRisk });
  assert.equal(avoid.ok, true);
  assert.deepEqual(avoid.path, ['s', 'a', 't']);
  assert.equal(avoid.witnessRisk, 0);
  assert.equal(avoid.witnessPenalty, 0);
  assert.equal(avoid.totalCost, 6);

  // 节点风险也能阻止经过高风险节点；风险函数形式同样可用
  const nodeRisk = { nodes: { a: 2 } };
  const byNode = planRoute({ ...graph, from: 's', to: 't', self, mode: 'avoidWitness', witnessRisk: nodeRisk });
  assert.deepEqual(byNode.path, ['s', 't']);
  const fn = planRoute({ ...graph, from: 's', to: 't', self, mode: 'avoidWitness', witnessRisk: (edge) => (edge.to === 't' && edge.from === 's' ? 1 : 0) });
  assert.deepEqual(fn.path, ['s', 'a', 't']);
});

test('定时门：默认 5 tick 窗口、前置 wait、超窗拒绝、显式窗口', () => {
  assert.equal(OPERATING_DOOR_OPEN_SECONDS, 5);
  const nodes = [N('s', 0, 0), N('t', 10, 0)];
  const self = selfAt(0, 0);
  const e = E('s', 't', 'operatingDoor', 3, { targetId: 'lever1', waitSeconds: 2 });
  const r = planRoute({ nodes, edges: [e], from: 's', to: 't', self });
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps, [
    { t: 'wait', ms: 2000 },
    { t: 'press', key: 'E', targetId: 'lever1' },
    { t: 'moveTo', x: 10, y: 0 },
  ]);
  assert.equal(r.edgeActions[0].openSeconds, 5);
  assert.equal(r.edgeActions[0].trace, true);
  assert.equal(r.etaSeconds, 5);
  assert.equal(r.waitSeconds, 2);
  assert.equal(r.traceCount, 1);

  // 穿越耗时 7s > 默认 5s 窗口：边不可用，明确报错并给出原因
  const tooSlow = planRoute({ nodes, edges: [E('s', 't', 'operatingDoor', 7, { targetId: 'lever1' })], from: 's', to: 't', self });
  assert.equal(tooSlow.ok, false);
  assert.equal(tooSlow.error.code, 'no_path');
  assert.ok(tooSlow.error.skipped.some((x) => x.reason === 'door_window_too_short'));

  // 显式 openSeconds 优先（例如地图数据给出更长窗口）
  const explicit = planRoute({ nodes, edges: [E('s', 't', 'operatingDoor', 6, { targetId: 'lever1', openSeconds: 6 })], from: 's', to: 't', self });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.edgeActions[0].openSeconds, 6);
});

test('普通门：Action=move 已开直接穿过；锁定外的关门先 E 并等 250ms 再走', () => {
  const nodes = [N('s', 0, 0), N('t', 10, 0)];
  const self = selfAt(0, 0);
  const open = planRoute({ nodes, edges: [E('s', 't', 'door', 0.5, { targetId: 'd1', action: 'move' })], from: 's', to: 't', self });
  assert.equal(open.ok, true);
  assert.deepEqual(open.steps, [{ t: 'moveTo', x: 10, y: 0 }]);
  const closed = planRoute({ nodes, edges: [E('s', 't', 'door', 0.5, { targetId: 'd1', action: 'press:E' })], from: 's', to: 't', self });
  assert.equal(closed.ok, true);
  assert.deepEqual(closed.steps, [
    { t: 'press', key: 'E', targetId: 'd1' },
    { t: 'wait', ms: 250 },
    { t: 'moveTo', x: 10, y: 0 },
  ]);
});

test('不可用条件、失效边、缺字段与未知 require 全部跳过并进入错误明细', () => {
  const nodes = [N('s', 0, 0), N('a', 2, 0), N('t', 5, 0)];
  const self = selfAt(0, 0);
  const g = {
    nodes,
    edges: [
      E('s', 't', 'door', 1, { targetId: 'roleDoor', requires: { role: 'jesmi' } }),
      E('s', 'a', 'walk', 2),
      E('a', 't', 'walk', 2, { disabled: true }),
      E('s', 't', 'walk', 1, { from: 's', requires: { mystery: true } }),
    ],
  };
  const r = planRoute({ ...g, from: 's', to: 't', self });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'no_path');
  assert.equal(r.error.skipped.some((x) => x.reason === 'requires:role_mismatch'), true);
  assert.equal(r.error.skipped.some((x) => x.reason === 'edge_disabled'), true);
  assert.equal(r.error.skipped.some((x) => x.reason === 'requires:unknown_requirement:mystery'), true);

  // 无 targetId 的交互边不放行
  const noTarget = planRoute({ nodes: [N('s', 0, 0), N('t', 1, 0)], edges: [E('s', 't', 'door', 1)], from: 's', to: 't', self });
  assert.equal(noTarget.ok, false);
  assert.equal(noTarget.error.skipped.some((x) => x.reason === 'missing_targetId'), true);

  // 门条件满足时可用（角色匹配）
  const okRole = planRoute({ nodes: [N('s', 0, 0), N('t', 1, 0)], edges: [E('s', 't', 'door', 1, { targetId: 'roleDoor', requires: { role: 'jesmi' } })], from: 's', to: 't', self: selfAt(0, 0, { role: 'jesmi' }) });
  assert.equal(okRole.ok, true);
  assert.equal(okRole.traceCount, 0);
});

test('柜子（杰西米传送）不留痕但必须在角色符合且声明角色条件时可用', () => {
  const nodes = [N('s', 0, 0), N('t', 10, 0)];
  const cab = E('s', 't', 'cabinet', 2, { targetId: 'cabA', requires: { role: 'jesmi' } });
  const jesmi = selfAt(0, 0, { role: 'jesmi', hidden: true });
  const r = planRoute({ nodes, edges: [cab], from: 's', to: 't', self: jesmi });
  assert.equal(r.ok, true);
  assert.deepEqual(r.path, ['s', 't']);
  assert.equal(r.traceCount, 0);
  assert.equal(r.traceCost, 0);
  assert.equal(r.edgeActions[0].trace, false);
  assert.deepEqual(r.steps[0], { t: 'press', key: 'E', targetId: 'cabA' });
  assert.equal(r.steps[1].t, 'useSkill');
  assert.equal(r.steps[1].data.skill, 'MindControl');
  assert.equal(r.traceEdges.length, 0);

  const white = planRoute({ nodes, edges: [cab], from: 's', to: 't', self: selfAt(0, 0, { role: 'white', hidden: true }) });
  assert.equal(white.ok, false);
  assert.equal(white.error.skipped.some((x) => x.reason === 'requires:role_mismatch'), true);

  const noCond = planRoute({ nodes, edges: [E('s', 't', 'cabinet', 2, { targetId: 'cabA' })], from: 's', to: 't', self: jesmi });
  assert.equal(noCond.ok, false);
  assert.equal(noCond.error.skipped.some((x) => x.reason === 'cabinet_role_unknown'), true);
});

test('所有边型都能出步骤，A* 启发与 Dijkstra 给出同一最短路径', () => {
  const graph = {
    nodes: [N('s', 0, 0), N('a', 5, 0), N('b', 0, 10), N('t', 10, 0)],
    edges: [
      E('s', 'a', 'walk', 2),
      E('a', 't', 'walk', 2),
      E('s', 'b', 'walk', 1),
      E('b', 't', 'walk', 10),
    ],
  };
  const self = selfAt(0, 0);
  const dijkstra = planRoute({ ...graph, from: 's', to: 't', self, mode: 'fastest' });
  const astar = planRoute({ ...graph, from: 's', to: 't', self, mode: 'fastest', options: { heuristic: (n, goal) => Math.hypot(n.x - goal.x, n.y - goal.y) / 100 } });
  const astarBuiltin = planRoute({ ...graph, from: 's', to: 't', self, mode: 'fastest', options: { heuristic: 'euclidean', maxSpeed: 100 } });
  for (const r of [dijkstra, astar, astarBuiltin]) {
    assert.equal(r.ok, true);
    assert.deepEqual(r.path, ['s', 'a', 't']);
    assert.equal(r.totalCost, 4);
    assert.ok(r.why.some((w) => w.includes('模式 fastest')));
  }
  assert.ok(astar.why.some((w) => w.includes('A* 启发已启用')));

  const cases = {
    walk: [E('s', 't', 'walk', 1), ['moveTo']],
    door: [E('s', 't', 'door', 1, { targetId: 'd' }), ['press', 'wait', 'moveTo']],
    operatingDoor: [E('s', 't', 'operatingDoor', 1, { targetId: 'lv' }), ['press', 'moveTo']],
    portal: [E('s', 't', 'portal', 1, { targetId: 'p' }), ['press']],
    leverTeleport: [E('s', 't', 'leverTeleport', 1, { targetId: 'lv' }), ['press']],
    warp: [E('s', 't', 'warp', 1, { targetId: 'w' }), ['press']],
    cabinet: [E('s', 't', 'cabinet', 1, { targetId: 'c', requires: { role: 'jesmi' } }), ['press', 'useSkill']],
  };
  for (const [kind, [edge, expected]] of Object.entries(cases)) {
    const r = planRoute({ nodes: [N('s', 0, 0), N('t', 1, 0)], edges: [edge], from: 's', to: 't', self: selfAt(0, 0, { role: 'jesmi', hidden: true }) });
    assert.equal(r.ok, true, `边型 ${kind} 应可规划`);
    assert.deepEqual(typesOf(r), expected, `边型 ${kind} 的步骤形状`);
    assert.equal(r.edgeActions[0].kind, kind);
    assert.equal(r.edgeActions[0].trace, TRACE_BY_KIND[kind], `边型 ${kind} 默认留痕`);
  }
});

test('错误输出、起点自动吸附与输入不变性', () => {
  const self = selfAt(19.5, 0);
  const graph = { nodes: [N('s', 0, 0), N('t', 20, 0)], edges: [E('t', 's', 'walk', 3)] };
  const before = JSON.stringify({ graph, self });
  // from 缺省：按 self.position 最近节点吸附到 t
  const r = planRoute({ ...graph, to: 's', self, mode: 'fastest' });
  assert.equal(r.ok, true);
  assert.equal(r.from, 't');
  assert.equal(r.to, 's');
  assert.deepEqual(r.path, ['t', 's']);
  assert.deepEqual(r.steps, [{ t: 'moveTo', x: 0, y: 0 }]);
  assert.equal(JSON.stringify({ graph, self }), before);

  assert.equal(planRoute({ ...graph, from: 's', to: 's', self }).ok, true);
  assert.equal(planRoute({ ...graph, from: 's', to: 's', self }).steps.length, 0);
  assert.equal(planRoute({ ...graph, from: 's', to: 't', self, mode: 'warp-speed' }).error.code, 'invalid_mode');
  assert.equal(planRoute({ ...graph, from: 's', to: 'zz', self }).error.code, 'unknown_goal');
  assert.equal(planRoute({ nodes: [], edges: [] }).error.code, 'invalid_graph');
  assert.equal(planRoute({ nodes: [N('s', 0, 0)], edges: [], from: 's' }).error.code, 'missing_goal');
  const missingStart = planRoute({ nodes: [N('s', 0, 0), N('t', 5, 0)], edges: [E('s', 't', 'walk', 1)], to: 't' });
  assert.equal(missingStart.error.code, 'missing_start');
});
