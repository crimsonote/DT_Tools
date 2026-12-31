// 作用：TaskPlanner 与 taskCatalog 覆盖的单元测试；全部使用夹具/公开状态，不依赖真实游戏。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TaskPlanner, TASK_CATALOG, loadTaskCatalog, analyzeMission, evaluateRequirement,
  taskCoverage, planTasks, selectTask, getDefaultTaskPlanner, TASK_PLANNER_PHASES,
} from '../src/tasks.js';

test('任务目录覆盖：结构化搬运、配对、序列任务进入自动子集，驱动类任务单列', () => {
  const cov = taskCoverage();
  assert.equal(cov.total, 31);
  assert.deepEqual(cov.auto.map((x) => x.type), [2, 3, 4, 10, 11, 12, 13, 15, 17, 18, 20, 23, 25, 26, 27, 28, 30, 35, 36, 37]);
  assert.deepEqual(cov.auto.filter((x) => x.template === 'carry').map((x) => x.type), [11, 17, 18, 20, 23, 25, 26, 27, 30, 36]);
  assert.deepEqual(cov.conditional.map((x) => x.type), [14]);
  const all = [...cov.auto, ...cov.conditional, ...cov.uncovered];
  const byType = Object.fromEntries(all.map((x) => [x.type, x]));
  const reasons = Object.fromEntries(cov.uncovered.map((x) => [x.type, x.reason]));
  assert.equal(reasons[31], 'unimplemented');
  for (const t of [1, 8, 34, 40]) assert.equal(reasons[t], 'minigame', `#${t} 应归为 minigame`);
  assert.equal(reasons[16], 'movement');
  for (const t of [7, 21, 22]) {
    assert.equal(reasons[t], 'needs_held_item', `#${t} 应归为 needs_held_item`);
  }
  assert.equal(cov.auto.length + cov.conditional.length + cov.uncovered.length, 31);
  assert.deepEqual(cov.structured.map((x) => x.type), [6, 7, 21, 22]);
  assert.ok(cov.structured.every((x) => x.auto === false));
  assert.deepEqual(cov.driverRequired.map((x) => x.type), [1, 8, 16, 34, 40]);
  assert.ok(cov.driverRequired.every((x) => x.driver === 'movement' || x.driver === 'minigame'));
  assert.equal(byType[17].template, 'carry');
  assert.equal(byType[18].template, 'carry');
  assert.equal(byType[20].template, 'carry');
  assert.equal(byType[28].template, 'ordered_sequence');
  assert.equal(byType[4].template, 'state_vector');
  assert.equal(byType[2].template, 'unordered_pair');
  assert.ok(byType[31].auto === false);
  // 后置等待（postClear）元数据：2→5s/1025、23→10s/1015、28→7s/1026、30→30s/1030
  assert.deepEqual([2, 23, 28, 30].map((t) => [t, byType[t].waits.postClearWaitSeconds, byType[t].waits.produces]), [[2, 5, 1025], [23, 10, 1015], [28, 7, 1026], [30, 30, 1030]]);
  // 14 等待型：serverWaitSeconds=20，postClearWaitSeconds=0
  assert.equal(cov.conditional[0].waits.serverWaitSeconds, 20);
  assert.equal(cov.conditional[0].waits.postClearWaitSeconds, 0);
  assert.equal(cov.auto.every((x) => x.auto === true), true);
  assert.ok(Array.isArray(TASK_CATALOG.summary.singleE));
  assert.equal(TASK_CATALOG.summary.singleE.length, 16);
  assert.deepEqual(TASK_CATALOG.summary.clientTimedE, [37]);
  assert.equal(analyzeMission(TASK_CATALOG.missions.find((m) => m.type === 10)).autoEligible, true);
  assert.equal(analyzeMission(TASK_CATALOG.missions.find((m) => m.type === 17)).reason, 'needs_item_acquire');
  // 空目录不崩
  const empty = new TaskPlanner({ catalog: { missions: [] } });
  assert.equal(empty.plan({ phase: 'survive', mission: { progressMissionTypes: [1] } }).length, 0);
  assert.equal(loadTaskCatalog().missions.length, 31);
  assert.ok(TASK_PLANNER_PHASES.includes('survive') && TASK_PLANNER_PHASES.includes('detective'));
});

