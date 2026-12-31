// 作用：验证自动任务跨房间路由、过门方向和交互站位；使用合成导航图。
import test from 'node:test';
import assert from 'node:assert/strict';

import { PolicyEngine } from '../src/policies.js';

test('纵向连续过门保留第一扇门出口，只裁掉末门越过终点的站位', () => {
  const door = (from, to, targetId, fromY) => ({
    from, to, targetId, fromY, fromX: 100, kind: 'door', action: 'move', costSeconds: 0, trace: false,
  });
  const nav = {
    ok: true,
    nodes: [100, 300, 500].map((y, i) => ({ id: 'abc'[i], x: 100, y, roomId: i + 1 })),
    edges: [door('a', 'b', 1, 120), door('b', 'a', 1, 280),
      door('b', 'c', 2, 320), door('c', 'b', 2, 480)],
  };
  const engine = new PolicyEngine({ role: 'white' });
  const steps = engine._routeAutoTaskSteps({ nav, self: { pos: { x: 100, y: 150 }, speed: 560 } },
    { steps: [{ t: 'moveTo', data: { x: 100, y: 450 } }] }, 'survive');
  assert.deepEqual(steps.map(s => s.data.y), [280, 320, 450]);
});

for (const direction of [1, -1]) {
  for (const open of [true, false]) {
    test(`过门不越过目标，方向 ${direction}，开门状态 ${open}`, () => {
      const x = n => direction * n;
      const action = open ? 'move' : 'press:E';
      const nav = {
        ok: true,
        nodes: [100, 300, 500].map((n, i) => ({ id: 'abc'[i], x: x(n), y: 100, roomId: i === 2 ? 2 : 1 })),
        edges: [
          { from: 'a', to: 'b', kind: 'walk', costSeconds: 0.5, trace: false, action: 'move' },
          { from: 'b', to: 'c', kind: 'door', targetId: 9001, costSeconds: 0, trace: false, action, fromX: x(310), fromY: 110 },
          { from: 'c', to: 'b', kind: 'door', targetId: 9001, costSeconds: 0, trace: false, action, fromX: x(490), fromY: 110 },
        ],
      };
      const engine = new PolicyEngine({ role: 'white' });
      const route = start => engine._routeAutoTaskSteps({
        nav, self: { pos: { x: x(start), y: 100 }, speed: 560 },
      }, { steps: [{ t: 'moveTo', data: { x: x(460), y: 100 } }] }, 'survive');
      const steps = route(100);
      assert.deepEqual(steps.filter(s => s.t === 'moveTo').map(s => s.data.x), [x(310), x(460)]);
      assert.equal(steps.filter(s => s.t === 'press').length, open ? 0 : 1);
      if (open) assert.deepEqual(route(370).map(s => s.data.x), [x(460)]);
    });
  }
}

test('自动任务路由：跨房间任务先用显式门边生成走门路线，再接最终交互', () => {
  const nav = {
    ok: true,
    nodes: [
      { id: 'a', x: 100, y: 100, roomId: 1 },
      { id: 'b', x: 300, y: 100, roomId: 1 },
      { id: 'c', x: 500, y: 100, roomId: 2 },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'walk', costSeconds: 0.5, trace: false, action: 'move' },
      { from: 'b', to: 'c', kind: 'door', targetId: 9001, costSeconds: 0, trace: false, action: 'press:E', fromX: 310, fromY: 110 },
      { from: 'c', to: 'b', kind: 'door', targetId: 9001, costSeconds: 0, trace: false, action: 'press:E', fromX: 490, fromY: 110 },
    ],
  };
  const engine = new PolicyEngine({ role: 'black', options: { autoTasks: true } });
  const candidate = {
    type: 37,
    name: '秘密信号传输',
    deviceId: '88',
    steps: [
      { t: 'moveTo', data: { x: 560, y: 100 } },
      { t: 'press', data: { key: 'E', targetId: '88' } },
    ],
  };
  const steps = engine._routeAutoTaskSteps({
    self: { pos: { x: 100, y: 100 }, speed: 560, role: 'black' },
    role: 'black',
    nav,
  }, candidate, 'survive');
  assert.deepEqual(steps.map((s) => s.t), ['moveTo', 'press', 'wait', 'moveTo', 'moveTo', 'press']);
  assert.deepEqual(steps[0], { t: 'moveTo', data: { x: 310, y: 110, waypoint: true } });
  assert.deepEqual(steps[1], { t: 'press', data: { key: 'E', targetId: '9001' } });
  assert.deepEqual(steps[3], { t: 'moveTo', data: { x: 490, y: 110, waypoint: true } });
  assert.deepEqual(steps[steps.length - 1], { t: 'press', data: { key: 'E', targetId: '88' } });
});

