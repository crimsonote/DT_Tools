import test from 'node:test';
import assert from 'node:assert/strict';

import { ModClient } from '../src/client.js';
import { AutoMissionDispatcher, commandSucceeded, supportedAutoMissionCatalog } from '../src/auto-mission.js';
import { runAutoRound } from '../src/auto-round.js';
import { AgentMiddleware } from '../src/agent-middleware.js';
import { createApiServer, startServe, fastTestRuntimeOptions, isFastTestEnabled } from '../src/cli.js';

function missionSnapshot({ phase = 'survive', roundId = 'r1', progress = [], wait = [] } = {}) {
  return {
    phase,
    roundId,
    ais: [{
      aiId: 'a1',
      view: { mission: { progressMissionTypes: progress, waitMissionTypes: wait } },
    }],
  };
}

test('ModClient.runCommand：以原始文本 POST /api/run，不 JSON 包装且不重试', async () => {
  const calls = [];
  const client = new ModClient({
    baseUrl: 'http://mod',
    retries: 3,
    transport: async (req) => {
      calls.push(req);
      return { status: 200, body: { ok: true, data: { ok: true, data: { mission: 37 } } } };
    },
  });
  const res = await client.runCommand('/givemission 37');
  assert.equal(res.data.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/run');
  assert.equal(calls[0].body, 'givemission 37');
  assert.equal(calls[0].rawBody, true);
  assert.equal(calls[0].headers['content-type'], 'text/plain; charset=utf-8');

  let attempts = 0;
  const failing = new ModClient({
    baseUrl: 'http://mod',
    retries: 3,
    retryDelayMs: 0,
    transport: async () => { attempts++; throw new Error('network down'); },
  });
  await assert.rejects(() => failing.runCommand('givemission 37'));
  assert.equal(attempts, 1);
});

test('支持任务目录来自 taskCoverage.auto，且排除尚未驱动的小游戏', () => {
  const catalog = supportedAutoMissionCatalog();
  for (const type of [10, 12, 13, 37]) {
    assert.ok(catalog.types.includes(type), `缺少受支持任务 #${type}`);
    assert.ok(catalog.names.get(type));
  }
  assert.equal(catalog.types.includes(1), false, '手术缝合小游戏未实现前不得自动补发');
  assert.deepEqual(catalog.types, [...catalog.types].sort((a, b) => a - b));
});

test('自动补发：场上已有受支持任务时不派发；无受支持任务时随机派发并等待确认', async () => {
  const snap = missionSnapshot({ progress: [17] });
  const calls = [];
  const runtime = {
    getSnapshot: () => snap,
    client: {
      runCommand: async (command) => {
        calls.push(command);
        const type = Number(String(command).split(/\s+/).pop());
        snap.ais[0].view.mission.progressMissionTypes = [type];
        return { ok: true, data: { ok: true, data: { mission: type } } };
      },
    },
  };
  const dispatcher = new AutoMissionDispatcher({
    runtime,
    supportedTypes: [1, 10, 12],
    rng: { next: () => 0 },
    observeGraceMs: 1000,
  });

  const first = await dispatcher.tick(1000);
  assert.equal(first.ok, true);
  assert.equal(first.dispatched, 1);
  assert.deepEqual(calls, ['givemission 1']);
  assert.equal(dispatcher.snapshot().awaiting.type, 1);

  const second = await dispatcher.tick(1100);
  assert.equal(second.skipped, 'supported_active');
  assert.deepEqual(calls, ['givemission 1']);

  snap.ais[0].view.mission.progressMissionTypes = [17];
  const third = await dispatcher.tick(1200);
  assert.equal(third.dispatched, 10, '连续补发不应选择上一次同类型任务');
  assert.deepEqual(calls, ['givemission 1', 'givemission 10']);
});

test('自动补发：非生存阶段、无任务面板和请求进行中均不重复派发', async () => {
  let snap = missionSnapshot({ phase: 'lobby', progress: [] });
  const calls = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const runtime = {
    getSnapshot: () => snap,
    client: { runCommand: async (command) => { calls.push(command); await pending; return { ok: true }; } },
  };
  const dispatcher = new AutoMissionDispatcher({ runtime, supportedTypes: [37], rng: { next: () => 0 } });
  assert.equal((await dispatcher.tick(100)).skipped, 'phase');
  assert.equal(calls.length, 0);

  snap = { phase: 'survive', roundId: 'r1', ais: [{ aiId: 'a1', view: {} }] };
  assert.equal((await dispatcher.tick(200)).skipped, 'mission_state_unavailable');
  assert.equal(calls.length, 0);

  snap = missionSnapshot({ progress: [17] });
  const first = dispatcher.tick(300);
  const second = await dispatcher.tick(310);
  assert.equal(second.skipped, 'in_flight');
  assert.equal(calls.length, 1);
  release();
  await first;
});

test('自动补发：拒绝或派发失败进入冷却，固定种子选择可复现', async () => {
  const snap = missionSnapshot({ progress: [] });
  let calls = 0;
  const runtime = {
    getSnapshot: () => snap,
    client: {
      runCommand: async () => {
        calls++;
        return { ok: true, data: { ok: false, error: 'mission in progress' } };
      },
    },
  };
  const dispatcher = new AutoMissionDispatcher({
    runtime,
    supportedTypes: [1, 10, 12, 13, 37],
    seed: 'fixed',
    retryDelayMs: 500,
  });
  const rejected = await dispatcher.tick(1000);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'mission in progress');
  assert.equal(calls, 1);
  assert.equal((await dispatcher.tick(1200)).skipped, 'cooldown');
  assert.equal(calls, 1);
  assert.equal((await dispatcher.tick(1501)).ok, false);
  assert.equal(calls, 2);

  assert.equal(commandSucceeded({ ok: true, data: { ok: true } }).ok, true);
  assert.equal(commandSucceeded({ ok: true, data: { ok: false, error: 'x' } }).ok, false);

  const choices = [];
  for (let i = 0; i < 2; i++) {
    const r = {
      getSnapshot: () => missionSnapshot({ progress: [] }),
      client: { runCommand: async (cmd) => { choices.push(cmd); return { ok: true }; } },
    };
    const d = new AutoMissionDispatcher({ runtime: r, supportedTypes: [1, 10, 12], rngSeed: 'same', rng: null, seed: 'same' });
    await d.tick(100);
  }
  assert.equal(choices[0], choices[1]);
});