test('TaskPlanner 安全子集：无小游戏单次 E 任务按奖励点与距离排序，手术小游戏不自动', () => {
  const planner = new TaskPlanner();
  const view = {
    phase: 'survive',
    mission: { progressMissionTypes: [1, 10, 12, 13, 37], waitMissionTypes: [2] },
    self: { playerId: 'p1', pos: { x: 0, y: 0 } },
    players: [],
    gates: { canScan: true },
    devices: [
      { deviceId: 11, type: 'Mission', missionType: 1, stateList: [2, 0], pos: { x: 1, y: 1 } },
      { deviceId: 12, type: 'Sample', missionType: 10, stateList: [1], pos: { x: 2, y: 2 } },
      { deviceId: 13, type: 'Rune', missionType: 12, stateList: [0, 1], pos: { x: 3, y: 3 } },
      { deviceId: 14, type: 'Warp', missionType: 13, stateList: [1, 0, 1], pos: { x: 4, y: 4 } },
      { deviceId: 15, type: 'Mission', missionType: 37, stateList: [1], pos: { x: 5, y: 5 } },
    ],
  };
  const before = JSON.stringify(view);
  const plans = planner.plan(view, { autoOnly: true });
  assert.equal(plans.length, 4);
  assert.deepEqual(plans.map((p) => p.type), [12, 13, 10, 37]);
  for (const p of plans) {
    assert.equal(p.auto, true);
    assert.equal(p.key, 'E');
    assert.equal(p.ready, true);
    assert.equal(p.steps[0].t, 'moveTo');
    assert.equal(p.steps[p.steps.length - 1].t, 'press');
    const pos = view.devices.find((d) => String(d.deviceId) === p.deviceId).pos;
    assert.deepEqual(p.steps[0].data, { x: pos.x, y: pos.y });
    assert.deepEqual(p.steps[p.steps.length - 1].data, { key: 'E', targetId: p.deviceId });
  }
  assert.deepEqual(planner.select(view), plans[0]);
  // 确定性：重复分析结果一致，且不修改输入
  assert.deepEqual(planner.analyze(view).candidates, planner.analyze(view).candidates);
  assert.equal(JSON.stringify(view), before);
  // 已在设备旁（≤0.5）：省略 moveTo，只发 press
  const near = {
    ...view, self: { playerId: 'p1', pos: { x: 2, y: 2 } },
    mission: { progressMissionTypes: [10], waitMissionTypes: [] }, devices: [view.devices[1]],
  };
  const nearPlan = planner.plan(near)[0];
  assert.equal(nearPlan.steps.length, 1);
  assert.deepEqual(nearPlan.steps[0], { t: 'press', data: { key: 'E', targetId: '12' } });
  // 排队中的任务（waitMissionTypes）不规划
  const adv = planner.analyze(view);
  assert.ok(adv.excluded.some((e) => e.type === 2 && e.reason === 'queued_wait'));
  // 设备状态未满足 / 状态未知 / 设备缺失
  const blocked = planner.analyze({
    phase: 'survive',
    mission: { progressMissionTypes: [1, 12, 10, 13], waitMissionTypes: [] },
    self: { pos: { x: 0, y: 0 } },
    devices: [
      { deviceId: 11, type: 'Mission', missionType: 1, stateList: [1, 0], pos: { x: 1, y: 1 } }, // StateList[0]!=2
      { deviceId: 13, type: 'Rune', missionType: 12, stateList: [1], pos: { x: 3, y: 3 } }, // StateList[1] 缺失
      { deviceId: 14, type: 'Warp', missionType: 13, stateList: [1, 0, 0], pos: { x: 4, y: 4 } }, // StateList[2]!=1
    ],
  });
  assert.equal(blocked.candidates.length, 0);
  const ex = (t) => blocked.excluded.find((e) => e.type === t)?.reason;
  assert.equal(ex(1), 'minigame');
  assert.equal(ex(12), 'device_state_unknown');
  assert.equal(ex(10), 'no_device');
  assert.equal(ex(13), 'device_not_ready');
  // 设备 missionType 不匹配时不能用（设备标记为任务 10，不能用于任务 37）
  const wrong = planner.analyze({
    phase: 'survive', mission: { progressMissionTypes: [37], waitMissionTypes: [] }, self: { pos: { x: 0, y: 0 } },
    devices: [{ deviceId: 15, type: 'Mission', missionType: 10, stateList: [2], pos: { x: 1, y: 1 } }],
  });
  assert.equal(wrong.candidates.length, 0);
  assert.equal(wrong.excluded.find((e) => e.type === 37).reason, 'no_device');
  // 设备缺 missionType 时按 type / deviceType 数字兜底
  const fallback = planner.analyze({
    phase: 'survive', mission: { progressMissionTypes: [10], waitMissionTypes: [] }, self: { pos: { x: 0, y: 0 } },
    devices: [
      { deviceId: 20, type: 'Sample', stateList: [1], pos: { x: 2, y: 2 } },
      { deviceId: 21, deviceType: 30, pos: { x: 3, y: 3 } },
    ],
  });
  assert.deepEqual(fallback.candidates.map((c) => c.deviceId), ['20'], '同类设备取更近的一台');
  const fallbackCode = planner.analyze({
    phase: 'survive', mission: { progressMissionTypes: [10], waitMissionTypes: [] }, self: { pos: { x: 0, y: 0 } },
    devices: [{ deviceId: 21, deviceType: 30, pos: { x: 3, y: 3 } }],
  });
  assert.deepEqual(fallbackCode.candidates.map((c) => c.deviceId), ['21']);
  // 只给 waitMissionTypes 不算活跃任务；无 mission 字段时用设备 missionType 兜底活跃集合
  const noMission = planner.analyze({
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    devices: [{ deviceId: 12, type: 'Sample', missionType: 10, stateList: [1], pos: { x: 2, y: 2 } }],
  });
  assert.deepEqual(noMission.activeMissionTypes, [10]);
  assert.deepEqual(noMission.candidates.map((c) => c.type), [10]);
});