test('自动任务路由：导航图已断开时跳过该候选，不退化为跨墙直走', () => {
  const nav = {
    ok: true,
    nodes: [{ id: 'a', x: 100, y: 100 }, { id: 'b', x: 500, y: 100 }],
    edges: [],
  };
  const engine = new PolicyEngine({ role: 'black' });
  const steps = engine._routeAutoTaskSteps({
    self: { pos: { x: 100, y: 100 }, speed: 560, role: 'black' },
    role: 'black',
    nav,
  }, {
    type: 37,
    deviceId: '88',
    steps: [{ t: 'moveTo', data: { x: 500, y: 100 } }, { t: 'press', data: { key: 'E', targetId: '88' } }],
  }, 'survive');
  assert.equal(steps, null);
});

test('自动任务多段移动：后一段从上一段终点继续规划，不重复第一段的门', () => {
  const nav = {
    ok: true,
    nodes: [
      { id: 'a', x: 0, y: 0 },
      { id: 'b', x: 100, y: 0 },
      { id: 'c', x: 500, y: 0 },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'door', targetId: 1, fromX: 10, fromY: 0, costSeconds: 0, trace: false, action: 'press:E' },
      { from: 'b', to: 'c', kind: 'door', targetId: 2, fromX: 110, fromY: 0, costSeconds: 0, trace: false, action: 'press:E' },
    ],
  };
  const engine = new PolicyEngine({ role: 'white', options: { autoTasks: true } });
  const steps = engine._routeAutoTaskSteps({
    self: { pos: { x: 0, y: 0 }, speed: 560, role: 'white' },
    role: 'white',
    nav,
    devices: [],
  }, {
    type: 17,
    deviceId: 't',
    steps: [
      { t: 'moveTo', data: { x: 100, y: 0 } },
      { t: 'press', data: { key: 'E', targetId: 'source' } },
      { t: 'moveTo', data: { x: 500, y: 0 } },
      { t: 'press', data: { key: 'E', targetId: 'target' } },
    ],
  }, 'survive');
  assert.deepEqual(
    steps.filter((s) => s.t === 'press').map((s) => s.data.targetId),
    ['1', 'source', '2', 'target'],
  );
});

test('自动任务路由：普通门缺少 fromX/fromY 时使用节点坐标，不生成 (0,0)', () => {
  const nav = {
    ok: true,
    nodes: [
      { id: 'a', x: 100, y: 100 },
      { id: 'b', x: 300, y: 100 },
      { id: 'c', x: 500, y: 100 },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'walk', costSeconds: 0.5, trace: false, action: 'move' },
      { from: 'b', to: 'c', kind: 'door', targetId: 9001, costSeconds: 0, trace: false, action: 'press:E', fromX: null, fromY: null },
    ],
  };
  const engine = new PolicyEngine({ role: 'black', options: { autoTasks: true } });
  const steps = engine._routeAutoTaskSteps({
    self: { pos: { x: 100, y: 100 }, speed: 560, role: 'black' },
    role: 'black',
    nav,
  }, {
    type: 37,
    deviceId: '88',
    steps: [
      { t: 'moveTo', data: { x: 600, y: 100 } },
      { t: 'press', data: { key: 'E', targetId: '88' } },
    ],
  }, 'survive');
  assert.deepEqual(steps[0], { t: 'moveTo', data: { x: 300, y: 100, waypoint: true } });
  assert.ok(steps.every((s) => s.t !== 'moveTo' || (s.data.x !== 0 || s.data.y !== 0)));
});

test('自动任务路由：首选任务设备不可达时改用同任务可达设备', () => {
  const nav = {
    ok: true,
    nodes: [
      { id: 'a', x: 0, y: 0 },
      { id: 'b', x: 100, y: 0 },
      { id: 'c', x: 0, y: 100 },
    ],
    edges: [
      { from: 'a', to: 'c', kind: 'walk', costSeconds: 1, trace: false, action: 'move' },
      { from: 'c', to: 'a', kind: 'walk', costSeconds: 1, trace: false, action: 'move' },
    ],
  };
  const engine = new PolicyEngine({ role: 'black', options: { autoTasks: true } });
  engine._planner = () => ({
    plan: () => [{
      type: 37,
      name: '秘密信号传输',
      deviceId: 'b',
      steps: [
        { t: 'moveTo', data: { x: 100, y: 0 } },
        { t: 'press', data: { key: 'E', targetId: 'b' } },
      ],
      alternates: [{ deviceId: 'c', devicePos: { x: 0, y: 100 }, distance: 100, deviceType: 'mission' }],
    }],
  });
  const proposal = engine._autoTaskProposal({
    self: { pos: { x: 0, y: 0 }, speed: 560, role: 'black' },
    role: 'black',
    nav,
    devices: [],
    mission: { progressMissionTypes: [37] },
  }, 'survive');
  assert.ok(proposal);
  assert.match(proposal.id, /:c$/);
  assert.deepEqual(proposal.steps[0], { t: 'moveTo', data: { x: 0, y: 100, waypoint: true } });
  assert.deepEqual(proposal.steps[proposal.steps.length - 1], { t: 'press', data: { key: 'E', targetId: 'c' } });
});

