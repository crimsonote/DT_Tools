import test from 'node:test';
import assert from 'node:assert/strict';

import { SpatialRegistry } from '../src/spatial-registry.js';
import { ResourceBroker } from '../src/resource-broker.js';
import { AsyncTaskOrchestrator, conditionMatches } from '../src/task-orchestrator.js';
import { TraceLedger } from '../src/trace-ledger.js';
import { AlibiPlanner, classifyAlibiDevice } from '../src/alibi-planner.js';
import { AgentMiddleware } from '../src/agent-middleware.js';

test('空间库：自定义坐标经模组校验后可吸附，非法点拒绝，临时点会过期', async () => {
  let now = 1000;
  const registry = new SpatialRegistry({
    now: () => now,
    validator: async ({ x, y, tolerance }) => {
      assert.equal(tolerance, 80);
      if (x === 10 && y === 10) return { ok: true, candidate: { x: 20, y: 10 }, snapped: true };
      return { ok: false, code: 'no_clearance', error: '物理净空不足' };
    },
  });
  const ok = await registry.add({
    id: 'cache.black.1', kind: 'tactical', scope: 'ephemeral',
    mapId: 'school', pos: { x: 10, y: 10 }, tags: ['hideCorpse'], ttlMs: 50,
  }, { tolerance: 80 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.point.pos, { x: 20, y: 10 });
  assert.equal(ok.point.valid, true);

  const bad = await registry.add({ id: 'bad.1', kind: 'custom', pos: { x: 1, y: 2 } }, { tolerance: 80 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'no_clearance');
  assert.equal(registry.get('bad.1'), null);

  now += 60;
  assert.equal(registry.get('cache.black.1'), null);
});

test('空间库：批量提交返回接受和拒绝明细，结构错误不会调用校验器', async () => {
  let calls = 0;
  const registry = new SpatialRegistry({ now: () => 10, validator: async () => { calls++; return { ok: true }; } });
  const result = await registry.addMany([
    { id: 'ok', kind: 'anchor', pos: { x: 1, y: 2 } },
    { id: 'bad id', kind: 'anchor', pos: { x: 1, y: 2 } },
    { id: 'bad-pos', kind: 'anchor', pos: { x: 'x', y: 2 } },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.rejected.length, 2);
  assert.equal(calls, 1);
});

test('资源租约：独占占用拒绝、续租、过期释放，共享观察可并存', () => {
  let now = 100;
  const broker = new ResourceBroker({ now: () => now, defaultTtlMs: 50 });
  const a = broker.acquire({ type: 'device', resourceId: 'device:9', aiId: 'a1', now });
  assert.equal(a.ok, true);
  const blocked = broker.acquire({ type: 'device', resourceId: 'device:9', aiId: 'a2', now });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'occupied');
  assert.equal(blocked.holder.aiId, 'a1');
  assert.equal(broker.renew({ type: 'device', resourceId: 'device:9', aiId: 'a1', ttlMs: 100, now: 120 }).ok, true);
  assert.equal(broker.canAcquire({ type: 'device', resourceId: 'device:9', aiId: 'a2', now: 170 }).ok, false);
  assert.equal(broker.canAcquire({ type: 'device', resourceId: 'device:9', aiId: 'a2', now: 221 }).ok, true);

  assert.equal(broker.acquire({ type: 'productWatch', resourceId: 'storage:1', aiId: 'a1', shared: true, now }).ok, true);
  assert.equal(broker.acquire({ type: 'productWatch', resourceId: 'storage:1', aiId: 'a2', shared: true, now }).ok, true);
  assert.equal(broker.list({ type: 'productWatch', now }).length, 2);
});

test('任务编排：等待不占身体，AI 可执行其他任务；事件唤醒后恢复', () => {
  let now = 1000;
  const tasks = new AsyncTaskOrchestrator({ now: () => now });
  const a = tasks.addTask({
    id: 'boiler', aiId: 'a1', template: 'triggerWaitCollect', priority: 100, missionType: 14,
    steps: [
      { t: 'press', data: { key: 'E', targetId: 5 }, wait: { type: 'devicestate', deviceId: 5, index: 0, equals: 3 } },
      { t: 'press', data: { key: 'E', targetId: 5 } },
    ],
  });
  assert.equal(a.ok, true);
  let action = tasks.beginNext('a1', now);
  assert.equal(action.action, 'press');
  assert.equal(tasks.beginNext('a1', now), null, '同一 AI 只能有一个身体动作');
  assert.equal(tasks.completeStep('a1', { ok: true, now: now + 10 }).state, 'waiting');

  tasks.addTask({
    id: 'other', aiId: 'a1', template: 'singleInteract', priority: 50,
    steps: [{ t: 'press', data: { key: 'E', targetId: 8 } }],
  });
  action = tasks.beginNext('a1', now + 20);
  assert.equal(action.taskId, 'other', '等待中的任务不应占住 AI');
  tasks.completeStep('a1', { ok: true, now: now + 30 });

  const ready = tasks.notify({ type: 'deviceState', deviceId: 5, stateList: [3] }, now + 40);
  assert.equal(ready.length, 1);
  action = tasks.beginNext('a1', now + 50);
  assert.equal(action.taskId, 'boiler');
  assert.equal(action.stepIndex, 1);
});

test('任务编排：资源被占用时跳过冲突任务，租约在等待时释放', () => {
  const broker = new ResourceBroker({ now: () => 0, defaultTtlMs: 1000 });
  broker.acquire({ type: 'device', resourceId: 'device:7', aiId: 'other', now: 0 });
  const tasks = new AsyncTaskOrchestrator({ resources: broker, now: () => 0 });
  tasks.addTask({
    id: 'conflict', aiId: 'a1', priority: 500, resource: { type: 'device', resourceId: 'device:7' },
    steps: [{ t: 'press', data: { key: 'E', targetId: 7 } }],
  });
  tasks.addTask({
    id: 'free', aiId: 'a1', priority: 10,
    steps: [{ t: 'press', data: { key: 'E', targetId: 8 } }],
  });
  const action = tasks.beginNext('a1', 0);
  assert.equal(action.taskId, 'free');
  assert.equal(tasks.getTask('conflict').state, 'blocked');
  assert.equal(tasks.getTask('conflict').blockedReason, 'occupied');

  broker.release({ type: 'device', resourceId: 'device:7', aiId: 'other' });
  assert.equal(tasks.beginNext('a1', 0), null, '当前任务未完成前仍不能切任务');
  tasks.completeStep('a1', { ok: true, now: 1 });
  const recovered = tasks.beginNext('a1', 2);
  assert.equal(recovered.taskId, 'conflict');
});

test('任务编排：超时等待失败，其他玩家完成共享任务会取消本地计划', () => {
  const tasks = new AsyncTaskOrchestrator({ now: () => 0 });
  tasks.addTask({
    id: 'wait', aiId: 'a1', template: 'triggerWaitCollect',
    steps: [
      { t: 'press', data: { key: 'E', targetId: 1 } },
      { t: 'press', data: { key: 'E', targetId: 1 } },
    ],
  });
  tasks.beginNext('a1', 0);
  tasks.completeStep('a1', { ok: true, now: 1 });
  tasks.registerWait({ taskId: 'wait', condition: { type: 'missionClear', missionType: 20 }, deadlineAt: 50 });
  const timed = tasks.tick(51);
  assert.equal(timed.failed[0].taskId, 'wait');
  assert.equal(tasks.getTask('wait').state, 'failed');

  tasks.addTask({ id: 'shared', aiId: 'a1', template: 'singleInteract', missionType: 17, steps: [{ t: 'press' }] });
  const invalidated = tasks.invalidateMission(17, 'other-player', 60, ['own-player']);
  assert.deepEqual(invalidated, ['shared']);
  assert.equal(tasks.getTask('shared').state, 'cancelled');
});

test('任务条件：设备状态、任务清除、服务端 tick 和未知条件保守匹配', () => {
  assert.equal(conditionMatches({ type: 'deviceState', deviceId: 2, index: 1, gte: 3 }, { type: 'deviceState', deviceId: 2, stateList: [0, 4] }), true);
  assert.equal(conditionMatches({ type: 'missionClear', missionType: 23 }, { type: 'missionClear', missionType: 23 }, 0), true);
  assert.equal(conditionMatches({ type: 'tick', at: 100 }, null, 99), false);
  assert.equal(conditionMatches({ type: 'tick', at: 100 }, null, 100), true);
  assert.equal(conditionMatches({ type: 'unknown' }, { type: 'unknown' }), false);
});

test('证据账本：同设备同时间槽去重更新时间，覆盖统计按槽计算', () => {
  const ledger = new TraceLedger({ slotSeconds: 60 });
  assert.equal(ledger.record({ aiId: 'a1', deviceId: 3, kind: 'flower', time: 10, roomId: 2 }).replaced, false);
  assert.equal(ledger.record({ aiId: 'a1', deviceId: 3, kind: 'flower', time: 50, roomId: 2 }).replaced, true);
  assert.equal(ledger.list({ aiId: 'a1' }).length, 1);
  assert.equal(ledger.list({ aiId: 'a1' })[0].time, 50);
  ledger.record({ aiId: 'a1', deviceId: 4, kind: 'mirror', time: 130, roomId: 3 });
  const coverage = ledger.coverage('a1', 0, 180);
  assert.deepEqual(coverage.coveredSlots, [0, 2]);
  assert.deepEqual(coverage.missingSlots, [1, 3]);
  assert.equal(ledger.hasRecent('a1', 3, 55, 0), true);
});

test('不在场证明：只对白色生存期生效，识别五类行为并避开受保护资源', () => {
  assert.equal(classifyAlibiDevice({ type: 'Mirror' }), 'mirror');
  assert.equal(classifyAlibiDevice({ type: 'Warp' }), 'warp');
  assert.equal(classifyAlibiDevice({ type: 'ChatDevice' }), 'chat');
  assert.equal(classifyAlibiDevice({ type: 'Flower', stateList: [2] }), 'flower');
  assert.equal(classifyAlibiDevice({ type: 'Mineral' }), 'mineral');

  const ledger = new TraceLedger({ slotSeconds: 60 });
  const broker = new ResourceBroker({ now: () => 10 });
  const planner = new AlibiPlanner({ ledger, broker, now: () => 10 });
  const devices = [
    { deviceId: 1, type: 'Mirror', stateList: [0, 0, 0], pos: { x: 10, y: 0 } },
    { deviceId: 2, type: 'Warp', stateList: [0], pos: { x: 20, y: 0 } },
    { deviceId: 3, type: 'ChatDevice', stateList: [0], pos: { x: 30, y: 0 } },
    { deviceId: 4, type: 'Flower', stateList: [2], pos: { x: 40, y: 0 } },
    { deviceId: 5, type: 'Mineral', stateList: [0, 0], pos: { x: 50, y: 0 } },
  ];
  const base = { aiId: 'a1', role: 'white', phase: 'survive', self: { playerId: 7, pos: { x: 0, y: 0 }, handItemId: -1 }, devices, gameTime: 125, now: 10, idle: true };
  assert.equal(planner.plan({ ...base, role: 'black' }).proposals.length, 0);
  assert.equal(planner.plan({ ...base, idle: false }).proposals.length, 0);
  const plan = planner.plan({ ...base, protectedResources: ['device:1'] });
  assert.equal(plan.ok, true);
  assert.equal(plan.tasks.length, 3);
  assert.equal(plan.tasks[0].meta.traceKind, 'warp');
  assert.ok(plan.tasks.every((t) => t.meta.deviceId !== 1));

  ledger.record({ aiId: 'a1', deviceId: 2, kind: 'warp', time: 125 });
  const next = planner.plan({ ...base, protectedResources: ['device:1'] });
  assert.equal(next.tasks[0].meta.deviceId, 3, '已覆盖设备应跳过');
});

test('中间层服务：点位校验、心跳、策略、任务驱动与意图回执回填', async () => {
  const handlers = new Map();
  const intents = [];
  const runtime = {
    client: {
      validatePoint: async (request) => ({ ok: true, candidate: { x: request.x + 1, y: request.y + 2 } }),
      heartbeat: async () => ({ ok: true }),
      safeHold: async () => ({ ok: true }),
    },
    world: { phase: 'survive' },
    on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name); },
    getSnapshot: () => ({ ais: [{ aiId: 'a1' }] }),
    getAgent: (id) => id === 'a1' ? { role: 'white', view: { self: { playerId: 7, pos: { x: 0, y: 0 }, handItemId: -1 }, devices: [{ deviceId: 9, type: 'Mirror', stateList: [0], pos: { x: 10, y: 10 } }] } } : null,
    submitIntent: async (aiId, intent) => { intents.push({ aiId, intent }); return { ok: true, id: intent.id }; },
  };
  const middleware = new AgentMiddleware({ runtime, now: () => 1000, heartbeatMs: 10000 });
  middleware.start();
  const points = await middleware.submitPoints([{ id: 'p1', kind: 'custom', pos: { x: 4, y: 5 } }]);
  assert.equal(points.ok, true);
  assert.deepEqual(points.accepted[0].pos, { x: 5, y: 7 });
  assert.equal(middleware.setPolicy('a1', { alibi: true }).ok, true);
  assert.equal(middleware.answerDecision('a1', { decisionId: 'd1', choice: 'left' }).ok, true);

  middleware.addTask({ id: 't1', aiId: 'a1', title: '测试', steps: [{ t: 'say', data: { text: '好' } }] });
  const sent = await middleware.executeNext('a1', 1000);
  assert.equal(sent.ok, true);
  assert.equal(intents[0].intent.id, 'orch:t1:0');
  handlers.get('event')?.({ event: { t: 'intent', aiId: 'a1', data: { id: 'orch:t1:0', ok: true } } });
  assert.equal(middleware.tasks.getTask('t1').state, 'completed');
  middleware.addTask({ id: 't2', aiId: 'a1', title: '自动驱动', steps: [{ t: 'say', data: { text: '二' } }] });
  const driven = await middleware.driveAll(1001);
  assert.equal(driven.ok, true);
  assert.equal(driven.results[0].ok, true);
  assert.equal(driven.results[0].action.taskId, 't2');
  await middleware.stop();
});