test('TaskPlanner 接近点：在有可站立接近点时只选接近点', () => {
  const planner = new TaskPlanner();
  const view = {
    phase: 'survive',
    mission: { progressMissionTypes: [37], waitMissionTypes: [] },
    self: { playerId: 'p1', pos: { x: 95, y: 100 } },
    players: [],
    gates: {},
    devices: [{
      deviceId: 15, type: 'Mission', missionType: 37, stateList: [1], pos: { x: 100, y: 100 },
      approachPoints: [{ x: 40, y: 100 }, { x: 130, y: 100 }],
    }],
  };
  const plan = planner.plan(view, { autoOnly: true })[0];
  assert.deepEqual(plan.steps[0], { t: 'moveTo', data: { x: 130, y: 100 } });
  assert.equal(plan.devicePos.x, 130);
});

test('TaskPlanner 接近点：接近点列表为空时拒绝回退到不可交互设备中心', () => {
  const planner = new TaskPlanner();
  const res = planner.analyze({
    phase: 'survive',
    mission: { progressMissionTypes: [37], waitMissionTypes: [] },
    self: { pos: { x: 95, y: 100 } },
    devices: [{
      deviceId: 15, type: 'Mission', missionType: 37, stateList: [1],
      pos: { x: 100, y: 100 }, approachPoints: [],
    }],
  });
  assert.equal(res.candidates.length, 0);
  assert.equal(res.excluded.find((e) => e.type === 37)?.reason, 'no_device');
});

test('TaskPlanner 等待型：仅在设备可交互或已知等待时给出 wait/press 建议，auto 恒 false；非 field 阶段不规划', () => {
  const planner = new TaskPlanner();
  const mk = (devices, phase = 'survive') => ({
    phase,
    mission: { progressMissionTypes: [14], waitMissionTypes: [] },
    self: { pos: { x: 0, y: 0 } },
    devices,
  });
  // 计时中（StateList[0]==2，已计 5/20 秒）→ wait 15s + press，auto=false
  const waiting = planner.plan(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2, 20, 5], pos: { x: 3, y: 3 } }]), { autoOnly: false });
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].auto, false);
  assert.equal(waiting[0].reason, 'wait_in_progress');
  assert.equal(waiting[0].waitMs, 15000);
  assert.deepEqual(waiting[0].steps.map((s) => s.t), ['moveTo', 'wait', 'press']);
  assert.deepEqual(waiting[0].steps[1].data, { ms: 15000 });
  assert.deepEqual(waiting[0].steps[2].data, { key: 'E', targetId: '21' });
  // autoOnly（默认）永不包含等待型
  assert.equal(planner.plan(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2, 20, 5], pos: { x: 3, y: 3 } }])).length, 0);
  // 到点边界：StateList[2]==20 仍处于计数态 → 只等 1 秒兜底
  const almost = planner.plan(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2, 20, 20], pos: { x: 3, y: 3 } }]), { autoOnly: false })[0];
  assert.equal(almost.waitMs, 1000);
  // 设备已可交互（StateList[0]==3）→ 直接 press，无 wait
  const ready = planner.plan(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [3, 20, 20], pos: { x: 3, y: 3 } }]), { autoOnly: false })[0];
  assert.equal(ready.reason, 'wait_ready');
  assert.deepEqual(ready.steps.map((s) => s.t), ['moveTo', 'press']);
  // 未启动（StateList[0]==0/1）不主动等；状态缺失不猜
  const idle = planner.analyze(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [1, 0, 0], pos: { x: 3, y: 3 } }]));
  assert.equal(idle.candidates.length, 0);
  assert.equal(idle.excluded.find((e) => e.type === 14).reason, 'device_not_ready');
  const unknown = planner.analyze(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, pos: { x: 3, y: 3 } }]));
  assert.equal(unknown.candidates.length, 0);
  assert.equal(unknown.excluded.find((e) => e.type === 14).reason, 'device_state_unknown');
  const noTimer = planner.analyze(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2], pos: { x: 3, y: 3 } }]));
  assert.equal(noTimer.candidates.length, 0);
  assert.equal(noTimer.excluded.find((e) => e.type === 14).reason, 'device_state_unknown');
  // includeWait=false 时等待建议也不返回
  assert.equal(planner.plan(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2, 20, 5], pos: { x: 3, y: 3 } }]), { autoOnly: false, includeWait: false }).length, 0);
  // 非 field 阶段：不规划，给出 phase_not_field
  for (const phase of ['lobby', 'trial', 'ended']) {
    const res = planner.analyze(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2, 20, 5], pos: { x: 3, y: 3 } }], phase));
    assert.equal(res.candidates.length, 0, `${phase} 不应规划任务`);
    assert.equal(res.excluded.find((e) => e.type === 14)?.reason, 'phase_not_field');
  }
  // 调查期属于 field，允许等待建议（但仍 auto=false）
  const det = planner.plan(mk([{ deviceId: 21, type: 'Boiler', missionType: 14, stateList: [2, 20, 5], pos: { x: 3, y: 3 } }], 'detective'), { autoOnly: false });
  assert.equal(det.length, 1);
  assert.equal(det[0].auto, false);
});

