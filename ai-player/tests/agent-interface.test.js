import test from 'node:test';
import assert from 'node:assert/strict';

import { TOOLS, createToolHandlers, createHttpApi } from '../src/mcp.js';
import { createApiServer } from '../src/cli.js';
import { AgentMiddleware } from '../src/agent-middleware.js';

const HIGH_LEVEL = [
  'dttool_observe',
  'dttool_set_goal',
  'dttool_set_policy',
  'dttool_submit_points',
  'dttool_answer_decision',
  'dttool_interrupt',
];

function makeRuntime() {
  return {
    client: {
      baseUrl: 'http://127.0.0.1:19450',
      validatePoint: async ({ x, y }) => ({ ok: true, candidate: { x, y } }),
      heartbeat: async () => ({ ok: true }),
      safeHold: async () => ({ ok: true }),
    },
    world: { phase: 'survive' },
    getSnapshot: () => ({
      running: true, phase: 'survive', seq: 1,
      ais: [{ aiId: 'a1', name: '甲', role: 'white', team: null, phase: 'survive',
        view: { phase: 'survive', self: { playerId: 7, pos: { x: 0, y: 0 }, handItemId: -1 }, devices: [] } }],
    }),
    getAgent: (id) => id === 'a1' ? {
      role: 'white',
      view: { phase: 'survive', self: { playerId: 7, pos: { x: 0, y: 0 }, handItemId: -1 }, devices: [] },
    } : null,
    submitIntent: async (aiId, intent) => ({ ok: true, aiId, id: intent.id }),
    control: async (action, payload) => ({ ok: true, action, ...payload }),
  };
}

test('MCP 高层工具：只要求目标、策略、路径点、决策和中断，不暴露原始成功包', () => {
  const names = TOOLS.map((t) => t.name);
  for (const name of HIGH_LEVEL) assert.ok(names.includes(name), `缺少 ${name}`);
  for (const forbidden of ['dttool_clear_mission', 'dttool_handle_craft', 'dttool_success']) {
    assert.equal(names.includes(forbidden), false);
  }
  const goal = TOOLS.find((t) => t.name === 'dttool_set_goal');
  assert.deepEqual(goal.inputSchema.required, ['aiId', 'goal']);
  const points = TOOLS.find((t) => t.name === 'dttool_submit_points');
  assert.equal(points.inputSchema.properties.points.type, 'array');
});

test('策略关闭自动破坏时撤销已排队的破坏任务并停止当前动作', () => {
  const tasks = [
    { id: 's1', kind: 'sabotage', tags: ['sabotage'] },
    { id: 't1', kind: 'task', tags: ['task'] },
  ];
  const intents = [];
  const agent = {
    policy: { options: {} },
    policyOptions: {},
    taskStates: new Map([['s1', {}], ['t1', {}]]),
    currentTaskId: 's1',
    moveTarget: { x: 1, y: 2 },
    moveDeadline: 999,
    activeMoveIntentId: 'm1',
    activeMoveTaskId: 's1',
    scheduler: {
      tasks,
      clearWhere(fn) {
        const removed = tasks.filter(fn).map((t) => t.id);
        for (const id of removed) tasks.splice(tasks.findIndex((t) => t.id === id), 1);
        return removed;
      },
    },
  };
  const runtime = {
    getAgent: (id) => id === 'a1' ? agent : null,
    submitIntent: async (_id, intent) => { intents.push(intent); return { ok: true }; },
  };
  const middleware = new AgentMiddleware({ runtime });
  const r = middleware.setPolicy('a1', { autoSabotage: false, autoTasks: true });
  assert.equal(r.ok, true);
  assert.deepEqual(tasks.map((t) => t.id), ['t1']);
  assert.equal(agent.currentTaskId, null);
  assert.equal(agent.moveTarget, null);
  assert.equal(intents.length, 1);
  assert.equal(intents[0].t, 'stop');
});