test('中间层事件：S_MISSION_CLEAR 规范化后唤醒等待，并取消他人完成的本地计划', () => {
  const runtime = {
    getSnapshot: () => ({ ais: [{ aiId: 'a1' }] }),
    getAgent: (id) => id === 'a1' ? { view: { self: { playerId: 7 } } } : null,
  };
  const middleware = new AgentMiddleware({ runtime, now: () => 1000 });
  middleware.addTask({
    id: 'wait20', aiId: 'a1', missionType: 20,
    steps: [
      { t: 'press', data: { key: 'E' }, wait: { type: 'missionClear', missionType: 20 } },
      { t: 'say', data: { text: '完成' } },
    ],
  });
  middleware.tasks.beginNext('a1', 1000);
  middleware.tasks.completeStep('a1', { ok: true, now: 1001 });

  middleware.addTask({ id: 'mine17', aiId: 'a1', missionType: 17, steps: [{ t: 'press' }] });
  middleware.onEvent({
    t: 'mission', aiId: 'a1',
    data: { kind: 'clear', clearedType: 20, completerId: 7 },
  }, 1002);
  assert.equal(middleware.tasks.getTask('wait20').state, 'ready');

  middleware.onEvent({
    t: 'mission', aiId: 'a1',
    data: { kind: 'clear', clearedType: 17, completerId: 99 },
  }, 1003);
  assert.equal(middleware.tasks.getTask('mine17').state, 'cancelled');
});