test('TaskPlanner 自定义目录夹具：只选安全活跃任务，原因可观察；等待型只作 advisory；纯函数不修改输入', () => {
  const catalog = {
    missions: [
      { type: 101, enum: 'ScFixtureE', name: '夹具单次E', point: 5, category: 'singleE', steps: [{ kind: 'interact', device: 'Gadget', requires: 'StateList[0]==1' }] },
      { type: 102, enum: 'ScFixtureItem', name: '需手持', point: 9, category: 'singleE', steps: [{ kind: 'interact', device: 'Gadget', requires: '手持 1001' }] },
      { type: 103, enum: 'ScFixtureMulti', name: '多步', point: 9, category: 'multiInteract', steps: [{ kind: 'interact', device: 'Gadget', count: 2 }] },
      { type: 104, enum: 'ScFixtureWait', name: '等待', point: 9, category: 'waitThenInteract', steps: [{ kind: 'interact', device: 'Gadget' }, { kind: 'wait', seconds: 5 }, { kind: 'interact', device: 'Gadget' }], waits: [{ seconds: 5 }] },
      { type: 105, enum: 'ScFixtureUnknownReq', name: '未知条件', point: 9, category: 'singleE', steps: [{ kind: 'interact', device: 'Gadget', requires: 'MagicFlag>2' }] },
      { type: 106, enum: 'ScFixtureMini', name: '小游戏', point: 9, category: 'minigame', steps: [{ kind: 'minigame', device: 'Gadget' }] },
      { type: 107, enum: 'ScFixtureMove', name: '移动', point: 9, category: 'movement', steps: [{ kind: 'move', device: '玩家移动' }] },
    ],
  };
  const planner = new TaskPlanner({ catalog });
  const view = {
    phase: 'survive',
    mission: { progressMissionTypes: [101, 102, 103, 105, 106, 107, 999], waitMissionTypes: [104] },
    self: { pos: { x: 0, y: 0 } },
    players: [],
    gates: { canScan: false },
    devices: [
      { deviceId: 900, type: 'Gadget', missionType: 101, stateList: [1], pos: { x: 2, y: 0 } },
      { deviceId: 901, type: 'Gadget', missionType: 101, stateList: [1], pos: { x: 5, y: 0 } },
      { deviceId: 902, type: 'Gadget', missionType: 102, pos: { x: 1, y: 1 } },
      { deviceId: 903, type: 'Gadget', missionType: 103, pos: { x: 1, y: 2 } },
      { deviceId: 905, type: 'Gadget', missionType: 105, stateList: [1], pos: { x: 3, y: 0 } },
      { deviceId: 906, type: 'Gadget', missionType: 106, pos: { x: 4, y: 0 } },
      { deviceId: 907, type: 'Gadget', missionType: 107, pos: { x: 5, y: 0 } },
    ],
  };
  const snapshot = JSON.stringify(view);
  const res = planner.analyze(view);
  // 目录设备 'Gadget' 不在设备别名表，但设备上的 missionType 足够匹配；同任务多设备取最近 900
  assert.deepEqual(res.candidates.map((c) => `${c.type}:${c.deviceId}`), ['101:900']);
  assert.equal(res.excluded.find((e) => e.type === 104).reason, 'queued_wait');
  assert.equal(res.excluded.find((e) => e.type === 102).reason, 'needs_held_item');
  assert.equal(res.excluded.find((e) => e.type === 103).reason, 'multi_interact');
  assert.equal(res.excluded.find((e) => e.type === 105).reason, 'device_state_unknown');
  assert.equal(res.excluded.find((e) => e.type === 106).reason, 'minigame');
  assert.equal(res.excluded.find((e) => e.type === 107).reason, 'movement');
  assert.equal(res.excluded.find((e) => e.type === 999).reason, 'unknown_mission');
  assert.equal(JSON.stringify(view), snapshot);
  // 会议/大厅不产出任务
  assert.equal(planner.plan({ ...view, phase: 'trial' }).length, 0);
  assert.equal(planner.plan({ ...view, phase: 'lobby' }).length, 0);
  // 104 进入进度且设备可交互：只作为 advisory（auto=false）
  const waitView = {
    ...view,
    mission: { progressMissionTypes: [104], waitMissionTypes: [] },
    devices: [{ deviceId: 910, type: 'Gadget', missionType: 104, stateList: [3], pos: { x: 2, y: 2 } }],
  };
  assert.equal(planner.plan(waitView).length, 0);
  const adv = planner.plan(waitView, { autoOnly: false });
  assert.equal(adv.length, 1);
  assert.equal(adv[0].auto, false);
  // evaluateRequirement 纯函数
  assert.equal(evaluateRequirement('StateList[0]==2 && MissionType>0', { stateList: [2], missionType: 1 }).ok, true);
  assert.equal(evaluateRequirement('StateList[0]==2', { stateList: [1] }).ok, false);
  assert.equal(evaluateRequirement('MagicFlag>2', {}).unknown, true);
  assert.equal(evaluateRequirement('', {}).ok, true);
  // 便捷函数
  assert.ok(getDefaultTaskPlanner() instanceof TaskPlanner);
  assert.equal(selectTask({ phase: 'lobby', mission: { progressMissionTypes: [1] }, devices: [] }), null);
  assert.equal(planTasks({ phase: 'trial', mission: { progressMissionTypes: [1] } }).length, 0);
});