test('MCP 高层工具处理器把参数映射到外部中间层接口', async () => {
  const calls = [];
  const api = {
    observe: async (...args) => { calls.push(['observe', ...args]); return { ok: true }; },
    setGoal: async (...args) => { calls.push(['setGoal', ...args]); return { ok: true }; },
    setPolicy: async (...args) => { calls.push(['setPolicy', ...args]); return { ok: true }; },
    submitPoints: async (...args) => { calls.push(['submitPoints', ...args]); return { ok: true }; },
    answerDecision: async (...args) => { calls.push(['answerDecision', ...args]); return { ok: true }; },
    interrupt: async (...args) => { calls.push(['interrupt', ...args]); return { ok: true }; },
  };
  const h = createToolHandlers(api);
  await h.dttool_observe({ aiId: 'a1' });
  await h.dttool_set_goal({ aiId: 'a1', goal: '做任务', priority: 50 });
  await h.dttool_set_policy({ aiId: 'a1', policy: { alibi: 'high' } });
  await h.dttool_submit_points({ aiId: 'a1', points: [{ id: 'p', kind: 'custom', pos: { x: 1, y: 2 } }], tolerance: 20 });
  await h.dttool_answer_decision({ aiId: 'a1', decisionId: 'd1', choice: 'A' });
  await h.dttool_interrupt({ aiId: 'a1', action: 'pause', reason: '人工' });
  assert.deepEqual(calls.map((c) => c[0]), ['observe', 'setGoal', 'setPolicy', 'submitPoints', 'answerDecision', 'interrupt']);
  assert.deepEqual(calls[3][1], [{ id: 'p', kind: 'custom', pos: { x: 1, y: 2 } }]);
  assert.equal(calls[3][2].tolerance, 20);
});

test('HTTP 高层接口：目标、策略、点位、决策、中断与中间层状态', async () => {
  const runtime = makeRuntime();
  const middleware = new AgentMiddleware({ runtime, now: () => 1000 });
  const api = createApiServer({ runtime, middleware, now: () => 1000 });
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  const port = api.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    let r = await call('GET', '/api/middleware/status');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);

    r = await call('POST', '/api/ais/a1/goal', { goal: { type: 'wait', ms: 250 }, priority: 70 });
    assert.equal(r.status, 200);
    assert.equal(r.body.task.steps[0].action, 'wait');

    r = await call('GET', '/api/middleware/tasks');
    assert.equal(r.body.tasks.tasks.length, 1);

    r = await call('POST', '/api/ais/a1/policy', { policy: { alibi: 'high' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.policy, { alibi: 'high' });

    r = await call('POST', '/api/middleware/points', {
      points: [{ id: 'cache.1', kind: 'tactical', pos: { x: 5, y: 6 }, tags: ['hideCorpse'] }],
      options: { tolerance: 10 },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.accepted[0].pos, { x: 5, y: 6 });

    r = await call('POST', '/api/ais/a1/decision', { decisionId: 'd1', choice: 'left' });
    assert.equal(r.status, 200);
    assert.equal(r.body.decision.choice, 'left');

    r = await call('POST', '/api/ais/a1/interrupt', { action: 'cancel_tasks', reason: '重规划' });
    assert.equal(r.status, 200);
    assert.equal(r.body.action, 'cancel_tasks');
  } finally {
    await new Promise((resolve) => api.server.close(resolve));
  }
});

test('createHttpApi 暴露高层接口并请求正确路径', async () => {
  const calls = [];
  const api = createHttpApi({
    baseUrl: 'http://middle',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    },
  });
  await api.setGoal('a1', { goal: '目标' });
  await api.setPolicy('a1', { alibi: true });
  await api.submitPoints([{ id: 'p' }], { tolerance: 5 });
  await api.answerDecision('a1', { decisionId: 'd', choice: 'x' });
  await api.interrupt('a1', { action: 'stop' });
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), [
    '/api/ais/a1/goal',
    '/api/ais/a1/policy',
    '/api/middleware/points',
    '/api/ais/a1/decision',
    '/api/ais/a1/interrupt',
  ]);
  assert.deepEqual(calls[2].body, { points: [{ id: 'p' }], options: { tolerance: 5 } });
});