test('事件解析：兼容模组 AiEvent.t 字符串事件类型与旧数值时间', async () => {
  const { parseEvents } = await import('../src/protocol.js');
  const events = parseEvents([
    { seq: 1, aiId: 'a1', t: 'intent', data: { id: 'orch:t1:0', ok: true } },
    { seq: 2, aiId: 'a1', t: 12.5, type: 'phase', data: { phase: 'lobby' } },
  ]);
  assert.equal(events[0].type, 'intent');
  assert.equal(events[0].t, 0);
  assert.deepEqual(events[0].data, { id: 'orch:t1:0', ok: true });
  assert.equal(events[1].type, 'phase');
  assert.equal(events[1].t, 12.5);
});

test('热重启恢复：外部进程从模组快照认领已有 AI，不再次创建游戏内会话', async () => {
  const agents = new Map();
  const runtime = {
    world: {
      ais: new Map([['ai-1', { entry: {
        aiId: 'ai-1', name: '蓝测', characterId: 101,
        self: { characterId: 101, team: 'white', color: 'White' },
        team: { isBlackTeam: false, isMastermind: false },
      } }]]),
    },
    getAgent: (id) => agents.get(id) ?? null,
    register: (def) => { agents.set(def.aiId, def); return { aiId: def.aiId }; },
  };
  const middleware = new AgentMiddleware({ runtime });
  const result = await middleware.rehydrate({ attempts: 1 });
  assert.deepEqual(result.registered, ['ai-1']);
  assert.equal(agents.get('ai-1').role, 'white');
  assert.equal(agents.get('ai-1').characterId, '101');
  const again = await middleware.rehydrate({ attempts: 1 });
  assert.equal(again.skipped, true);
});
