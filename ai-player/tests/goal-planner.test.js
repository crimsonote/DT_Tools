import test from 'node:test';
import assert from 'node:assert/strict';

import { buildGoalTask } from '../src/goal-planner.js';
import { AgentMiddleware } from '../src/agent-middleware.js';

function runtimeWithView(view) {
  return {
    getAgent: (aiId) => aiId === 'a1' ? { view } : null,
    getSnapshot: () => ({ ais: [{ aiId: 'a1', view }] }),
  };
}

test('高层目标：wait 字符串和 ready 展开为合法任务步骤', async () => {
  const wait = await buildGoalTask({ aiId: 'a1', goal: '等待 800', now: () => 10 });
  assert.equal(wait.ok, true);
  assert.equal(wait.goalType, 'wait');
  assert.deepEqual(wait.task.steps, [{ t: 'wait', data: { ms: 800 } }]);

  const ready = await buildGoalTask({ aiId: 'a1', goal: { type: 'ready' }, now: () => 11 });
  assert.equal(ready.ok, true);
  assert.deepEqual(ready.task.steps, [{ t: 'ready', data: {} }]);
});

test('高层目标：move 只能引用已登记且重新校验通过的点位', async () => {
  const middleware = new AgentMiddleware({ now: () => 100 });
  middleware.spatial.points.set('lobby.safe', {
    id: 'lobby.safe', kind: 'tactical', scope: 'ephemeral', mapId: 'school',
    pos: { x: 12, y: 34 }, radius: 8, tags: [], requirements: {}, metadata: {},
    ttlMs: null, valid: true, validation: { ok: true }, createdAt: 1, validatedAt: 1, expiresAt: null,
  });
  middleware.spatial.validator = async (req) => ({ ok: true, candidate: { x: req.x + 1, y: req.y } });

  const moved = await buildGoalTask({ aiId: 'a1', goal: { type: 'move', pointId: 'lobby.safe' }, middleware, now: () => 10 });
  assert.equal(moved.ok, true);
  assert.deepEqual(moved.task.steps, [{ t: 'moveTo', data: { x: 13, y: 34, waypoint: true } }]);

  const missing = await buildGoalTask({ aiId: 'a1', goal: { type: 'move', pointId: 'missing' }, middleware });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'unknown_point');
});

test('高层目标：interact 由模型展开接近点与按键，未知语义明确拒绝', async () => {
  const middleware = new AgentMiddleware({ now: () => 100 });
  middleware.spatial.points.set('cabinet.front', {
    id: 'cabinet.front', kind: 'anchor', scope: 'match', mapId: 'school',
    pos: { x: 5, y: 6 }, radius: 8, tags: [], requirements: {}, metadata: {},
    ttlMs: null, valid: true, validation: { ok: true }, createdAt: 1, validatedAt: 1, expiresAt: null,
  });
  middleware.spatial.validator = async (req) => ({ ok: true, candidate: req.point.pos });

  const interact = await buildGoalTask({
    aiId: 'a1',
    goal: { type: 'interact', pointId: 'cabinet.front', targetId: '10031', key: 'e' },
    middleware,
  });
  assert.equal(interact.ok, true);
  assert.deepEqual(interact.task.steps, [
    { t: 'moveTo', data: { x: 5, y: 6, waypoint: true } },
    { t: 'press', data: { key: 'E', targetId: '10031' } },
  ]);

  const unknown = await buildGoalTask({ aiId: 'a1', goal: '调查最近线索', now: () => 1 });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'unsupported_goal');
  assert.equal(unknown.httpStatus, 422);
});

test('高层目标：task 只在当前公开任务状态可规划时展开', async () => {
  const view = {
    phase: 'survive',
    self: { playerId: 7, pos: { x: 0, y: 0 }, handItemId: -1 },
    devices: [{ deviceId: 10031, deviceType: 7, type: 'Cabinet', missionType: 0, stateList: [0], pos: { x: 50, y: 0 } }],
    mission: { progressMissionTypes: [1], waitMissionTypes: [], currentPoint: 1, goalPoint: 2 },
    currentTime: 30,
  };
  const blocked = await buildGoalTask({
    aiId: 'a1', goal: { type: 'task', missionType: 14 }, runtime: runtimeWithView(view), now: () => 10,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'goal_not_actionable');
});