test('搬运任务：按当前来源与目标实例计算短链或长链，并生成显式取物/交付步骤', () => {
  const planner = new TaskPlanner();
  const mk17 = ({ hand = null, sourceRoom = 8, targetRoom = 8, sourceReady = true, targetState = [0, 2] } = {}) => ({
    phase: 'survive',
    self: { pos: { x: 0, y: 0 }, ...(hand ? { handItemId: hand } : {}) },
    mission: { progressMissionTypes: [17], waitMissionTypes: [] },
    devices: [
      ...(sourceReady ? [{ deviceId: 900, type: 'Storage', missionType: 17, stateList: [0, 0, 1008], roomId: sourceRoom, pos: { x: 1, y: 1 } }] : []),
      { deviceId: 901, type: 'Computer', missionType: 17, stateList: targetState, roomId: targetRoom, pos: { x: 4, y: 1 } },
    ],
  });
  const shortPlan = planner.plan(mk17(), { autoOnly: true })[0];
  assert.equal(shortPlan.template, 'carry');
  assert.equal(shortPlan.auto, true);
  assert.equal(shortPlan.carry.kind, 'short');
  assert.equal(shortPlan.reason, 'carry_short');
  assert.deepEqual(shortPlan.steps, [
    { t: 'moveTo', data: { x: 1, y: 1 } },
    { t: 'press', data: { key: 'E', targetId: '900', index: 2 } },
    { t: 'moveTo', data: { x: 4, y: 1 } },
    { t: 'press', data: { key: 'E', targetId: '901' } },
  ]);
  const longPlan = planner.plan(mk17({ targetRoom: 9 }), { autoOnly: true })[0];
  assert.equal(longPlan.carry.kind, 'long');
  assert.equal(longPlan.reason, 'carry_long');
  const held = planner.plan(mk17({ hand: '1008', sourceReady: false, targetRoom: 9 }), { autoOnly: true })[0];
  assert.equal(held.carry.kind, 'long', '手持阶段无法证明来源时保守按长链处理');
  assert.deepEqual(held.steps, [
    { t: 'moveTo', data: { x: 4, y: 1 } },
    { t: 'press', data: { key: 'E', targetId: '901' } },
  ]);
  const wrongHand = planner.plan(mk17({ hand: '1026', targetRoom: 9 }), { autoOnly: true })[0];
  assert.equal(wrongHand.steps[0].t, 'dropItem');
  const missingSource = planner.analyze(mk17({ sourceReady: false }));
  assert.equal(missingSource.candidates.length, 0);
  assert.equal(missingSource.excluded.find((e) => e.type === 17).reason, 'source_item_not_available');
  const notReady = planner.analyze(mk17({ targetState: [0, 1] }));
  assert.equal(notReady.excluded.find((e) => e.type === 17).reason, 'target_not_ready');
  // 图书馆房间 17 → 炼金房间 2：送书任务按当前实例是长链。
  const m11 = planner.plan({
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [11], waitMissionTypes: [] },
    devices: [
      { deviceId: 911, type: 'Storage', missionType: 11, stateList: [1051], roomId: 17, pos: { x: 1, y: 1 } },
      { deviceId: 912, type: 'Rune', roomId: 2, stateList: [1, 0, -1, 0, 1051], pos: { x: 30, y: 30 } },
    ],
  })[0];
  assert.equal(m11.carry.kind, 'long');
  assert.deepEqual(m11.steps.filter((s) => s.t === 'press').map((s) => s.data.targetId), ['911', '912']);
  // 人体模型从房间 29 到手术室房间 4，必须动态判为长链。
  const m18 = planner.plan({
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [18], waitMissionTypes: [] },
    devices: [
      { deviceId: 910, type: 'Harvest', missionType: 18, roomId: 29, bubble: 1009, pos: { x: 1, y: 1 } },
      { deviceId: 911, type: 'Mission', missionType: 18, roomId: 4, bubble: 1009, stateList: [0], pos: { x: 50, y: 50 } },
    ],
  })[0];
  assert.equal(m18.carry.kind, 'long');
  assert.deepEqual(m18.steps.filter((s) => s.t === 'press').map((s) => s.data.targetId), ['910', '911']);
});