test('自动补发：按实时设备状态过滤，在场任务暂不可执行时补发另一个就绪支持任务', async () => {
  const devices = [
    {
      deviceId: 10136, type: 'Warp', deviceType: 33, missionType: 13,
      stateList: [1, 0, 0, 0], pos: { x: 100, y: 0 },
    },
    {
      deviceId: 10088, type: 'Mission', deviceType: 6, missionType: 37,
      stateList: [1], pos: { x: 10, y: 0 },
    },
  ];
  const view = {
    phase: 'survive',
    self: { pos: { x: 0, y: 0 } },
    devices,
    mission: { progressMissionTypes: [13], waitMissionTypes: [] },
  };
  const snap = { phase: 'survive', roundId: 'r1', ais: [{ aiId: 'a1', view }] };
  const calls = [];
  const runtime = {
    getSnapshot: () => snap,
    client: {
      runCommand: async (command) => {
        calls.push(command);
        view.mission.progressMissionTypes = [13, 37];
        return { ok: true, data: { ok: true } };
      },
    },
  };
  const dispatcher = new AutoMissionDispatcher({
    runtime,
    supportedTypes: [13, 37],
    rng: { next: () => 0 },
    observeGraceMs: 1000,
    stallGraceMs: 5000,
  });
  const waiting = await dispatcher.tick(1000);
  assert.equal(waiting.skipped, 'supported_not_ready');
  assert.deepEqual(calls, []);

  const dispatched = await dispatcher.tick(6001);
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.dispatched, 37);
  assert.deepEqual(calls, ['givemission 37']);

  const observed = await dispatcher.tick(6100);
  assert.equal(observed.skipped, 'supported_active');
});

test('auto-round：配置策略并在阶段结束后返回，完成时记录清晰日志', async () => {
  const applied = [];
  const logs = [];
  let poll = 0;
  let currentNow = 0;
  const api = {
    status: async (aiId) => {
      if (!aiId) return { ok: true, ais: [{ aiId: 'ai-1' }] };
      poll++;
      return {
        ok: true,
        phase: poll === 1 ? 'survive' : 'ended',
        roundId: 'r1',
        ai: {
          aiId: 'ai-1',
          currentTaskId: poll === 1 ? 'task-37' : null,
          stats: { tasksDone: poll === 1 ? 0 : 1, failed: 0 },
          view: { mission: { progressMissionTypes: [37], waitMissionTypes: [] } },
        },
      };
    },
    setPolicy: async (aiId, policy) => { applied.push({ aiId, policy }); return { ok: true, policy }; },
    register: async () => { throw new Error('不应注册'); },
    request: async () => ({ ok: true, autoMission: { enabled: true } }),
  };
  const result = await runAutoRound({
    api,
    aiId: null,
    pollMs: 100,
    maxSeconds: 10,
    now: () => { currentNow += 100; return currentNow - 100; },
    sleep: async () => {},
    log: (level, message) => logs.push(`${level}:${message}`),
  });
  assert.equal(result.ok, true);
  assert.equal(result.completed, true);
  assert.equal(result.reason, 'ended');
  assert.equal(applied.length, 1);
  assert.equal(applied[0].aiId, 'ai-1');
  assert.equal(applied[0].policy.autoTasks, true);
  assert.equal(applied[0].policy.autoReady, true);
  assert.equal(applied[0].policy.autoSabotage, false);
  assert.equal(applied[0].policy.autoAttack, false);
  assert.ok(logs.some((line) => line.includes('自动整局完成')));
});