test('自动任务路由：已打开的门不按键，并使用两侧接近点穿过门洞', () => {
  const nav = {
    ok: true,
    nodes: [
      { id: 'a', x: 100, y: 100, roomId: 1 },
      { id: 'b', x: 200, y: 100, roomId: 1 },
      { id: 'c', x: 300, y: 100, roomId: 2 },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'walk', costSeconds: 0.5, trace: false, action: 'move' },
      { from: 'b', to: 'c', kind: 'door', targetId: 9001, costSeconds: 0, trace: false, action: 'move', fromX: 150, fromY: 110 },
      { from: 'c', to: 'b', kind: 'door', targetId: 9001, costSeconds: 0, trace: false, action: 'move', fromX: 340, fromY: 90 },
    ],
  };
  const engine = new PolicyEngine({ role: 'white', options: { autoTasks: true } });
  const steps = engine._routeAutoTaskSteps({
    self: { pos: { x: 100, y: 100 }, speed: 560, role: 'white' },
    role: 'white',
    nav,
  }, {
    type: 37,
    deviceId: '88',
    steps: [
      { t: 'moveTo', data: { x: 340, y: 100 } },
      { t: 'press', data: { key: 'E', targetId: '88' } },
    ],
  }, 'survive');
  assert.deepEqual(steps, [
    { t: 'moveTo', data: { x: 150, y: 110, waypoint: true } },
    { t: 'moveTo', data: { x: 340, y: 90, waypoint: true } },
    { t: 'moveTo', data: { x: 340, y: 100, waypoint: true } },
    { t: 'press', data: { key: 'E', targetId: '88' } },
  ]);
});

test('自动任务失败后切换同一设备的其他接近点', () => {
  const engine = new PolicyEngine({ role: 'white', options: { autoTasks: true } });
  engine._planner = () => ({
    plan: () => [{
      type: 10,
      name: '采集变异数据',
      deviceId: '10127',
      devicePos: { x: 10, y: 0 },
      steps: [
        { t: 'moveTo', data: { x: 10, y: 0 } },
        { t: 'press', data: { key: 'E', targetId: '10127' } },
      ],
      alternates: [],
    }],
  });
  const ctx = {
    phase: 'survive',
    now: 1000,
    self: { pos: { x: 0, y: 0 } },
    devices: [{
      deviceId: 10127,
      approachPoints: [{ x: 20, y: 0 }, { x: 10, y: 0 }],
    }],
    nav: undefined,
    failedKeys: new Map([['autoTask:10:10127', 2000]]),
  };
  const proposal = engine._autoTaskProposal(ctx, 'survive');
  assert.ok(proposal);
  assert.equal(proposal.key, 'autoTask:10:10127:a1');
  assert.equal(proposal.steps[0].data.x, 20);
  ctx.failedKeys.set('autoTask:10:10127:a1', 2000);
  assert.equal(engine._autoTaskProposal(ctx, 'survive'), null, '全部接近点冷却时不切回已失败点');
});

test('门接近点：相邻门重叠时改选进入侧且远离其他设备的站位', () => {
  const nav = {
    ok: true,
    nodes: [
      { id: 'u', x: 0, y: 0, roomId: 1 },
      { id: 'v', x: 0, y: 200, roomId: 2 },
    ],
    edges: [
      {
        from: 'u', to: 'v', kind: 'door', targetId: 10022,
        action: 'press:E', fromX: 10, fromY: 10, costSeconds: 0, trace: false,
      },
    ],
  };
  const devices = [
    {
      deviceId: 10022,
      approachPoints: [{ x: 10, y: 10 }, { x: 100, y: 10 }, { x: 160, y: 10 }, { x: 60, y: 190 }],
    },
    { deviceId: 10021, approachPoints: [{ x: 20, y: 10 }, { x: 0, y: 10 }] },
  ];
  const engine = new PolicyEngine({ role: 'white', options: { autoTasks: true } });
  const steps = engine._routeAutoTaskSteps({
    self: { pos: { x: 0, y: 0 }, speed: 560, role: 'white' },
    role: 'white',
    nav,
    devices,
  }, {
    type: 37,
    deviceId: '10022',
    steps: [
      { t: 'moveTo', data: { x: 0, y: 250 } },
      { t: 'press', data: { key: 'E', targetId: '88' } },
    ],
  }, 'survive');
  assert.equal(steps[0].t, 'moveTo');
  assert.equal(steps[0].data.x, 160);
  assert.equal(steps[0].data.y, 10);
});