test('结构任务：长链交付、有序槽位、药水颜色顺序、蜡烛目标向量和布尔状态', () => {
  const planner = new TaskPlanner();
  const view = (type, devices, hand = null) => ({
    phase: 'survive',
    self: { pos: { x: 0, y: 0 }, ...(hand ? { handItemId: hand } : {}) },
    mission: { progressMissionTypes: [type], waitMissionTypes: [] },
    devices,
  });
  const m20 = planner.plan(view(20, [
    { deviceId: 920, type: 'Mission', missionType: 20, bubble: 1025, roomId: 21, pos: { x: 2, y: 1 } },
  ], '1025'));
  assert.equal(m20.length, 1);
  assert.equal(m20[0].template, 'carry');
  assert.equal(m20[0].auto, true);
  assert.equal(m20[0].carry.kind, 'long');
  const m20wrong = planner.plan(view(20, [
    { deviceId: 921, type: 'Storage', missionType: 20, stateList: [1025], roomId: 4, pos: { x: 1, y: 1 } },
    { deviceId: 920, type: 'Mission', missionType: 20, bubble: 1025, roomId: 21, pos: { x: 2, y: 1 } },
  ], '1026'));
  assert.equal(m20wrong[0].steps[0].t, 'dropItem');
  assert.equal(m20wrong[0].carry.kind, 'long');
  const m25 = planner.plan(view(25, [
    { deviceId: 925, type: 'Miner', bubble: 1015, stateList: [1, 0], roomId: 13, pos: { x: 4, y: 1 } },
  ], '1015'));
  assert.equal(m25.length, 1);
  assert.equal(m25[0].carry.kind, 'long');
  const m25notReady = planner.analyze(view(25, [
    { deviceId: 925, type: 'Miner', bubble: 1015, stateList: [1, 1], roomId: 13, pos: { x: 4, y: 1 } },
  ], '1015'));
  assert.equal(m25notReady.excluded.find((e) => e.type === 25).reason, 'target_not_ready');
  // 28：槽位按 StateList[1] 再 StateList[2] 固定顺序；同一设备可连续携带不同 Index。
  const m28 = planner.plan(view(28, [
    { deviceId: 928, type: 'Mushroom', missionType: 28, stateList: [1, 3, 1, 0, 0, 7, 0], pos: { x: 2, y: 2 } },
  ]))[0];
  assert.equal(m28.template, 'ordered_sequence');
  assert.deepEqual(m28.steps.filter((s) => s.t === 'press').map((s) => s.data.index), [3, 1]);
  assert.equal(m28.pair.mode, 'ordered');
  // 35：先取 StateList[1] 指定的颜色，再按第二轮状态取第二色。
  const m35 = planner.plan(view(35, [
    { deviceId: 935, type: 'Potion', subType: 0, missionType: 35, stateList: [1, 1, 2, 0, 0, 0], pos: { x: 3, y: 1 } },
    { deviceId: 936, type: 'Potion', subType: 1, stateList: [1], pos: { x: 1, y: 1 } },
    { deviceId: 937, type: 'Potion', subType: 2, stateList: [1], pos: { x: 2, y: 1 } },
  ]))[0];
  assert.equal(m35.template, 'ordered_sequence');
  assert.deepEqual(m35.steps.filter((s) => s.t === 'press').map((s) => s.data.targetId), ['936', '935']);
  assert.equal(m35.pair.mode, 'ordered');
  // 4：书本 StateList[0..5] 给出六根蜡烛的目标向量，蜡烛按设备号映射后补足 0→1→2 的按键次数。
  const m4 = planner.plan(view(4, [
    { deviceId: 940, type: 'Occult', subType: 0, missionType: 4, stateList: [1, 2, 1, 2, 2, 1], pos: { x: 9, y: 9 } },
    ...Array.from({ length: 6 }, (_, i) => ({
      deviceId: 950 + i, type: 'Occult', subType: 2, stateList: [0], pos: { x: i, y: 0 },
    })),
  ]))[0];
  assert.equal(m4.template, 'state_vector');
  assert.equal(m4.stateVector.hint.length, 6);
  assert.deepEqual(
    m4.steps.filter((s) => s.t === 'press').map((s) => s.data.targetId),
    ['950', '951', '951', '952', '953', '953', '954', '954', '955'],
  );
  // 3：矿机第一次拉杆无颜色，第二次才携带目标颜色。
  const m3first = planner.plan(view(3, [
    { deviceId: 933, type: 'Miner', missionType: 3, stateList: [1, 5, 0, 2, 0], pos: { x: 2, y: 0 } },
  ]))[0];
  assert.equal(m3first.steps.find((s) => s.t === 'press').data.color, undefined);
  const m3second = planner.plan(view(3, [
    { deviceId: 933, type: 'Miner', missionType: 3, stateList: [1, 5, 1, 2, 0], pos: { x: 2, y: 0 } },
  ]))[0];
  assert.equal(m3second.steps.find((s) => s.t === 'press').data.color, 2);
  // 2/15：无序配对允许任意尚未要求的有效颜色/花朵先交。
  const m2 = planner.plan(view(2, [
    { deviceId: 902, type: 'Cancer', missionType: 2, stateList: [0, 0, 0, 0, 1022, 1023], pos: { x: 1, y: 1 } },
  ], '1022'))[0];
  assert.equal(m2.template, 'unordered_pair');
  assert.equal(m2.pair.mode, 'unordered');
  assert.equal(m2.steps.find((s) => s.t === 'press').data.index, 0);
});