test('auto-round：没有 AI 时可自动注册，--once 配置后立即返回', async () => {
  const calls = [];
  const api = {
    status: async (aiId) => aiId
      ? { ok: true, phase: 'lobby', ai: { aiId: 'ai-test', view: {} } }
      : { ok: true, ais: [] },
    register: async (def) => { calls.push(['register', def]); return { ok: true, aiId: def.aiId }; },
    setPolicy: async (aiId, policy) => { calls.push(['policy', aiId, policy]); return { ok: true }; },
    request: async () => ({ ok: true, autoMission: { enabled: true } }),
  };
  const result = await runAutoRound({ api, aiId: 'ai-test', once: true, pollMs: 100, log: () => {} });
  assert.equal(result.ok, true);
  assert.equal(result.once, true);
  assert.deepEqual(calls.map((c) => c[0]), ['register', 'policy']);
  assert.equal(calls[0][1].remote, true);
});

test('策略热更新可切换 autoReady，供自动整局恢复大厅准备', () => {
  const agent = { policy: { options: {} }, policyOptions: {}, taskStates: new Map() };
  const runtime = { getAgent: (id) => id === 'a1' ? agent : null };
  const middleware = new AgentMiddleware({ runtime });
  middleware.setPolicy('a1', { autoReady: true, autoTasks: true });
  assert.equal(agent.autoReady, true);
  assert.equal(agent.policy.options.autoTasks, true);
  middleware.setPolicy('a1', { autoReady: false });
  assert.equal(agent.autoReady, false);
});

test('startServe：快速模式只调整中间层节拍，自动补发可通过环境开启并输出日志', async () => {
  const outputs = [];
  const handlers = new Map();
  let captured = null;
  let commands = 0;
  const runtime = {
    running: false,
    start() { this.running = true; },
    stop() { this.running = false; },
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    getSnapshot: () => missionSnapshot({ phase: 'lobby', progress: [] }),
    client: {
      baseUrl: 'http://mod',
      heartbeat: async () => ({ ok: true }),
      safeHold: async () => ({ ok: true }),
      runCommand: async () => { commands++; return { ok: true, data: { ok: true } }; },
    },
  };
  const env = { AI_PLAYER_FAST_TEST: '1', AI_PLAYER_AUTO_TEST_MISSIONS: '1' };
  assert.equal(isFastTestEnabled(env, {}), true);
  const started = await startServe({
    runtimeFactory: (options) => { captured = options; return runtime; },
    env,
    flags: { host: '127.0.0.1', port: 0 },
    io: { out: (line) => outputs.push(String(line)), err: (line) => outputs.push(String(line)) },
    autoStart: false,
    autoMiddleware: false,
  });
  try {
    assert.equal(captured.tickIntervalMs, 80);
    assert.equal(captured.moveReplanMs, 60000);
    assert.equal(captured.moveTimeoutMs, 30000);
    assert.equal(captured.pacerConfig.reaction.max, 0);
    assert.equal(captured.pacerConfig.delays.move.mean, 0);
    assert.equal(captured.pacerConfig.cooldowns.interact.min, 0);
    assert.equal(fastTestRuntimeOptions().tickIntervalMs, 80);
    assert.ok(started.autoMission);
    handlers.get('event')?.({
      event: { type: 'mission', aiId: 'a1', data: { kind: 'clear', clearedType: 37, completerId: 7 } },
    });
    assert.ok(outputs.some((line) => line.includes('任务清除 #37')));
    assert.equal(commands, 0, '大厅阶段不应补发任务');
  } finally {
    await started.close();
  }
});

test('中间层状态接口暴露任务补发状态', async () => {
  const runtime = {
    getSnapshot: () => missionSnapshot({ phase: 'lobby' }),
    on: () => () => {},
    client: { heartbeat: async () => ({ ok: true }) },
  };
  const autoMission = new AutoMissionDispatcher({ runtime, supportedTypes: [37] });
  const api = createApiServer({ runtime, autoMission });
  await new Promise((resolve) => api.server.listen(0, '127.0.0.1', resolve));
  try {
    const port = api.server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/middleware/status`);
    const body = await res.json();
    assert.equal(body.autoMission.enabled, true);
    assert.deepEqual(body.autoMission.supportedTypes, [37]);
  } finally {
    await new Promise((resolve) => api.server.close(resolve));
  }
});
