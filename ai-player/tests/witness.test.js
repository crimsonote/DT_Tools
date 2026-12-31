// 作用：验证个人目击的来源隔离、记忆衰减、行为追问与庭审边界；使用合成视图。
import test from 'node:test';
import assert from 'node:assert/strict';
import { WitnessMemory, personalSightings } from '../src/witness.js';
import { collectContextLines } from '../src/prompts.js';
import { meetingInputFromView } from '../src/cli.js';
import { analyzeMeeting } from '../src/meeting.js';
import { AgentMiddleware } from '../src/agent-middleware.js';

function scene() {
  return { roundId: 1, phase: 'survive', currentTime: 21, phaseTime: 410, roomId: 8,
    self: { playerId: 1, role: 'white', alive: true, speed: 4, pos: { x: 0, y: 0 } },
    players: [{ playerId: 2, visible: true, alive: true, handItemId: 1022, pos: { x: -2, y: 0 } }] };
}

test('持续同行只产生有来源的追问，不能改变投票与嫌疑分', () => {
  const v = scene(), memory = new WitnessMemory();
  for (let n = 0; n <= 6; n++) {
    v.self.pos.x = n * 2;
    v.players[0].pos.x = n * 2 - 2;
    v.currentTime = 21 + Math.floor(n / 2);
    memory.observe(v, n * 500);
  }
  v.phase = 'trial';
  v.witness = memory.observe(v, 5000);
  const [r] = personalSightings(v);
  assert.equal(r.start, 21);
  assert.equal(r.end, 24);
  assert.equal(r.observerRoom, 8);
  assert.equal(r.roomId, undefined);
  const lines = collectContextLines(v).self;
  assert.ok(lines.some(l => l.source === 'witness' && l.certainty === 'inferred'));
  const input = meetingInputFromView(v);
  const report = analyzeMeeting(input);
  const baseline = analyzeMeeting({ ...input, sightings: [] });
  assert.ok(report.questions.some(q => q.witnessId === r.id && q.targetId === 2));
  assert.deepEqual(report.suspects, baseline.suspects);
  assert.deepEqual(report.vote, baseline.vote);
  assert.equal(input.observations, undefined);
});

test('视野中断后不补全轨迹，短暂目击随时间淡化，换局清空', () => {
  const v = scene(), memory = new WitnessMemory();
  v.witness = memory.observe(v, 0);
  assert.equal(personalSightings({ ...v, self: { playerId: 3 } }).length, 0);
  assert.equal(personalSightings({ ...v, roundId: 7 }).length, 0);
  v.players[0].visible = false;
  v.players[0].handItemId = 999;
  memory.observe(v, 500);
  v.players[0].visible = true;
  v.players[0].handItemId = 1022;
  assert.equal(memory.observe(v, 1000).entries.length, 2);
  v.phase = 'trial';
  for (const r of memory.observe(v, 92000).entries) {
    assert.equal(r.item, null);
    assert.equal(r.lastPos, null);
    assert.deepEqual([r.start, r.end], [20, 29]);
  }
  v.roundId++;
  assert.equal(memory.observe(v, 93000).entries.length, 0);
});

test('平板全图、旁观、过期、死亡和不可见快照不记为目击', () => {
  for (const patch of [{ seeAll: true }, { stale: true }, { tablet: { seeAll: true } },
    { self: { ...scene().self, isSpectator: true } }, { self: { ...scene().self, alive: false } },
    { players: [{ ...scene().players[0], visible: false }] }]) {
    assert.equal(new WitnessMemory().observe({ ...scene(), ...patch }, 1).entries.length, 0);
  }
});

test('设备状态与产物时间不生成个人痕迹，只有已知本人线索使用记录时间', () => {
  const middleware = new AgentMiddleware({ runtime: { getAgent: () => ({ view: scene() }) } });
  const data = { deviceId: 3, playerId: 1, time: 23 };
  for (const type of ['deviceState', 'mission', 'clueSignal']) middleware.onEvent({ type, aiId: 'a', data });
  assert.equal(middleware.ledger.entries.size, 0);
  middleware.onEvent({ type: 'clue', aiId: 'a', data });
  assert.equal([...middleware.ledger.entries.values()][0].time, 23);
  middleware.onEvent({ type: 'scanDevice', aiId: 'a', data: { deviceId: 5, time: 200, clues: [
    { playerId: 1, time: 92, roomId: 7 }, { playerId: 2, time: 15 }, { playerId: 1, time: 140, destroyed: true },
  ] } });
  assert.deepEqual(middleware.ledger.list({ aiId: 'a' }).map(e => e.time), [23, 92]);
});