test('多步与驱动能力：multi/movement/minigame/unimplemented 只标注能力与原因，不给伪步骤；postClear 等待与 14 等待型元数据', () => {
  const planner = new TaskPlanner();
  // 35：缺少目标扫描器时明确排除，不把 Storage 当成目标设备。
  const m35 = planner.analyze({
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [35], waitMissionTypes: [] },
    devices: [{ deviceId: 935, type: 'Storage', pos: { x: 1, y: 1 } }],
  });
  assert.equal(m35.candidates.length, 0);
  assert.equal(m35.excluded.find((e) => e.type === 35).reason, 'target_device_missing');
  // 1：正常客户端必须完成缝合小游戏并等待 1 秒，不进入自动单次 E 子集。
  const m1 = planner.analyze({
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [1], waitMissionTypes: [] },
    devices: [{ deviceId: 901, type: 'Mission', missionType: 1, stateList: [2], pos: { x: 1, y: 1 } }],
  });
  assert.equal(m1.candidates.length, 0);
  assert.equal(m1.excluded.find((e) => e.type === 1).reason, 'minigame');
  // 16 movement / 8 minigame：driver 能力标注，无 steps
  const m16 = planner.analyze({
    phase: 'survive', self: { pos: { x: 0, y: 0 } }, mission: { progressMissionTypes: [16], waitMissionTypes: [] }, devices: [],
  });
  assert.equal(m16.candidates.length, 0);
  const e16 = m16.excluded.find((e) => e.type === 16);
  assert.equal(e16.reason, 'movement');
  assert.equal(e16.template, 'movement_driver');
  assert.equal(e16.driver, 'movement');
  assert.equal(e16.capability, 'movement_driver');
  const m8 = planner.analyze({
    phase: 'survive', self: { pos: { x: 0, y: 0 } }, mission: { progressMissionTypes: [8], waitMissionTypes: [] },
    devices: [{ deviceId: 908, type: 'Craft', missionType: 8, pos: { x: 1, y: 1 } }],
  });
  assert.equal(m8.candidates.length, 0);
  const e8 = m8.excluded.find((e) => e.type === 8);
  assert.equal(e8.reason, 'minigame');
  assert.equal(e8.driver, 'minigame');
  assert.equal(planner.plan({ phase: 'survive', mission: { progressMissionTypes: [8, 16] }, devices: [] }, { autoOnly: false }).length, 0);
  // postClear 等待：23（取 1011 → 按 Charger → 清除后 10s 得 1015）
  const m23view = {
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [23], waitMissionTypes: [], addTime: 5 },
    phaseTime: 12,
    devices: [
      { deviceId: 923, type: 'Storage', missionType: 23, stateList: [1011], pos: { x: 1, y: 1 } },
      { deviceId: 924, type: 'Charger', bubble: 1011, stateList: [0, 0, 10], pos: { x: 3, y: 1 } },
    ],
  };
  const m23 = planner.analyze(m23view);
  assert.equal(m23.candidates.length, 1);
  const c23 = m23.candidates[0];
  assert.equal(c23.template, 'carry');
  assert.equal(c23.auto, true);
  assert.deepEqual(c23.steps.map((s) => s.t), ['moveTo', 'press', 'moveTo', 'press']);
  assert.equal(c23.postWait.seconds, 10);
  assert.equal(c23.postWait.produces, 1015);
  assert.equal(c23.postWait.remainingMs, null);
  assert.equal(c23.postWait.remainingKnown, false);
  assert.equal(c23.timing.afterClearSeconds, 10);
  assert.equal(c23.timing.occupiedSeconds, 0);
  // 没有公开计时 → remainingMs=null，不猜
  const m23noTime = planner.analyze({ ...m23view, phaseTime: undefined, mission: { progressMissionTypes: [23], waitMissionTypes: [] } });
  assert.equal(m23noTime.candidates[0].postWait.remainingMs, null);
  assert.equal(m23noTime.candidates[0].postWait.remainingKnown, false);
  // 14 等待型：StateList 已知计时 → wait(剩余) + press（auto=false）；元数据 serverWaitSeconds=20
  const m14 = planner.plan({
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [14], waitMissionTypes: [] },
    devices: [{ deviceId: 914, type: 'Boiler', missionType: 14, stateList: [2, 20, 5], pos: { x: 2, y: 2 } }],
  }, { autoOnly: false });
  assert.equal(m14.length, 1);
  assert.equal(m14[0].template, 'wait_then_interact');
  assert.equal(m14[0].auto, false);
  assert.equal(m14[0].waitSource, 'StateList[1]/StateList[2]');
  assert.equal(m14[0].waitMs, 15000);
  assert.equal(m14[0].waits.serverWaitSeconds, 20);
  assert.deepEqual(m14[0].steps.map((s) => s.t), ['moveTo', 'wait', 'press']);
  // 14 在 StateList[2] 缺失时不生成 wait（不猜）
  const m14unknown = planner.analyze({
    phase: 'survive', self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [14], waitMissionTypes: [] },
    devices: [{ deviceId: 914, type: 'Boiler', missionType: 14, stateList: [2, 20], pos: { x: 2, y: 2 } }],
  });
  assert.equal(m14unknown.candidates.length, 0);
  assert.equal(m14unknown.excluded.find((e) => e.type === 14).reason, 'device_state_unknown');
  // 31 unimplemented：结构信息但不给步骤
  const m31 = planner.analyze({ phase: 'survive', self: { pos: { x: 0, y: 0 } }, mission: { progressMissionTypes: [31], waitMissionTypes: [] }, devices: [] });
  assert.equal(m31.candidates.length, 0);
  assert.equal(m31.excluded.find((e) => e.type === 31).reason, 'unimplemented');
  assert.equal(m31.excluded.find((e) => e.type === 31).auto, false);
});

test('任务10设备匹配：同类设备存在明确任务类型时排除未激活实例', () => {
  const planner = new TaskPlanner({ catalog: TASK_CATALOG });
  const view = {
    phase: 'survive',
    self: { pos: { x: 0, y: 0 } },
    mission: { progressMissionTypes: [10], waitMissionTypes: [] },
    devices: [
      {
        deviceId: 10127, type: 'Sample', missionType: 0,
        stateList: [0, 0], pos: { x: 1, y: 0 },
      },
      {
        deviceId: 10128, type: 'Sample', missionType: 10,
        stateList: [1], pos: { x: 10, y: 0 },
      },
    ],
  };
  const plans = planner.plan(view, { autoOnly: true });
  assert.equal(plans.length, 1);
  assert.equal(plans[0].deviceId, '10128');
});
