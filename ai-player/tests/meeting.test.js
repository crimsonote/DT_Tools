// ai-player/tests/meeting.test.js
// 覆盖：证据模型（可信度/时效/合法性/反场外）、会议推理（二次投票、双黑顺投、假命题/假陈述、时间线矛盾、
// 反场外信息）、提示上下文（预算/去重/不泄密）、计划 DSL（brain→compilePlan）、MCP 往返与 JSON-RPC 错误、
// CLI 参数解析与命令、HTTP 适配层。零第三方依赖，用 node:test。

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import * as E from '../src/evidence.js';
import * as M from '../src/meeting.js';
import * as P from '../src/prompts.js';
import * as B from '../src/brain.js';
import * as C from '../src/mcp.js';
import * as CLI from '../src/cli.js';
import * as PROTO from '../src/protocol.js';

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function playersOf(...list) {
  return list.map(([playerId, name, extra = {}]) => ({ playerId, name: name || `玩家${playerId}`, ...extra }));
}

/** 构造一份典型会议输入；overrides 覆盖顶层字段。 */
function baseMeeting(overrides = {}) {
  return {
    self: { playerId: 1, name: '白A', role: 'white' },
    players: playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D']),
    currentTime: 700,
    deaths: [{ playerId: 3, name: '白C', roomId: 3, deadTime: 600, deadTimeKnown: true }],
    ...overrides,
  };
}

// ===========================================================================
// 1. evidence.js
// ===========================================================================

describe('evidence.js：角色能力与命题合法性', () => {
  test('角色归一与能力：只有黑可以伪造命题和照片；黑幕不参与投票完成判定', () => {
    assert.equal(E.normalizeRole('Dark'), 'mastermind');
    assert.equal(E.normalizeRole('黑幕'), 'mastermind');
    assert.equal(E.normalizeRole('killer'), 'black');
    assert.equal(E.normalizeRole('白'), 'white');
    assert.equal(E.normalizeRole('???'), null);
    const black = E.roleCapabilities('black');
    const white = E.roleCapabilities('white');
    const mm = E.roleCapabilities('mastermind');
    assert.equal(black.canForgeProposition, true);
    assert.equal(black.canForgePhoto, true);
    assert.equal(white.canForgeProposition, false);
    assert.equal(white.canForgePhoto, false);
    assert.equal(mm.canForgeProposition, false);
    assert.equal(mm.canForgePhoto, false);
    assert.equal(mm.voteRequired, false);
    assert.equal(black.canLieInStatement && white.canLieInStatement && mm.canLieInStatement, true);
  });

  test('命题合法性（本地提示性判断）：黑方任意；白/黑幕本人或持有线索为合法；其余交给服务端；结构无效才判非法', () => {
    const info = { playerId: 2, time: 600, roomId: 3 };
    // 黑：任意命题合法，且可为假
    const byBlack = E.validatePropositionLegality({ role: 'black', submitterId: 2, info, clueKeys: [] });
    assert.equal(byBlack.legal, true);
    assert.equal(byBlack.canBeFalse, true);
    // 白：不是本人、自己的线索列表里也没有 → 本地无法判断（legal:null），不能判非法：
    // 服务端 ClueExists 检查所有设备的真实线索，可能仍然接受。
    const byWhite = E.validatePropositionLegality({ role: 'white', submitterId: 1, info, clueKeys: [] });
    assert.equal(byWhite.legal, null);
    assert.equal(byWhite.code, 'NOT_IN_LOCAL_CLUES');
    assert.equal(byWhite.canBeFalse, null);
    assert.match(byWhite.reason, /ClueExists|服务端/);
    // 白：关于本人的命题 → 合法且不能为假
    const own = E.validatePropositionLegality({ role: 'white', submitterId: 2, info, clueKeys: [] });
    assert.equal(own.legal, true);
    assert.equal(own.canBeFalse, false);
    assert.equal(own.code, 'SELF_PROPOSITION');
    // 黑幕：持有线索的命题 → 合法且不能伪造
    const backed = E.validatePropositionLegality({ role: 'mastermind', submitterId: 4, info, clueKeys: [E.clueKey(info)] });
    assert.equal(backed.legal, true);
    assert.equal(backed.canBeFalse, false);
    assert.equal(backed.code, 'BACKED_BY_CLUE');
    // 黑幕：不在自己线索列表、也不是本人 → 同样不判非法（legal:null），交给服务端
    const mmBad = E.validatePropositionLegality({ role: 'mastermind', submitterId: 4, info, clueKeys: [] });
    assert.equal(mmBad.legal, null);
    assert.equal(mmBad.code, 'NOT_IN_LOCAL_CLUES');
    assert.match(mmBad.reason, /服务端/);
    // 只有结构无效才是 legal:false
    const invalid = E.validatePropositionLegality({ role: 'white', submitterId: 1, info: null, clueKeys: [] });
    assert.equal(invalid.legal, false);
    assert.equal(invalid.code, 'INVALID_INFO');
  });

  test('角色线索 id：66613=黑，11037/11038=黑幕；普通玩家 id 不算角色线索', () => {
    assert.equal(E.roleClueRole(66613), 'black');
    assert.equal(E.roleClueRole(11037), 'mastermind');
    assert.equal(E.roleClueRole(11038), 'mastermind');
    assert.equal(E.roleClueRole(7), null);
    assert.equal(E.formatProposition({ playerId: 66613, time: 600, roomId: 3 }), '黑 在 10:00 出现在房间 3');
    assert.match(E.formatProposition({ playerId: 11037, time: 605, roomId: 3 }), /^黑幕 在 10:05 出现在房间 3$/);
    assert.equal(E.formatProposition({ playerId: 2, time: 420, roomId: 5 }, { 2: '小黑' }), '小黑 在 07:00 出现在房间 5');
    assert.equal(E.formatGameTime(null), '未知时间');
  });
});

describe('evidence.js：证据规范化、来源/时间/可见性/freshness/矛盾点', () => {
  test('自己的线索 = selfObserved，带来源、时间、可见性、freshness 与基础可信度', () => {
    const r = E.normalizeEvidence({ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 }, deviceId: 8 }, { selfId: 1, names: { 2: '黑B' }, currentTime: 640, roles: { 1: { role: 'white' } } });
    assert.equal(r.ok, true);
    const ev = r.evidence;
    assert.equal(ev.kind, 'selfObserved');
    assert.equal(ev.type, 'clue');
    assert.equal(ev.subjectId, 2);
    assert.equal(ev.time, 600);
    assert.equal(ev.roomId, 3);
    assert.equal(ev.visibility, 'private');
    assert.equal(ev.source.self, true);
    assert.equal(ev.freshness.level, 'fresh');
    assert.equal(ev.freshness.ageSec, 40);
    assert.ok(ev.credibility.score >= 0.8);
    assert.ok(ev.credibility.reasons.length > 0);
    assert.equal(ev.canBeFalse, undefined);
  });

  test('时效 fresh/recent/stale/unknown', () => {
    assert.equal(E.freshnessOf(600, 650).level, 'fresh');
    assert.equal(E.freshnessOf(600, 720).level, 'recent');
    const stale = E.freshnessOf(600, 1000);
    assert.equal(stale.level, 'stale');
    assert.equal(stale.stale, true);
    assert.equal(E.freshnessOf(null, 1000).level, 'unknown');
    assert.equal(E.freshnessOf(1000, 900).level, 'future');
  });

  test('陈述：kind=statement，任何人可撒谎；已确认黑方发言者可信度更低', () => {
    const ctx = { selfId: 1, currentTime: 700, roles: { 2: { role: 'black' }, 3: { role: 'white' } } };
    const a = E.normalizeEvidence({ type: 'statement', speakerId: 2, text: '我一直在房间 1', claim: { type: 'alibi', time: 600, roomId: 1 } }, ctx).evidence;
    const b = E.normalizeEvidence({ type: 'statement', speakerId: 3, text: '我看到黑B在房间3', claim: { type: 'sighting', playerId: 2, time: 600, roomId: 3 } }, ctx).evidence;
    assert.equal(a.kind, 'statement');
    assert.equal(a.claim.type, 'alibi');
    assert.equal(a.visibility, 'public');
    assert.ok(a.credibility.reasons.some((x) => x.includes('撒谎')));
    assert.ok(b.credibility.score > a.credibility.score, '已知白方的发言可信度应高于已知黑方');
    assert.equal(b.claim.type, 'sighting');
    assert.ok(a.contradictions === undefined);
  });

  test('命题：黑方提交者 credibility 低且 canBeFalse；非黑方不在自己线索列表的命题不判非法（按提交者身份给可信度）', () => {
    const info = { playerId: 3, time: 600, roomId: 3 };
    const roles = { 2: { role: 'black' }, 1: { role: 'white' }, 4: { role: 'mastermind' } };
    const fromBlack = E.normalizeEvidence({ type: 'proposition', submittedBy: 2, info }, { selfId: 1, roles, currentTime: 700 }).evidence;
    assert.equal(fromBlack.kind, 'submitted');
    assert.equal(fromBlack.legality.legal, true);
    assert.equal(fromBlack.legality.canBeFalse, true);
    assert.equal(fromBlack.canBeFalse, true);
    assert.ok(fromBlack.credibility.score <= 0.3);
    assert.ok(fromBlack.credibility.reasons.some((x) => x.includes('伪造命题')));

    // 白方提交、但不在自己的线索列表里：legal:null（交给服务端 ClueExists 判定），不再归零可信度
    const fromWhite = E.normalizeEvidence({ type: 'proposition', submittedBy: 1, info }, { selfId: 1, roles, currentTime: 700 }).evidence;
    assert.equal(fromWhite.legality.legal, null);
    assert.equal(fromWhite.legality.code, 'NOT_IN_LOCAL_CLUES');
    assert.equal(fromWhite.canBeFalse, null);
    assert.ok(fromWhite.credibility.score >= 0.85, `非黑方命题按身份给高可信度，实际 ${fromWhite.credibility.score}`);
    assert.ok(fromWhite.credibility.reasons.some((x) => x.includes('不能凭空伪造')));
  });

  test('照片：RecordTime=0/未提供 → 时间未知；非黑提交者高可信，黑方提交者可伪造', () => {
    const roles = { 2: { role: 'black' }, 5: { role: 'white' } };
    const unknownTime = E.normalizeEvidence({ type: 'photo', photoId: 11, ownerId: 5, recordTime: 0, roomId: 3 }, { selfId: 1, roles, currentTime: 700 }).evidence;
    assert.equal(unknownTime.kind, 'submitted');
    assert.equal(unknownTime.time, null);
    assert.equal(unknownTime.timeUnknown, true);
    assert.equal(unknownTime.freshness.level, 'unknown');
    assert.ok(unknownTime.credibility.reasons.some((x) => x.includes('时间')));
    const fromBlack = E.normalizeEvidence({ type: 'photo', photoId: 12, ownerId: 2, recordTime: 600, roomId: 3 }, { selfId: 1, roles, currentTime: 700 }).evidence;
    assert.ok(fromBlack.credibility.score <= 0.3);
    assert.ok(fromBlack.credibility.reasons.some((x) => x.includes('黑方')));
    const fromWhite = E.normalizeEvidence({ type: 'photo', photoId: 13, ownerId: 5, recordTime: 600, roomId: 3 }, { selfId: 1, roles, currentTime: 700 }).evidence;
    assert.ok(fromWhite.credibility.score >= 0.8);
    assert.equal(fromWhite.freshness.level, 'recent');
  });

  test('矛盾/印证会改变可信度（scoreCredibility），annotateContradictions 把矛盾点挂回证据', () => {
    const ev = E.normalizeEvidence({ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }, { selfId: 1, currentTime: 610 }).evidence;
    const base = ev.credibility.score;
    E.annotateContradictions([ev], [{ evidenceIds: [ev.id, 'other-1'] }], []);
    assert.deepEqual(ev.contradictions, ['other-1']);
    const re = E.scoreCredibility(ev, { roles: { 1: { role: 'white' } } });
    assert.ok(re.score < base);
    assert.ok(re.reasons.some((x) => x.includes('矛盾')));
    assert.match(E.describeEvidence({ ...ev, credibility: re, freshness: E.freshnessOf(600, 610) }), /矛盾=1/);
  });
});

describe('evidence.js：反场外信息（meta）', () => {
  test('classifyOutOfGame / filterOutOfGame 拒绝各种场外形态，保留合法证据', () => {
    const list = [
      { type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } },
      { type: 'clue', meta: true, info: { playerId: 2, time: 600, roomId: 3 } },
      { type: 'proposition', channel: 'god', info: { playerId: 2, time: 600, roomId: 3 }, submittedBy: 2 },
      { type: 'statement', speakerId: 2, text: 'x', visibility: 'server-truth' },
      { type: 'observation', serverTruth: { blackId: 2 }, playerId: 2, time: 600, roomId: 3 },
      { type: 'photo', ownerId: 2, recordTime: 600, roomId: 3, source: { channel: 'debug' } },
    ];
    const r = E.filterOutOfGame(list);
    assert.equal(r.kept.length, 1);
    assert.equal(r.rejected.length, 5);
    const codes = r.rejected.map((x) => x.code).sort();
    assert.deepEqual(codes, ['META_CHANNEL', 'META_CHANNEL', 'META_FIELD', 'META_FIELD', 'META_VISIBILITY']);
    assert.match(r.rejected[0].message, /场外|可见|meta|token|字段/i);
  });

  test('sanitizeKnownRoles 丢弃 god/meta 来源的身份；保留 private/rule 来源', () => {
    const r = E.sanitizeKnownRoles({
      2: 'black',
      3: { role: 'mastermind', source: 'god' },
      4: { role: 'mastermind', source: 'private' },
      5: { role: 'white', source: 'meta' },
      6: { role: 'nonsense' },
    });
    assert.deepEqual(Object.keys(r.roles).sort(), ['2', '4']);
    assert.equal(r.roles[2].role, 'black');
    assert.equal(r.roles[4].role, 'mastermind');
    assert.equal(r.rejected.length, 3);
    assert.ok(r.rejected.some((x) => x.playerId === 3 && x.code === 'META_ROLE_SOURCE'));
  });

  test('normalizeEvidence 对场外条目返回 outOfGame=true 且不产生证据', () => {
    const r = E.normalizeEvidence({ type: 'statement', speakerId: 2, text: 'hi', channel: 'god' }, {});
    assert.equal(r.ok, false);
    assert.equal(r.outOfGame, true);
    assert.equal(r.code, 'META_CHANNEL');
  });
});

// ===========================================================================
// 2. meeting.js
// ===========================================================================

describe('meeting.js：时间线矛盾与可解释评分', () => {
  test('不在场声明被自己的线索推翻 → alibi-conflict，嫌疑人分数升高，并生成追问', () => {
    const input = baseMeeting({
      clues: [{ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }],
      statements: [{ type: 'statement', speakerId: 2, text: '我 10:00 在房间 1，没去过房间 3', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    });
    const r = M.analyzeMeeting(input);
    assert.equal(r.ok, true);
    const ct = r.contradictions.find((c) => c.type === 'alibi-conflict');
    assert.ok(ct, '应检测到不在场声明冲突');
    assert.equal(ct.subjectId, 2);
    assert.match(ct.message, /自称 10:00 在房间 1/);
    const s2 = r.suspects.find((s) => s.playerId === 2);
    const s4 = r.suspects.find((s) => s.playerId === 4);
    assert.ok(s2.killer.score > 0.3, `黑方嫌疑应 > 0.3，实际 ${s2.killer.score}`);
    assert.ok(s2.killer.score > s4.killer.score);
    assert.ok(s2.killer.evidenceFor.some((e) => e.kind === 'alibi-conflict' || e.kind === 'scene'));
    assert.ok(r.questions.some((q) => q.targetId === 2 && /房间 1/.test(q.text)));
    // 投票建议指向嫌疑最高者，而不是随便投
    assert.equal(r.vote.targetId, 2);
  });

  test('同一人同一时刻出现在两个房间、死亡后仍有行踪 → 对应类型的矛盾', () => {
    const input = baseMeeting({
      clues: [
        { type: 'clue', info: { playerId: 2, time: 600, roomId: 3 }, ownerId: 1, id: 'c1' },
        { type: 'clue', info: { playerId: 2, time: 603, roomId: 6 }, ownerId: 1, id: 'c2' },
      ],
      deaths: [
        { playerId: 3, roomId: 3, deadTime: 600, deadTimeKnown: true },
        { playerId: 5, roomId: 7, deadTime: 500, deadTimeKnown: true },
      ],
      observations: [{ type: 'observation', playerId: 5, time: 560, roomId: 2, id: 'o1' }],
    });
    const r = M.analyzeMeeting(input);
    assert.ok(r.contradictions.some((c) => c.type === 'same-time-different-room' && c.subjectId === 2));
    const dead = r.contradictions.find((c) => c.type === 'dead-player-sighting' && c.subjectId === 5);
    assert.ok(dead);
    assert.match(dead.message, /公开死亡时间为 08:20/);
    // 两条互相矛盾的线索可信度应被扣减
    const evC1 = r.timeline; // 只用报告，不直接访问内部证据
    assert.ok(evC1.some((e) => e.kind === 'sighting' && e.subjectId === 2));
  });

  test('死亡时间未公开：不假装知道死亡时间，只用弱关联并声明不确定性', () => {
    const input = baseMeeting({
      deaths: [{ playerId: 3, roomId: 3, foundTime: 650 }],
      clues: [{ type: 'clue', info: { playerId: 2, time: 500, roomId: 3 } }],
    });
    const r = M.analyzeMeeting(input);
    const s2 = r.suspects.find((s) => s.playerId === 2);
    const scene = s2.killer.evidenceFor.find((e) => e.kind === 'scene-room-only');
    assert.ok(scene, '应只有 scene-room-only 弱关联');
    assert.ok(scene.reason.includes('死亡时间未公开'));
    assert.equal(s2.killer.evidenceFor.some((e) => e.kind === 'scene'), false);
    assert.ok(r.uncertainties.some((u) => u.includes('死亡时间未公开')));
    assert.ok(r.summary.deaths[0].deadTimeKnown === false);
  });

  test('已知身份（私有/规则）作为硬约束：已知黑=1、已知黑幕=1、已知白=0', () => {
    const r = M.analyzeMeeting(baseMeeting({
      knownRoles: { 2: 'black', 4: { role: 'mastermind', source: 'private' }, 5: 'white' },
      players: playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D'], [5, '白E']),
      clues: [{ type: 'clue', info: { playerId: 5, time: 600, roomId: 3 } }],
    }));
    const s2 = r.suspects.find((s) => s.playerId === 2);
    const s4 = r.suspects.find((s) => s.playerId === 4);
    const s5 = r.suspects.find((s) => s.playerId === 5);
    assert.equal(s2.killer.score, 1);
    assert.equal(s2.mastermind.score, 0);
    assert.equal(s4.mastermind.score, 1);
    assert.equal(s4.killer.score, 0);
    assert.equal(s5.killer.score, 0);
    assert.equal(s5.excluded, 'known-white');
    assert.equal(r.vote.targetId, 2, '已知黑方：白方应直接投黑');
    assert.match(r.vote.reason, /黑方/);
  });
});

describe('meeting.js：假命题 / 假陈述区分与可信度', () => {
  test('黑方伪造的命题权重很低，不能单独定一个人的罪；白方/黑幕的命题权重高', () => {
    const base = baseMeeting({
      players: playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D'], [5, '白E']),
      deaths: [{ playerId: 3, name: '白C', roomId: 3, deadTime: 600, deadTimeKnown: true }],
    });
    // 情形 1：黑方提交伪造命题，指控玩家 5 在 600 秒出现在房间 3
    const fromBlack = M.analyzeMeeting({
      ...base,
      knownRoles: { 2: 'black' },
      propositions: [{ type: 'proposition', submittedBy: 2, info: { playerId: 5, time: 600, roomId: 3 } }],
    });
    const b5 = fromBlack.suspects.find((s) => s.playerId === 5);
    // 情形 2：白方（不知道对方身份）提交同一命题
    const fromWhite = M.analyzeMeeting({
      ...base,
      propositions: [{ type: 'proposition', submittedBy: 2, info: { playerId: 5, time: 600, roomId: 3 } }],
    });
    const w5 = fromWhite.suspects.find((s) => s.playerId === 5);
    assert.ok(b5.killer.score < w5.killer.score, `黑方伪造命题的权重（${b5.killer.score}）应低于身份未知的提交者（${w5.killer.score}）`);
    assert.ok(fromBlack.uncertainties.some((u) => u.includes('黑方可以伪造')));
  });

  test('非黑方不在自己线索列表的命题不判非法：会议仍作为证据计入；meeting 的命题建议只取自己的线索', () => {
    // 玩家 1 是白方，持有自己的线索 (1,610,1)；另提交了 (2,600,3) 与 (1,600,3) 两条命题。
    const r = M.analyzeMeeting(baseMeeting({
      clues: [{ type: 'clue', info: { playerId: 1, time: 610, roomId: 1 } }],
      propositions: [
        { type: 'proposition', submittedBy: 1, info: { playerId: 2, time: 600, roomId: 3 } }, // 不在自己线索列表 → 本地不判非法
        { type: 'proposition', submittedBy: 1, info: { playerId: 1, time: 600, roomId: 3 } }, // 本人
      ],
    }));
    // 白方提交的命题按"非黑方不能伪造"计为可信证据：玩家 2 的现场嫌疑应上升（不再是 0）
    const s2 = r.suspects.find((s) => s.playerId === 2);
    assert.ok(s2.killer.score > 0.3, `命题应作为证据计入，实际 ${s2.killer.score}`);
    assert.ok(r.timeline.some((e) => e.kind === 'proposition' && e.subjectId === 2), '关于玩家 2 的命题应进入时间线');
    assert.ok(r.timeline.some((e) => e.kind === 'proposition' && e.subjectId === 1), '关于本人的命题应进入时间线');
    assert.equal(r.rejectedEvidence.some((x) => x.code === 'PROPOSITION_NOT_BACKED'), false);
    // meeting 的命题选材仍只取自己持有的线索 (1,610,1)，不会拿第三方命题去提议
    const prop = r.actionSuggestions.proposition;
    assert.equal(prop.skip, false);
    assert.deepEqual(prop.info, { playerId: 1, time: 610, roomId: 1 });
    assert.equal(prop.forged, false);
    assert.equal(prop.canForge, false);
  });

  test('假陈述：发言者身份影响可信度；黑方替队友辩护/指控的可信度低；已知白方发言更可信', () => {
    const ctx = { selfId: 1, currentTime: 700, roles: { 2: { role: 'black' }, 3: { role: 'white' }, 5: { role: 'white' } } };
    const acc = (speaker) => E.normalizeEvidence({ type: 'statement', speakerId: speaker, text: '我看到玩家 5 在房间 3', claim: { type: 'sighting', playerId: 5, time: 600, roomId: 3 } }, ctx).evidence;
    assert.ok(acc(3).credibility.score > acc(2).credibility.score);
    // 黑方的指控在 meeting 里权重更低（同样一条“玩家 5 在房间 3”的发言）
    const roster = playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D'], [5, '白E']);
    const a = M.analyzeMeeting(baseMeeting({
      players: roster,
      knownRoles: { 2: 'black' },
      statements: [{ type: 'statement', speakerId: 2, text: '玩家 5 在房间 3', claim: { type: 'sighting', playerId: 5, time: 600, roomId: 3 } }],
    }));
    const b = M.analyzeMeeting(baseMeeting({
      players: roster,
      knownRoles: { 2: 'white' },
      statements: [{ type: 'statement', speakerId: 2, text: '玩家 5 在房间 3', claim: { type: 'sighting', playerId: 5, time: 600, roomId: 3 } }],
    }));
    assert.ok(a.suspects.find((s) => s.playerId === 5).killer.score < b.suspects.find((s) => s.playerId === 5).killer.score);
  });

  test('角色线索：黑/黑幕留痕与候选人行踪同房间同时刻 → 对应假设加分', () => {
    const r = M.analyzeMeeting(baseMeeting({
      clues: [
        { type: 'clue', info: { playerId: 66613, time: 600, roomId: 3 }, id: 'role-black' },
        { type: 'clue', info: { playerId: 11037, time: 650, roomId: 5 }, id: 'role-mm' },
      ],
      observations: [
        { type: 'observation', playerId: 2, time: 601, roomId: 3, id: 'o-2' },
        { type: 'observation', playerId: 4, time: 652, roomId: 5, id: 'o-4' },
      ],
    }));
    const s2 = r.suspects.find((s) => s.playerId === 2);
    const s4 = r.suspects.find((s) => s.playerId === 4);
    assert.ok(s2.killer.evidenceFor.some((e) => e.kind === 'role-act'));
    assert.ok(s4.mastermind.evidenceFor.some((e) => e.kind === 'role-act'));
    assert.equal(r.roleActs.length, 2);
  });
});

describe('meeting.js：投票规则（原版 / 二次投票 / 双黑顺投）', () => {
  test('二次投票：首轮投出黑幕后重开一轮（不结算），第二轮黑幕不可投，并推断黑幕身份', () => {
    // 第一轮投票：1→4，2→4，3→4（4 被投出=黑幕）；第二轮记录：1→2
    const input = baseMeeting({
      rules: { secondVote: true },
      round: { index: 2, state: 'votephase' },
      votes: [
        { round: 1, voterId: 1, targetId: 4 }, { round: 1, voterId: 2, targetId: 4 }, { round: 1, voterId: 3, targetId: 4 },
        { round: 2, voterId: 1, targetId: 2 },
      ],
      knownRoles: { 2: 'black' },
    });
    const r = M.analyzeMeeting(input);
    assert.equal(r.round.index, 2);
    assert.equal(r.round.mastermindBarred, true);
    assert.equal(r.roles.inferredMastermindId, 4, '第二轮的唯一最高票（第一轮首名）即黑幕');
    assert.equal(r.roles.known[4].role, 'mastermind');
    assert.equal(r.vote.targetId, 2);
    assert.equal(r.vote.basis, 'killer');
    // 第二轮建议中黑幕不应出现在可投候选
    for (const alt of r.vote.alternatives) assert.notEqual(alt.playerId, 4);
    assert.ok(r.uncertainties.some((u) => u.includes('第二轮')));
  });

  test('二次投票：首轮只高置信锁定黑幕、黑方无证据 → 投黑幕以触发第二轮（mastermind-trigger-second-vote）', () => {
    const r = M.analyzeMeeting(baseMeeting({
      rules: { secondVote: true },
      knownRoles: { 4: { role: 'mastermind', source: 'private' } },
      // 没有任何指向玩家的黑方证据；让 killer 无法高置信
      players: playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D']),
    }));
    // 已知黑幕=硬约束，但黑方未知；首轮按默认 black-first：killer 无高置信 → 投黑幕触发二次投票
    assert.equal(r.vote.targetId, 4);
    assert.equal(r.vote.basis, 'mastermind-trigger-second-vote');
    assert.match(r.vote.reason, /二次投票/);
    // 第二轮预案存在且排除黑幕
    assert.ok(r.voteStrategy.white.round2);
    assert.notEqual(r.voteStrategy.white.round2.targetId, 4);
    assert.equal(r.voteStrategy.white.round2.excludedMastermindId, 4);
  });

  test('whiteVoteOrder 可配置：black-first 双黑确认直接投黑；mastermind-first 先黑幕后黑（两轮预案）', () => {
    const both = {
      rules: { secondVote: true },
      knownRoles: { 2: 'black', 4: 'mastermind' },
    };
    const blackFirst = M.analyzeMeeting(baseMeeting({ ...both, rules: { secondVote: true, whiteVoteOrder: 'black-first' } }));
    assert.equal(blackFirst.vote.targetId, 2);
    assert.equal(blackFirst.vote.basis, 'killer');
    assert.equal(blackFirst.voteStrategy.white.round1.targetId, 2);

    const mmFirst = M.analyzeMeeting(baseMeeting({ ...both, rules: { secondVote: true, whiteVoteOrder: 'mastermind-first' } }));
    assert.equal(mmFirst.vote.targetId, 4);
    assert.equal(mmFirst.vote.basis, 'mastermind-trigger-second-vote');
    assert.equal(mmFirst.voteStrategy.white.round1.targetId, 4);
    // 第二轮预案：黑幕（4）已出局，应投黑方（2）
    assert.equal(mmFirst.voteStrategy.white.round2.targetId, 2);
    assert.equal(mmFirst.voteStrategy.white.round2.basis, 'killer');
    assert.equal(mmFirst.voteStrategy.white.round2.excludedMastermindId, 4);
  });

  test('原版（无二次投票）：投出黑幕直接结算；MastermindVoteLoss 开启时黑幕判负；关闭时不建议投黑幕', () => {
    const common = { knownRoles: { 4: 'mastermind' }, rules: { secondVote: false } };
    const withLoss = M.analyzeMeeting(baseMeeting({ ...common, rules: { secondVote: false, mastermindVoteLoss: true } }));
    assert.equal(withLoss.vote.targetId, 4);
    assert.equal(withLoss.vote.basis, 'mastermind');
    assert.equal(withLoss.voteStrategy.white.round2, null);
    const noLoss = M.analyzeMeeting(baseMeeting({ ...common, rules: { secondVote: false, mastermindVoteNoLoss: true } }));
    assert.equal(noLoss.rules.mastermindVoteLoss, false, 'MastermindVoteNoLoss=true 等价于 mastermindVoteLoss=false');
    assert.notEqual(noLoss.vote.targetId, 4, '黑幕被投出不判负时不应建议投黑幕');
    assert.ok(noLoss.uncertainties.some((u) => u.includes('原版规则')));
  });

  test('双黑顺投（黑方视角）：默认黑幕先投、黑方跟投同一目标；不投自己与队友', () => {
    const r = M.analyzeMeeting(baseMeeting({
      self: { playerId: 2, name: '黑B', role: 'black' },
      knownRoles: { 4: { role: 'mastermind', source: 'private' } },
      // 让白方 3 看起来最可疑（公开证据），成为替罪羊
      observations: [{ type: 'observation', playerId: 3, time: 600, roomId: 3 }],
      statements: [{ type: 'statement', speakerId: 3, text: '我 10:00 在房间 1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    }));
    const team = r.voteStrategy.blackTeam;
    assert.equal(team.doubleBlack, true);
    assert.deepEqual(team.order, ['mastermind', 'black']);
    assert.equal(team.sequence.length, 2);
    assert.equal(team.sequence[0].role, 'mastermind');
    assert.equal(team.sequence[0].playerId, 4);
    assert.equal(team.sequence[1].role, 'black');
    assert.equal(team.sequence[1].playerId, 2);
    assert.equal(team.sequence[0].targetId, team.sequence[1].targetId, '顺投：两人必须投同一目标');
    assert.ok(team.sequence[0].targetId !== 2 && team.sequence[0].targetId !== 4);
    assert.equal(r.vote.targetId, team.targetId);
    assert.match(r.vote.reason, /黑幕.*先投/);
    assert.equal(r.roles.doubleBlack, true);
    const prop = r.actionSuggestions.proposition;
    assert.equal(r.self.capabilities.canForgeProposition, true);
    // 黑方可以伪造命题（没有自己的线索时给出模板，canForge=true）
    assert.equal(prop.skip, false);
    assert.equal(prop.canForge, true);
    assert.equal(prop.legal, true);
  });

  test('双黑顺投顺序可配置：black-first 时黑方先投、黑幕跟投；none 时不合票', () => {
    const base = {
      self: { playerId: 2, name: '黑B', role: 'black' },
      knownRoles: { 4: 'mastermind' },
      observations: [{ type: 'observation', playerId: 3, time: 600, roomId: 3 }],
    };
    const bf = M.analyzeMeeting(baseMeeting({ ...base, rules: { blackTeamVoteOrder: 'black-first' } }));
    assert.deepEqual(bf.voteStrategy.blackTeam.order, ['black', 'mastermind']);
    assert.match(bf.vote.reason, /你先投/);
    assert.equal(bf.voteStrategy.blackTeam.sequence[1].role, 'mastermind');
    const none = M.analyzeMeeting(baseMeeting({ ...base, rules: { blackTeamVoteOrder: 'none', blackTeamFollow: false } }));
    assert.deepEqual(none.voteStrategy.blackTeam.order, []);
    assert.equal(none.voteStrategy.blackTeam.follow, false);
    assert.ok(none.voteStrategy.blackTeam.cautions.some((c) => c.includes('blackTeamVoteOrder=none')));
  });

  test('黑幕视角：黑幕不能伪造命题（无合法命题则沉默）；黑幕先投替罪羊；不投自己', () => {
    const r = M.analyzeMeeting(baseMeeting({
      self: { playerId: 4, name: '黑幕D', role: 'mastermind' },
      knownRoles: { 2: { role: 'black', source: 'private' } },
      observations: [{ type: 'observation', playerId: 3, time: 600, roomId: 3 }],
    }));
    const prop = r.actionSuggestions.proposition;
    assert.equal(prop.skip, true);
    assert.equal(prop.canForge, false);
    assert.match(prop.reason, /不能伪造命题|只能提交本人/);
    const team = r.voteStrategy.blackTeam;
    assert.equal(team.doubleBlack, true);
    assert.deepEqual(team.order, ['mastermind', 'black']);
    assert.match(r.vote.reason, /你先投/);
    assert.ok(r.vote.targetId !== 4 && r.vote.targetId !== 2);
    // 照片：黑幕不能伪造
    assert.equal(r.actionSuggestions.photo.canForge, false);
  });

  test('第二轮（黑幕已出局）：黑方/黑幕顺投仍成立，黑幕不再有投票完成的约束', () => {
    const r = M.analyzeMeeting(baseMeeting({
      self: { playerId: 2, name: '黑B', role: 'black' },
      rules: { secondVote: true },
      round: { index: 2, state: 'votephase' },
      knownRoles: { 4: { role: 'mastermind', source: 'private' } },
      votes: [{ round: 1, voterId: 1, targetId: 4 }, { round: 1, voterId: 2, targetId: 4 }, { round: 1, voterId: 3, targetId: 4 }],
      observations: [{ type: 'observation', playerId: 3, time: 600, roomId: 3 }],
    }));
    const team = r.voteStrategy.blackTeam;
    assert.equal(r.round.mastermindBarred, true);
    assert.equal(team.doubleBlack, true);
    assert.equal(team.targetId != null, true);
    assert.notEqual(team.targetId, 4);
    assert.ok(r.voteStrategy.blackTeam.cautions.some((c) => c.includes('第二轮')));
  });

  test('平票/无人投票：提示风险；已知白方/自己/死者不会被推荐', () => {
    const r = M.analyzeMeeting(baseMeeting({
      knownRoles: { 5: 'white' },
      players: playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D'], [5, '白E']),
      votes: [{ round: 1, voterId: 2, targetId: 2 }, { round: 1, voterId: 3, targetId: 4 }],
    }));
    assert.equal(r.vote.targetId === 1 || r.vote.targetId === 3 || r.vote.targetId === 5, false, '不应推荐投自己/死者/已知白方');
    assert.ok(r.vote.cautions.length > 0);
    assert.ok(r.uncertainties.some((u) => u.includes('平票')));
    // 公开票型对照：给出 consensus 字段（可能为 null）
    assert.ok(r.vote.consensus === null || typeof r.vote.consensus === 'object');
  });

  test('确定性：同一输入多次分析结果完全一致，且不修改输入', () => {
    const input = baseMeeting({
      clues: [{ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }],
      statements: [{ type: 'statement', speakerId: 2, text: '我在房间1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    });
    const snapshot = JSON.stringify(input);
    const a = M.analyzeMeeting(input);
    const b = M.analyzeMeeting(input);
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    assert.equal(JSON.stringify(input), snapshot);
    assert.equal(a.meta.outOfGameUsed, false);
    assert.ok(a.uncertainties.some((u) => u.includes('不使用场外信息')));
  });
});

describe('meeting.js：反场外信息污染', () => {
  test('带 meta/god/serverTruth 的线索、命题、发言、已知身份、死亡信息一律拒绝，不进入评分', () => {
    const input = baseMeeting({
      knownRoles: { 2: { role: 'black', source: 'god' }, 4: { role: 'mastermind', source: 'server-truth' } },
      clues: [
        { type: 'clue', info: { playerId: 2, time: 600, roomId: 3 }, meta: true }, // 场外
        { type: 'clue', info: { playerId: 4, time: 620, roomId: 3 }, channel: 'god' },
      ],
      propositions: [
        { type: 'proposition', submittedBy: 4, info: { playerId: 2, time: 600, roomId: 3 }, godView: true },
        { type: 'proposition', submittedBy: 2, info: { playerId: 5, time: 600, roomId: 3 }, channel: 'admin' },
      ],
      statements: [
        { type: 'statement', speakerId: 2, text: '我是白方', visibility: 'server-truth', claim: { type: 'role', role: 'white' } },
        { type: 'statement', speakerId: 4, text: '黑是 2', meta: true },
      ],
      players: playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D'], [5, '白E']),
    });
    const r = M.analyzeMeeting(input);
    assert.ok(r.rejectedEvidence.length >= 6, `应拒绝 ≥6 条场外输入，实际 ${r.rejectedEvidence.length}`);
    assert.ok(r.rejectedEvidence.every((x) => x.code && x.message));
    // 场外身份不能变成硬约束
    assert.equal(r.roles.known[2], undefined);
    assert.equal(r.roles.known[4], undefined);
    const s2 = r.suspects.find((s) => s.playerId === 2);
    assert.ok(s2.killer.score < 0.5, `场外身份/线索不应抬高分数，实际 ${s2.killer.score}`);
    assert.equal(s2.killer.evidenceFor.some((e) => e.kind === 'known-role'), false);
    // 场外文本不应出现在任何提示/报告字段里
    const serialized = JSON.stringify({ suspects: r.suspects, questions: r.questions, summary: r.summary, vote: r.vote });
    assert.equal(serialized.includes('server-truth'), false);
  });

  test('格式非法的场外证据：meta 来源的 knownRoles 被拒绝并给出原因', () => {
    const r = M.analyzeMeeting(baseMeeting({ knownRoles: { 2: 'black', 4: { role: 'mastermind', source: 'god' } } }));
    assert.ok(r.rejectedEvidence.some((x) => x.where === 'knownRoles' && x.code === 'META_ROLE_SOURCE'));
    assert.equal(r.roles.known[2]?.role, 'black');
    assert.equal(r.roles.known[4], undefined);
  });
});

describe('meeting.js：规则归一与行动建议', () => {
  test('normalizeRules：别名、非法值回退并给出 warnings', () => {
    const { rules, warnings } = M.normalizeRules({ mastermindVoteNoLoss: true, secondVoteEnabled: true, whiteVoteOrder: 'weird', blackTeamVoteOrder: 'black-first', alibiWindow: -1, weights: { scene: 0.5, bogus: 1 } });
    assert.equal(rules.mastermindVoteLoss, false);
    assert.equal(rules.secondVote, true);
    assert.equal(rules.whiteVoteOrder, 'black-first');
    assert.equal(rules.blackTeamVoteOrder, 'black-first');
    assert.equal(rules.alibiWindow, M.DEFAULT_RULES.alibiWindow);
    assert.equal(rules.weights.scene, 0.5);
    assert.ok(warnings.length >= 3);
    // 非法布尔值不覆盖别名/默认值，并给出警告
    const bad = M.normalizeRules({ secondVote: 'yes' });
    assert.equal(bad.rules.secondVote, false);
    assert.ok(bad.warnings.some((w) => w.includes('secondVote')));
    const d = M.normalizeRules();
    assert.equal(d.warnings.length, 0);
    assert.equal(d.rules.secondVote, false);
    assert.equal(d.rules.mastermindVoteLoss, true);
  });

  test('白方行动建议：有线索时可提交自己的命题；无依据时沉默；伪造照片不可选', () => {
    const r = M.analyzeMeeting(baseMeeting({
      clues: [{ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }],
    }));
    const prop = r.actionSuggestions.proposition;
    assert.equal(prop.skip, false);
    assert.equal(prop.forged, false);
    assert.equal(prop.canForge, false);
    assert.deepEqual(prop.info, { playerId: 2, time: 600, roomId: 3 });
    assert.ok(prop.text.includes('10:00'));
    const noClue = M.analyzeMeeting(baseMeeting());
    assert.equal(noClue.actionSuggestions.proposition.skip, true);
    assert.equal(noClue.actionSuggestions.proposition.canForge, false);
    assert.equal(noClue.actionSuggestions.photo.canForge, false);
    assert.equal(noClue.actionSuggestions.statement.text.length > 0, true);
    // 有照片素材时可提交
    const withPhoto = M.analyzeMeeting(baseMeeting({ ownPhotos: [{ photoId: 3, recordTime: 610, roomId: 2 }] }));
    assert.equal(withPhoto.actionSuggestions.photo.skip, false);
    assert.equal(withPhoto.actionSuggestions.photo.canForge, false);
    assert.equal(withPhoto.actionSuggestions.photo.photo.recordTime, 610);
  });

  test('黑方伪造命题模板不与已有公开三元组重复；黑方伪造照片可选 forged', () => {
    const r = M.analyzeMeeting(baseMeeting({
      self: { playerId: 2, name: '黑B', role: 'black' },
      knownRoles: { 4: 'mastermind' },
      observations: [{ type: 'observation', playerId: 3, time: 600, roomId: 3 }],
      ownPhotos: [{ photoId: 9, recordTime: 590, roomId: 3, forged: true }],
      propositions: [{ type: 'proposition', submittedBy: 3, info: { playerId: 3, time: 600, roomId: 3 } }],
    }));
    const prop = r.actionSuggestions.proposition;
    assert.equal(prop.canForge, true);
    assert.equal(prop.forged, true);
    assert.ok(prop.info.playerId !== 2 && prop.info.playerId !== 4);
    assert.notEqual(E.clueKey(prop.info), E.clueKey({ playerId: 3, time: 600, roomId: 3 }));
    assert.equal(r.actionSuggestions.photo.skip, false);
    assert.equal(r.actionSuggestions.photo.forged, true);
    const st = r.actionSuggestions.statement;
    assert.equal(st.kind, 'deflect');
    assert.ok(st.teammateNote && st.teammateNote.includes('4'));
  });

  test('formatMeetingReport 输出关键信息（中文可读）', () => {
    const r = M.analyzeMeeting(baseMeeting({
      clues: [{ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }],
      statements: [{ type: 'statement', speakerId: 2, text: '我在房间1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    }));
    const text = M.formatMeetingReport(r);
    assert.match(text, /会议推理报告/);
    assert.match(text, /嫌疑人评分/);
    assert.match(text, /投票建议/);
    assert.match(text, /不确定性声明/);
    assert.match(text, /不使用场外信息/);
    assert.match(text, /矛盾点/);
  });
});

// ===========================================================================
// 3. prompts.js
// ===========================================================================

function bigState() {
  return {
    aiId: 'ai-1', name: '小A', phase: 'trial', phaseTime: 35, roundId: 2,
    self: { playerId: 1, name: '小A', role: 'white', color: 'white', alive: true, characterId: 3, pos: { x: 12, y: 34 }, handItemId: null, canAttack: false, canUseSkill: true, state: 'Idle' },
    players: [
      { playerId: 1, name: '小A', alive: true, color: 'white', role: 'white' },
      { playerId: 2, name: '小B', alive: true, color: 'HIDDEN_COLOR_TOKEN_BLACK', role: 'HIDDEN_ROLE_TOKEN_BLACK' },
      { playerId: 3, name: '小C', alive: false, color: 'dark', role: 'HIDDEN_ROLE_TOKEN_MM' },
    ],
    clues: Array.from({ length: 80 }, (_, i) => ({ info: { playerId: (i % 5) + 2, time: 420 + i, roomId: (i % 9) + 1 }, what: `device-${i}` })),
    events: [
      { t: 500, type: 'chat', text: 'SECRET_EVENT_TEXT 小B是黑方', meta: true },
      { t: 501, type: 'chat', text: 'HIDDEN_EVENT_TEXT 真值', source: 'god' },
      ...Array.from({ length: 40 }, (_, i) => ({ t: 510 + i, type: 'chat', text: `公开事件重复 第${i % 6}条`, actorId: 2 })),
    ],
    propositions: Array.from({ length: 12 }, (_, i) => ({ submittedBy: 2, info: { playerId: 2 + (i % 3), time: 500 + i * 10, roomId: 3 } })),
    photos: [{ ownerId: 2, photoId: 5, recordTime: 0, roomId: 3 }, { ownerId: 3, photoId: 6, recordTime: 520, roomId: 4 }],
    votes: [{ round: 1, voterId: 2, targetId: 3 }],
    trial: { state: 'discuss' },
    team: null,
    // 这些是绝不能被写进提示的服务端真值
    serverTruth: { blackId: 2, mastermindId: 4, SECRET: 'SERVER_TRUTH_TOKEN' },
    mastermindId: 4,
    blackId: 2,
    knownRoles: { 2: 'black' },
    pendingSecrets: ['SECRET_EVENT_TEXT', 'HIDDEN_EVENT_TEXT', 'HIDDEN_ROLE_TOKEN_BLACK', 'HIDDEN_ROLE_TOKEN_MM', 'SERVER_TRUTH_TOKEN'],
  };
}

describe('prompts.js：分层上下文、预算、去重、来源与不确定性', () => {
  test('分层输出 self/team/public/recent/pending；行带 source 与 certainty', () => {
    const state = bigState();
    const c = P.buildPromptContext(state, { tokenBudget: 600 });
    const keys = c.sections.map((s) => s.key);
    assert.ok(keys.includes('self') && keys.includes('public') && keys.includes('pending'));
    const allLines = c.sections.flatMap((s) => s.lines);
    assert.ok(allLines.length > 0);
    for (const l of allLines) {
      assert.equal(typeof l.source, 'string');
      assert.ok(['observed', 'public', 'inferred', 'unknown'].includes(l.certainty));
      assert.match(l.text, /（来源:/);
    }
    assert.ok(c.sections.find((s) => s.key === 'pending').lines.some((l) => l.certainty === 'inferred'));
    assert.ok(c.tokens <= 600, `tokens=${c.tokens} 应 <= 600`);
    assert.ok(c.estimate <= 600, `estimate=${c.estimate} 应 <= 600`);
  });

  test('token 预算：状态很大时严格截断、省略并报告 truncated/omitted；预算越小输出越短', () => {
    const state = bigState();
    const big = P.buildPromptContext(state, { tokenBudget: 5000 });
    const small = P.buildPromptContext(state, { tokenBudget: 260 });
    const tiny = P.buildPromptContext(state, { tokenBudget: 90 });
    assert.ok(small.tokens <= 260 && small.estimate <= 260, `small tokens=${small.tokens} est=${small.estimate}`);
    assert.ok(tiny.tokens <= 90 && tiny.estimate <= 90, `tiny tokens=${tiny.tokens} est=${tiny.estimate}`);
    assert.ok(small.tokens < big.tokens);
    assert.equal(small.truncated, true);
    assert.ok(small.omitted > 0);
    assert.ok(P.estimateTokens(small.text) <= 260);
    // 最低预算也不抛错
    assert.doesNotThrow(() => P.buildPromptContext(state, { tokenBudget: 1 }));
  });

  test('去重：重复事件只保留一条；超长文本被截断而不是整段丢弃', () => {
    const state = bigState();
    const c = P.buildPromptContext(state, { tokenBudget: 900, includeSources: false });
    const recent = c.sections.find((s) => s.key === 'recent');
    assert.ok(recent);
    const texts = recent.lines.map((l) => l.rawText);
    assert.equal(new Set(texts).size, texts.length, '近期事件不应有重复行');
    // 长文本截断：构造一个超长事件，预算紧时行仍在但文本被截短
    const long = { ...state, events: [{ t: 400, type: 'chat', text: '很长的公开事件'.repeat(120) }] };
    const c2 = P.buildPromptContext(long, { tokenBudget: 200 });
    const longLine = c2.sections.flatMap((s) => s.lines).find((l) => l.rawText.startsWith('很长的公开事件'));
    if (longLine) assert.ok(longLine.rawText.length < '很长的公开事件'.repeat(120).length * 2);
    assert.ok(c2.tokens <= 200);
  });

  test('不泄密：其他玩家的颜色/身份、serverTruth、meta/god 事件、knownRoles 都不进提示', () => {
    const state = bigState();
    const c = P.buildPromptContext(state, { tokenBudget: 3000 });
    const text = c.text;
    for (const secret of state.pendingSecrets) {
      assert.equal(text.includes(secret), false, `提示中泄漏了 ${secret}`);
    }
    assert.equal(text.includes('SECRET_EVENT'), false);
    assert.equal(text.includes('serverTruth'), false);
    // 公开字段仍在（功能没被砍掉）
    assert.ok(text.includes('小B'));
    assert.ok(text.includes('小A'));
    assert.match(text, /自己的线索/);
    assert.match(text, /当前阶段：会议/);
  });

  test('team 段只在显式提供合法私有信息时出现；白方/无 team 时不出现', () => {
    const noTeam = P.buildPromptContext(bigState(), { tokenBudget: 1500 });
    assert.equal(noTeam.sections.some((s) => s.key === 'team'), false);
    assert.equal(noTeam.text.includes('己方私有信息'), false);
    const withTeam = P.buildPromptContext({ ...bigState(), self: { ...bigState().self, role: 'black' }, team: { role: 'black', partnerId: 9, partnerName: '黑幕Q', note: 'S_NOTIFY_BLACK' } }, { tokenBudget: 1500 });
    const team = withTeam.sections.find((s) => s.key === 'team');
    assert.ok(team, '有合法 team 信息时应输出 team 段');
    assert.match(withTeam.text, /己方私有信息/);
    assert.match(withTeam.text, /黑幕Q/);
    assert.match(withTeam.text, /id 9/);
  });
});

describe('prompts.js：系统提示、角色目标与工具说明', () => {
  test('三种角色的系统提示目标不同，并包含对应规则提醒', () => {
    const white = P.buildSystemPrompt({ role: 'white', phase: 'trial', phaseTime: 30, round: 1 });
    const black = P.buildSystemPrompt({ role: 'black', phase: 'trial' });
    const mm = P.buildSystemPrompt({ role: 'mastermind', phase: 'trial' });
    assert.match(white, /白方/);
    assert.match(white, /投出黑方/);
    assert.match(black, /伪造命题/);
    assert.match(black, /顺投/);
    assert.match(mm, /不能伪造命题/);
    assert.match(mm, /不能伪造照片/);
    assert.match(white, /当前阶段】会议/);
    assert.match(white, /阶段计时 30/);
    for (const s of [white, black, mm]) {
      assert.match(s, /不要请求、推断或使用场外信息/);
      assert.match(s, /不确定的事要说不确定/);
      assert.match(s, /未公开的死亡时间/);
    }
    assert.notEqual(white, black);
    assert.notEqual(black, mm);
  });

  test('buildToolInstructions 与 buildPromptBundle：包含工具、上下文、token 估算且无隐藏真值', () => {
    const state = bigState();
    const bundle = P.buildPromptBundle(state, { role: 'white', phase: 'trial', tokenBudget: 400, tools: C.TOOLS });
    assert.equal(bundle.role, 'white');
    assert.equal(bundle.messages.length, 2);
    assert.equal(bundle.messages[0].role, 'system');
    assert.equal(bundle.messages[1].role, 'user');
    assert.match(bundle.system, /可用工具/);
    assert.match(bundle.toolsText, /dttool_observe/);
    assert.match(bundle.toolsText, /dttool_meeting/);
    assert.ok(bundle.tokens.context <= 400);
    assert.equal(bundle.tokens.total, bundle.tokens.system + bundle.tokens.context + bundle.tokens.tools);
    for (const secret of state.pendingSecrets) assert.equal(bundle.messages[1].content.includes(secret), false);
    const instr = P.buildToolInstructions([{ name: 'x_tool', description: '演示', inputSchema: { properties: { a: {}, b: {} }, required: ['a'] } }]);
    assert.match(instr, /x_tool：演示/);
    assert.match(instr, /a（必填）/);
  });

  test('clipForChat 截断并合并空白；estimateTokens 对中文更贵', () => {
    assert.equal(P.clipForChat('  你好   世界  '), '你好 世界');
    const long = '字'.repeat(50);
    assert.equal([...P.clipForChat(long, 10)].length, 10);
    assert.ok(P.estimateTokens('中文中文中文') > P.estimateTokens('abcdef'));
  });
});

// ===========================================================================
// 4. brain.js
// ===========================================================================

describe('brain.js：分阶段优先级、计划 DSL 与策略', () => {
  test('PHASE_PRIORITIES：三阶段三角色都有条目且按优先级降序；白方生存最高是报告尸体，调查最高是搜证', () => {
    for (const phase of ['lobby', 'survive', 'detective', 'trial']) {
      for (const role of ['white', 'black', 'mastermind']) {
        const list = B.getPhasePriorities(role, phase);
        assert.ok(list.length > 0, `${phase}/${role} 应有预设`);
        for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].priority >= list[i].priority);
        assert.equal(typeof B.describePhasePriorities(role, phase), 'string');
      }
    }
    assert.equal(B.getPhasePriorities('white', 'survive')[0].key, 'report_corpse');
    assert.equal(B.getPhasePriorities('white', 'detective')[0].key, 'search_clue');
    assert.ok(B.getPhasePriorities('white', 'survive').some((x) => x.key === 'help'));
    assert.equal(B.getPhasePriorities('mastermind', 'ended').length, 0);
  });

  test('planHelp：help 表情 + 喊话；会议阶段只喊话；黑方不求助；无信号不触发', () => {
    const h = B.planHelp({ phase: 'survive', help: { needed: true } }, {});
    assert.equal(h.ok, true);
    assert.deepEqual(h.steps[0], { t: 'emote', data: { id: 'help' } });
    assert.equal(h.steps[1].t, 'say');
    assert.equal(h.steps[1].channel, 'public');
    const compiled = PROTO.compilePlan({ id: 'help-plan', priority: 500, phase: 'survive', steps: h.steps });
    assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
    assert.equal(compiled.steps[0].t, 'emote');
    assert.equal(compiled.steps[0].data.id, 'help');
    const trial = B.planHelp({ phase: 'trial', help: { needed: true } }, {});
    assert.equal(trial.steps.length, 1);
    assert.equal(trial.steps[0].t, 'say');
    assert.ok(trial.notes.some((n) => n.includes('不允许 emote')));
    assert.equal(B.planHelp({ phase: 'survive' }, {}).ok, false);
    assert.equal(B.planHelp({ phase: 'survive', help: { needed: true } }, { role: 'black' }).ok, false);
    const forced = B.planHelp({ phase: 'detective' }, { force: true, text: '有人看到线索吗', helpEmoteId: 'help' });
    assert.equal(forced.ok, true);
    assert.match(forced.talk, /有人看到线索吗/);
  });

  test('planWhiteField：搜证/任务/报告尸体/无目标求助；编译通过', () => {
    // 调查：下一台设备
    const search = B.planWhiteField({ phase: 'detective', self: { pos: { x: 0, y: 0 } }, search: { nextDevice: { id: 7, x: 10, y: 5 } } }, { role: 'white', phase: 'detective' });
    assert.equal(search.ok, true);
    assert.equal(search.steps[0].t, 'goto');
    assert.equal(search.steps[1].t, 'interact');
    assert.equal(search.steps[1].targetId, '7');
    assert.equal(PROTO.compilePlan({ id: 't.search', priority: 900, phase: 'detective', steps: search.steps }).ok, true);
    // 已在目标附近：不重复移动
    const atTarget = B.planWhiteField({ phase: 'detective', self: { pos: { x: 10, y: 5 } }, search: { nextDevice: { id: 7, x: 10, y: 5 } } }, { role: 'white' });
    assert.equal(atTarget.steps.some((s) => s.t === 'goto'), false);
    assert.equal(atTarget.steps[0].t, 'interact');
    // 任务目标
    const quest = B.planWhiteField({ phase: 'survive', self: { pos: { x: 0, y: 0 } }, objectives: [{ id: 5, x: 3, y: 4 }] }, { role: 'white', phase: 'survive' });
    assert.deepEqual(quest.steps.map((s) => s.t), ['goto', 'interact']);
    // 可报告尸体优先
    const report = B.planWhiteField({ phase: 'survive', self: { pos: { x: 0, y: 0 } }, corpses: [{ victimId: 3, x: 2, y: 2, reported: false }], objectives: [{ id: 5, x: 3, y: 4 }] }, { role: 'white' });
    assert.deepEqual(report.steps.map((s) => s.t), ['goto', 'report']);
    assert.equal(report.steps[1].victimId, '3');
    assert.equal(PROTO.compilePlan({ id: 't.report', priority: 950, phase: 'survive', steps: report.steps }).ok, true);
    // 无目标 → 求助
    const none = B.planWhiteField({ phase: 'survive', self: { pos: { x: 0, y: 0 } } }, { role: 'white' });
    assert.equal(none.ok, true);
    assert.ok(none.steps.some((s) => s.t === 'emote'));
    // 非白方不走此计划
    assert.equal(B.planWhiteField({ phase: 'detective', search: { nextDevice: { id: 1, x: 1, y: 1 } } }, { role: 'black' }).ok, false);
  });

  test('decisionsToPlan：命题只做结构校验（非黑不硬拒绝，仅 warning）；黑方任意命题可；伪造照片只有黑方可以；compiled 通过', () => {
    const info = { playerId: 3, time: 600, roomId: 3 };
    // 白方：不在自己线索列表的命题不再硬拒绝 → 通过并给出可选 warning（合法性交给服务端 ClueExists 判定）
    const w = B.decisionsToPlan({ say: '我投 3', proposition: { info }, vote: { targetId: 3 } }, { phase: 'trial', role: 'white', selfId: 1, id: 'w1' });
    assert.equal(w.ok, true, JSON.stringify(w.errors));
    assert.equal(w.errors.length, 0);
    assert.ok(w.warnings.some((x) => x.includes('命题') && /服务端|ClueExists|未确认/.test(x)), '应给出非黑命题的提示性 warning');
    assert.deepEqual(w.plan.steps.map((s) => s.t), ['say', 'proposition', 'vote']);
    assert.equal(PROTO.compilePlan({ ...w.plan, phase: 'trial' }).ok, true);
    // 白方持有该线索 → 通过且没有命题合法性 warning（命题 + 发言 + 投票）
    const wOk = B.decisionsToPlan({ say: '我投 3', proposition: { info }, vote: { targetId: 3 } }, { phase: 'trial', role: 'white', selfId: 1, clueKeys: [E.clueKey(info)], id: 'w2' });
    assert.equal(wOk.ok, true, JSON.stringify(wOk.errors));
    assert.equal(wOk.warnings.some((x) => x.includes('命题')), false);
    const compiled = PROTO.compilePlan({ ...wOk.plan, phase: 'trial' });
    assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
    assert.deepEqual(compiled.steps.map((s) => s.t), ['say', 'proposition', 'vote']);
    assert.equal(compiled.steps[2].data.targetId, '3');
    assert.deepEqual(compiled.steps[1].data.info, info);
    // 黑幕：不在自己线索列表的命题同样不硬拒绝（仅 warning），由服务端判定；有线索时无 warning
    const mmBad = B.decisionsToPlan([{ t: 'proposition', info }], { phase: 'trial', role: 'mastermind', selfId: 4, id: 'm1' });
    assert.equal(mmBad.ok, true, JSON.stringify(mmBad.errors));
    assert.ok(mmBad.warnings.some((x) => x.includes('命题')));
    assert.equal(PROTO.compilePlan({ ...mmBad.plan, phase: 'trial' }).ok, true);
    const mmOk = B.decisionsToPlan([{ t: 'proposition', info }], { phase: 'trial', role: 'mastermind', selfId: 4, clueKeys: [info], id: 'm2' });
    assert.equal(mmOk.ok, true, JSON.stringify(mmOk.errors));
    assert.equal(mmOk.warnings.some((x) => x.includes('命题')), false);
    // 只有结构校验失败才是硬错误（缺字段/非数字）
    const bad = B.decisionsToPlan([{ t: 'proposition', info: { playerId: 3, time: 'x', roomId: 3 } }], { phase: 'trial', role: 'white', selfId: 1, id: 'm0' });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.code === 'invalid_proposition'));
    assert.equal(bad.errors.some((e) => e.code === 'proposition_forbidden'), false);
    // 黑方：任意命题都可；伪造照片需要独立流程，当前 photo.forged 一律拒绝
    const b = B.decisionsToPlan([{ t: 'proposition', info }], { phase: 'trial', role: 'black', selfId: 2, id: 'b1' });
    assert.equal(b.ok, true, JSON.stringify(b.errors));
    assert.equal(PROTO.compilePlan({ ...b.plan, phase: 'trial' }).ok, true);
    // 伪造照片当前未实现，任何角色都不应通过旧 photo.forged 路径
    const wPhoto = B.decisionsToPlan([{ t: 'photo', forged: true }], { phase: 'trial', role: 'white', selfId: 1, id: 'w3' });
    assert.equal(wPhoto.ok, false);
    assert.ok(wPhoto.errors.some((e) => e.code === 'photo_forge_unimplemented'));
    const bPhoto = B.decisionsToPlan([{ t: 'photo', forged: true }], { phase: 'trial', role: 'black', selfId: 2, id: 'b3' });
    assert.equal(bPhoto.ok, false);
    assert.ok(bPhoto.errors.some((e) => e.code === 'photo_forge_unimplemented'));
  });

  test('decisionsToPlan：阶段门禁、第二轮黑幕不可投、自投、未知动作、参数校验', () => {
    const emoteTrial = B.decisionsToPlan([{ t: 'emote', id: 'help' }], { phase: 'trial', role: 'white', selfId: 1, id: 'x1' });
    assert.equal(emoteTrial.ok, false);
    assert.ok(emoteTrial.errors.some((e) => e.code === 'phase_forbidden'));
    const attackWhite = B.decisionsToPlan([{ t: 'attack', targetId: '3' }], { phase: 'survive', role: 'white', selfId: 1, id: 'x2' });
    assert.ok(attackWhite.errors.some((e) => e.code === 'role_forbidden'));
    const r2 = B.decisionsToPlan([{ t: 'vote', targetId: '4' }], { phase: 'trial', role: 'white', selfId: 1, round: 2, mastermindId: 4, id: 'x3' });
    assert.equal(r2.ok, false);
    assert.ok(r2.errors.some((e) => e.code === 'mastermind_not_votable_round2'));
    const selfVote = B.decisionsToPlan([{ t: 'vote', targetId: '1' }], { phase: 'trial', role: 'white', selfId: 1, id: 'x4' });
    assert.equal(selfVote.ok, false);
    assert.ok(selfVote.errors.some((e) => e.code === 'self_vote'));
    const unknown = B.decisionsToPlan([{ t: 'dance' }], { phase: 'survive', role: 'white', selfId: 1, id: 'x5' });
    assert.ok(unknown.errors.some((e) => e.code === 'unknown_action'));
    const badVote = B.decisionsToPlan({ vote: { skip: true, targetId: '3' } }, { phase: 'trial', role: 'white', selfId: 1, id: 'x6' });
    // skip+targetId 同时给：按 skip 处理（运行时也会拒），不崩溃
    assert.ok(badVote.plan.steps.length === 0 || badVote.plan.steps[0].t === 'vote');
    const okSkip = B.decisionsToPlan({ vote: { skip: true } }, { phase: 'trial', role: 'white', selfId: 1, id: 'x7' });
    assert.equal(okSkip.ok, true);
    assert.equal(PROTO.compilePlan({ ...okSkip.plan, phase: 'trial' }).ok, true);
    // lobby：pick/ready/emote 合法；trial 动作非法
    const lobby = B.decisionsToPlan({ pick: { characterId: 12 }, ready: true, emote: 'help', say: '大家好' }, { phase: 'lobby', role: 'white', selfId: 1, id: 'x8' });
    assert.equal(lobby.ok, true, JSON.stringify(lobby.errors));
    assert.equal(PROTO.compilePlan({ ...lobby.plan, phase: 'lobby' }).ok, true);
    assert.ok(lobby.plan.steps.some((s) => s.t === 'emote' && s.data.id === 'help'));
  });

  test('blackTeamTalkPlan：黑方/黑幕话术模板、替队友辩护、不指向队友、带投票步骤可编译', () => {
    const frame = B.blackTeamTalkPlan({ role: 'black', targetId: 3, targetName: '白C', partnerId: 4, partnerName: '黑幕D', reason: '线索显示他出现在现场', withVote: true });
    assert.equal(frame.ok, true);
    assert.match(frame.talk, /白C 的嫌疑最大/);
    assert.deepEqual(frame.steps.map((s) => s.t), ['say', 'vote']);
    assert.equal(frame.steps[1].targetId, '3');
    const p = B.decisionsToPlan(frame.steps, { phase: 'trial', role: 'black', selfId: 2, id: 'b.talk' });
    assert.equal(p.ok, true, JSON.stringify(p.errors));
    const defend = B.blackTeamTalkPlan({ role: 'mastermind', mode: 'defend', partnerId: 3, partnerName: '黑B', targetId: 3, targetName: '黑B' });
    assert.equal(defend.ok, true);
    assert.match(defend.talk, /我不觉得 黑B 有问题/);
    const bad = B.blackTeamTalkPlan({ role: 'black', targetId: 4, targetName: '黑幕D', partnerId: 4 });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'target_is_partner');
    assert.equal(B.blackTeamTalkPlan({ role: 'white', targetId: 3 }).ok, false);
    const mm = B.blackTeamTalkPlan({ role: 'mastermind', targetId: 5, targetName: '白E', reason: '时间线' });
    assert.match(mm.talk, /白E 最可疑/);
  });

  test('meetingReportToPlan：报告→计划；白方不产生伪造命题；黑方可以带伪造命题；编译通过', () => {
    const whiteReport = M.analyzeMeeting(baseMeeting({
      clues: [{ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }],
      statements: [{ type: 'statement', speakerId: 2, text: '我在房间 1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    }));
    const wp = B.meetingReportToPlan(whiteReport, { id: 'meet.white' });
    assert.equal(wp.ok, true, JSON.stringify(wp.errors));
    assert.equal(PROTO.compilePlan({ ...wp.plan, phase: 'trial' }).ok, true);
    assert.deepEqual(wp.plan.steps.map((s) => s.t), ['say', 'proposition', 'vote']);
    assert.equal(wp.plan.steps[2].targetId, '2');
    // 白方无自己线索时没有命题步骤
    const whiteReport2 = M.analyzeMeeting(baseMeeting());
    const wp2 = B.meetingReportToPlan(whiteReport2, { id: 'meet.white2' });
    assert.equal(wp2.plan.steps.some((s) => s.t === 'proposition'), false);
    // 黑方（有替罪羊、可伪造命题）→ 计划中可含 proposition
    const blackReport = M.analyzeMeeting(baseMeeting({
      self: { playerId: 2, name: '黑B', role: 'black' },
      knownRoles: { 4: 'mastermind' },
      observations: [{ type: 'observation', playerId: 3, time: 600, roomId: 3 }],
      statements: [{ type: 'statement', speakerId: 3, text: '我在房间 1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    }));
    const bp = B.meetingReportToPlan(blackReport, { id: 'meet.black' });
    assert.equal(bp.ok, true, JSON.stringify(bp.errors));
    assert.ok(bp.plan.steps.some((s) => s.t === 'proposition'));
    assert.ok(bp.plan.steps.some((s) => s.t === 'vote'));
    assert.equal(PROTO.compilePlan({ ...bp.plan, phase: 'trial' }).ok, true);
    // 黑幕：无合法命题 → 计划里没有 proposition
    const mmReport = M.analyzeMeeting(baseMeeting({
      self: { playerId: 4, name: '黑幕D', role: 'mastermind' },
      knownRoles: { 2: 'black' },
      observations: [{ type: 'observation', playerId: 3, time: 600, roomId: 3 }],
    }));
    const mp = B.meetingReportToPlan(mmReport, { id: 'meet.mm' });
    assert.equal(mp.ok, true, JSON.stringify(mp.errors));
    assert.equal(mp.plan.steps.some((s) => s.t === 'proposition'), false);
  });

  test('buildAutoPlan：大厅 pick/ready；会议用报告；生存白方无目标求助；黑方不越俎代庖', () => {
    const lobby = B.buildAutoPlan({ phase: 'lobby', lobby: { characterId: 5, picked: false, ready: false } }, { role: 'white' });
    assert.equal(lobby.ok, true, JSON.stringify(lobby.errors));
    assert.deepEqual(lobby.plan.steps.map((s) => s.t), ['pick', 'ready']);
    assert.equal(PROTO.compilePlan({ ...lobby.plan, phase: 'lobby' }).ok, true);

    const report = M.analyzeMeeting(baseMeeting({
      clues: [{ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }],
      statements: [{ type: 'statement', speakerId: 2, text: '我在房间 1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    }));
    const trial = B.buildAutoPlan({ phase: 'trial', self: { playerId: 1, role: 'white' }, trial: { report } }, { role: 'white' });
    assert.equal(trial.ok, true, JSON.stringify(trial.errors));
    assert.ok(trial.plan.steps.some((s) => s.t === 'vote'));
    assert.equal(PROTO.compilePlan({ ...trial.plan, phase: 'trial' }).ok, true);

    const survive = B.buildAutoPlan({ phase: 'survive', self: { playerId: 1, role: 'white', pos: { x: 0, y: 0 } } }, { role: 'white' });
    assert.equal(survive.ok, true);
    assert.ok(survive.plan.steps.some((s) => s.t === 'emote'));

    const blackIdle = B.buildAutoPlan({ phase: 'survive', self: { playerId: 2, role: 'black' } }, { role: 'black' });
    assert.equal(blackIdle.ok, false);
    assert.ok(blackIdle.notes.some((n) => n.includes('policies.js')));
    const blackSay = B.buildAutoPlan({ phase: 'survive', self: { playerId: 2, role: 'black' }, black: { sayText: '别去仓库', targetId: 1 } }, { role: 'black', id: 'b.auto' });
    assert.equal(blackSay.ok, true, JSON.stringify(blackSay.errors));
    assert.ok(blackSay.plan.steps.some((s) => s.t === 'attack' && s.targetId === '1'));
  });
});

// ===========================================================================
// 5. mcp.js
// ===========================================================================

function makeFakeApi(overrides = {}) {
  const calls = [];
  const defaults = {
    status: (aiId) => ({ ok: true, running: true, phase: 'trial', ais: [{ aiId: 'a1', name: 'A', role: 'white' }], ...(aiId ? { ai: { aiId, view: { self: { playerId: 1 } } } } : {}) }),
    list: () => ({ ok: true, ais: [{ aiId: 'a1', name: 'A', role: 'white', phase: 'trial' }] }),
    register: (def) => ({ ok: true, aiId: def.aiId, name: def.name || def.aiId, role: def.role || 'white', duplicate: false }),
    remove: (aiId) => ({ ok: true, aiId, removed: true }),
    observe: (aiId, query) => ({ ok: true, aiId, query, ai: { aiId, name: 'A', role: 'white' }, view: { self: { playerId: 1 }, players: [], clues: [], events: [] }, phase: 'trial', scheduler: {}, ledger: {} }),
    plan: (aiId, plan) => ({ ok: true, aiId, id: plan.id || 'p1' }),
    cancelPlan: (aiId, planId) => ({ ok: true, aiId, id: planId, status: 'cancelled' }),
    act: (aiId, payload) => ({ ok: true, aiId, payload }),
    intent: (aiId, intent) => ({ ok: true, id: 'manual-1', status: 'accepted', accepted: ['manual-1'], rejected: [], intent }),
    intents: (aiId, intents) => ({ ok: true, accepted: intents.map((_, i) => `i${i}`), rejected: [] }),
    meeting: (aiId, payload) => {
      const report = M.analyzeMeeting({ ...baseMeeting(), ...(payload.meeting || {}) });
      return { ok: true, aiId, question: payload.question || 'all', report, reports: report };
    },
    control: (action, payload) => ({ ok: true, action, aiId: payload.aiId ?? null }),
  };
  const api = { calls };
  for (const name of Object.keys(defaults)) {
    api[name] = async (...args) => {
      calls.push({ name, args });
      if (typeof overrides[name] === 'function') return overrides[name](...args);
      return defaults[name](...args);
    };
  }
  return api;
}

function rpc(method, params, id = 1) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
}

describe('mcp.js：JSON-RPC 2.0 握手与 tools 列表', () => {
  test('initialize：协议版本协商、能力与服务器信息；通知不回包', async () => {
    const api = makeFakeApi();
    const srv = C.createMcpServer({ api });
    const init = await srv.handleMessage(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }, 1));
    assert.equal(init.jsonrpc, '2.0');
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.deepEqual(init.result.capabilities.tools, { listChanged: false });
    assert.equal(init.result.serverInfo.name, 'dttool');
    assert.match(init.result.instructions, /dttool_observe/);
    // 不支持的版本 → 回退到服务器支持的基础版本
    const init2 = await srv.handleMessage(rpc('initialize', { protocolVersion: '1999-01-01' }, 2));
    assert.equal(init2.result.protocolVersion, C.MCP_PROTOCOL_VERSION);
    // 通知（无 id）→ 永不回包
    assert.equal(await srv.handleMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), null);
    assert.equal(await srv.handleMessage(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })), null);
    // ping
    const ping = await srv.handleMessage(rpc('ping', undefined, 3));
    assert.deepEqual(ping.result, {});
    assert.equal(ping.id, 3);
  });

  test('tools/list：包含约定的全部工具，每个都有中文说明与 inputSchema', async () => {
    const srv = C.createMcpServer({ api: makeFakeApi() });
    const res = await srv.handleMessage(rpc('tools/list', undefined, 1));
    const names = res.result.tools.map((t) => t.name);
    for (const expected of [
      'dttool_register_ai', 'dttool_remove_ai', 'dttool_observe', 'dttool_plan', 'dttool_act', 'dttool_meeting',
      'dttool_say', 'dttool_photo', 'dttool_proposition', 'dttool_vote', 'dttool_status',
    ]) assert.ok(names.includes(expected), `工具表缺少 ${expected}`);
    for (const t of res.result.tools) {
      assert.equal(t.inputSchema.type, 'object');
      assert.ok(t.description.length > 8);
      assert.equal(typeof t.inputSchema.properties, 'object');
    }
    const planTool = res.result.tools.find((t) => t.name === 'dttool_plan');
    assert.deepEqual(planTool.inputSchema.required, ['aiId', 'plan']);
    const voteTool = res.result.tools.find((t) => t.name === 'dttool_vote');
    assert.equal(voteTool.inputSchema.properties.skip.type, 'boolean');
    // photo 公开字段只保留抓拍/本地/旧素材通道，不再公开合成照片或旧 forged 开关
    const photoTool = res.result.tools.find((t) => t.name === 'dttool_photo');
    assert.deepEqual(Object.keys(photoTool.inputSchema.properties).sort(), ['aiId', 'photoId', 'recordTime', 'roomId']);
    assert.equal(photoTool.inputSchema.additionalProperties, false);
    assert.equal(/jpegBase64|autoCard|clueId|证据卡|ASCII|合成/.test(JSON.stringify(photoTool)), false);
    assert.match(photoTool.description, /抓拍/);
    assert.match(photoTool.description, /伪造.*未实现/);
    // 命题描述不再声称"只能本人/持有线索才可提交"，改为由服务端规则判定
    const propTool = res.result.tools.find((t) => t.name === 'dttool_proposition');
    assert.match(propTool.description, /服务端/);
    assert.match(propTool.description, /黑方可以/);
    // register / remove 描述反映当前行为（默认通知模组创建游戏内玩家；注销会通知模组移除）
    const regTool = res.result.tools.find((t) => t.name === 'dttool_register_ai');
    assert.match(regTool.description, /remote:false/);
    const rmTool = res.result.tools.find((t) => t.name === 'dttool_remove_ai');
    assert.match(rmTool.description, /通知模组/);
  });

  test('tools/call 往返：每个工具都调到注入 api 的正确方法', async () => {
    const api = makeFakeApi();
    const srv = C.createMcpServer({ api });
    const call = async (name, args) => {
      const r = await srv.handleMessage(rpc('tools/call', { name, arguments: args }, 9));
      assert.equal(r.id, 9);
      assert.ok(!r.error, `不应返回 JSON-RPC 错误：${JSON.stringify(r.error)}`);
      assert.equal(r.result.content[0].type, 'text');
      assert.deepEqual(JSON.parse(r.result.content[0].text), r.result.structuredContent);
      return r.result;
    };
    const callApi = (name) => api.calls.filter((c) => c.name === name).map((c) => c.args);

    let r = await call('dttool_register_ai', { aiId: 'a1', name: '甲', role: 'black', team: 'black', characterId: 5 });
    assert.equal(r.isError, false);
    assert.deepEqual(callApi('register')[0], [{ aiId: 'a1', name: '甲', role: 'black', team: 'black', characterId: 5 }]);

    r = await call('dttool_remove_ai', { aiId: 'a1' });
    assert.equal(r.isError, false);
    assert.deepEqual(callApi('remove')[0], ['a1']);

    r = await call('dttool_observe', { aiId: 'a1', recentLimit: 3 });
    assert.equal(r.structuredContent.ok, true);
    assert.deepEqual(callApi('observe')[0], ['a1', { recentLimit: 3 }]);

    const plan = { id: 'p1', priority: 600, phase: 'trial', steps: [{ t: 'say', text: '我投 3' }, { t: 'vote', targetId: '3' }] };
    r = await call('dttool_plan', { aiId: 'a1', plan });
    assert.equal(r.isError, false);
    assert.deepEqual(callApi('plan')[0], ['a1', plan]);

    r = await call('dttool_act', { aiId: 'a1', intent: { type: 'say', text: 'hello' } });
    assert.deepEqual(callApi('act')[0], ['a1', { intent: { type: 'say', text: 'hello' } }]);

    r = await call('dttool_act', { aiId: 'a1', plan: { id: 'hot', steps: [{ t: 'stop' }] }, priority: 990 });
    assert.equal(callApi('act')[1][1].plan.priority, 990);
    assert.equal(callApi('act')[1][1].priority, 990);

    r = await call('dttool_act', { aiId: 'a1', cancelPlanId: 'p1' });
    assert.deepEqual(callApi('act')[2][1], { cancelPlanId: 'p1' });

    r = await call('dttool_meeting', { aiId: 'a1', meeting: { currentTime: 700 }, question: 'vote' });
    assert.equal(r.isError, false);
    assert.equal(callApi('meeting')[0][0], 'a1');
    assert.deepEqual(callApi('meeting')[0][1].meeting, { currentTime: 700 });
    assert.equal(callApi('meeting')[0][1].question, 'vote');
    assert.equal(r.structuredContent.report.ok, true);
    assert.equal(r.structuredContent.report.vote.targetId, 2);

    r = await call('dttool_say', { aiId: 'a1', text: '你好' });
    assert.deepEqual(callApi('intent')[0], ['a1', { t: 'say', text: '你好', channel: 'public' }]);
    await call('dttool_say', { aiId: 'a1', text: '队伍频道', channel: 'team' });
    assert.deepEqual(callApi('intent')[1], ['a1', { t: 'say', text: '队伍频道', channel: 'team' }]);

    r = await call('dttool_vote', { aiId: 'a1', targetId: 3 });
    assert.deepEqual(callApi('intent')[2], ['a1', { t: 'vote', targetId: '3' }]);
    await call('dttool_vote', { aiId: 'a1', skip: true });
    assert.deepEqual(callApi('intent')[3], ['a1', { t: 'vote', skip: true }]);

    r = await call('dttool_proposition', { aiId: 'a1', info: { playerId: 2, time: 600, roomId: 3 } });
    assert.deepEqual(callApi('intent')[4], ['a1', { t: 'proposition', info: { playerId: 2, time: 600, roomId: 3 } }]);

    r = await call('dttool_photo', { aiId: 'a1', photoId: -1, recordTime: 600, roomId: 3 });
    assert.deepEqual(callApi('intent')[5], ['a1', { t: 'photo', data: { photoId: -1, recordTime: 600, roomId: 3 } }]);

    r = await call('dttool_status', {});
    assert.equal(r.structuredContent.ok, true);
    assert.equal(callApi('status')[0][0], undefined);
    r = await call('dttool_status', { aiId: 'a1' });
    assert.deepEqual(callApi('status')[1], ['a1']);
  });
});

describe('mcp.js：JSON-RPC 错误、未知工具、参数校验与业务失败', () => {
  test('协议错误码：解析错误 -32700、非法请求 -32600、未知方法 -32601、参数错误 -32602', async () => {
    const srv = C.createMcpServer({ api: makeFakeApi() });
    let r = await srv.handleMessage('{not json');
    assert.equal(r.error.code, -32700);
    assert.equal(r.id, null);
    r = await srv.handleMessage('{"jsonrpc":"2.0","id":1}');
    assert.equal(r.error.code, -32600);
    r = await srv.handleMessage('{"id":1,"method":"ping"}');
    assert.equal(r.error.code, -32600);
    r = await srv.handleMessage(rpc('no/such/method', {}, 5));
    assert.equal(r.error.code, -32601);
    assert.equal(r.id, 5);
    // 批量请求
    r = await srv.handleMessage('[]');
    assert.equal(r.error.code, -32600);
    const batch = await srv.handleMessage(JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ]));
    assert.ok(Array.isArray(batch));
    assert.equal(batch.length, 2);
    assert.deepEqual(batch.map((x) => x.id), [1, 2]);
  });

  test('tools/call 参数校验：未知工具、缺必填、类型错误、多余字段、非对象参数都返回 -32602', async () => {
    const api = makeFakeApi();
    const srv = C.createMcpServer({ api });
    const call = (name, args, id = 1) => srv.handleMessage(rpc('tools/call', { name, arguments: args }, id));

    let r = await call('dttool_nope', {});
    assert.equal(r.error.code, -32602);
    assert.equal(r.error.data.code, 'unknown_tool');
    assert.equal(api.calls.length, 0, '未知工具不应调用 api');

    r = await call('dttool_observe', {});
    assert.equal(r.error.code, -32602);
    assert.ok(r.error.data.issues.some((i) => i.message.includes('aiId')));

    r = await call('dttool_say', { aiId: 'a1', text: 123 });
    assert.equal(r.error.code, -32602);
    assert.ok(r.error.data.issues.some((i) => i.path.includes('text')));

    r = await call('dttool_say', { aiId: 'a1', text: 'hi', channel: 'secret' });
    assert.equal(r.error.code, -32602, 'channel 只允许 public/team');

    r = await call('dttool_remove_ai', { aiId: 'a1', extra: 1 });
    assert.equal(r.error.code, -32602, 'additionalProperties=false 应拒绝多余字段');

    r = await call('dttool_plan', { aiId: 'a1', plan: 'not-an-object' });
    assert.equal(r.error.code, -32602);

    r = await call('dttool_observe', null);
    assert.equal(r.error.code, -32602);
    assert.equal(api.calls.length, 0);

    // 自定义语义校验：vote 既不给 targetId 也不给 skip
    r = await call('dttool_vote', { aiId: 'a1' });
    assert.equal(r.error.code, -32602);
    assert.match(r.error.message, /targetId|skip/);
    r = await call('dttool_vote', { aiId: 'a1', targetId: 3, skip: true });
    assert.equal(r.error.code, -32602);

    // 未知工具 / 缺参数都带上请求 id
    const r2 = await call('dttool_observe', {}, 77);
    assert.equal(r2.id, 77);
    // dttool_photo 已移除合成照片字段：autoCard/clueId/jpegBase64 一律按未知字段拒绝
    for (const extra of [{ autoCard: true }, { clueId: 3 }, { jpegBase64: 'AAAA' }]) {
      const rr = await call('dttool_photo', { aiId: 'a1', ...extra });
      assert.equal(rr.error.code, -32602, `dttool_photo 应拒绝已移除字段 ${Object.keys(extra)[0]}`);
      assert.ok(rr.error.data.issues.some((i) => i.message.includes('不允许多余字段')));
    }
  });

  test('业务失败走 result.isError=true（api 返回 ok:false 或抛 ApiError），不崩服务', async () => {
    const api = makeFakeApi({
      observe: () => ({ ok: false, error: 'unknown_ai', message: '未注册的 AI: ghost' }),
      plan: () => { throw new C.ApiError('无法连接中间层服务', { code: 'api_unreachable', status: 0 }); },
      status: () => { throw new Error('boom'); },
    });
    const srv = C.createMcpServer({ api });
    let r = await srv.handleMessage(rpc('tools/call', { name: 'dttool_observe', arguments: { aiId: 'ghost' } }, 1));
    assert.ok(!r.error, '业务失败不应是 JSON-RPC error');
    assert.equal(r.result.isError, true);
    assert.equal(r.result.structuredContent.ok, false);
    assert.equal(r.result.structuredContent.error, 'unknown_ai');
    assert.match(r.result.structuredContent.message, /未注册/);

    r = await srv.handleMessage(rpc('tools/call', { name: 'dttool_plan', arguments: { aiId: 'a1', plan: { id: 'p1', steps: [] } } }, 2));
    assert.equal(r.result.isError, true);
    assert.equal(r.result.structuredContent.error, 'api_unreachable');

    r = await srv.handleMessage(rpc('tools/call', { name: 'dttool_status', arguments: {} }, 3));
    assert.equal(r.result.isError, true);
    assert.equal(r.result.structuredContent.error, 'internal_error');
    assert.match(r.result.structuredContent.message, /boom/);

    // 服务仍可响应后续请求
    r = await srv.handleMessage(rpc('ping', undefined, 4));
    assert.deepEqual(r.result, {});
  });

  test('serveStdio：换行分帧的流式往返，输入结束后 done 才 resolve 且响应不丢', async () => {
    const api = makeFakeApi();
    const input = new PassThrough();
    const output = new PassThrough();
    let buf = '';
    output.on('data', (c) => { buf += c.toString('utf8'); });
    const s = C.serveStdio({ api, input, output });
    input.write(rpc('initialize', { protocolVersion: '2024-11-05' }, 1) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write(rpc('tools/call', { name: 'dttool_say', arguments: { aiId: 'a1', text: '流式发言' } }, 2) + '\n');
    input.write('{bad json\n');
    input.write(rpc('ping', undefined, 3)); // 无换行结尾的最后一行
    input.end();
    await s.done;
    const lines = buf.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    assert.equal(lines.length, 4, `应有 4 条响应（通知不回包），实际 ${lines.length}：${buf}`);
    assert.equal(lines[0].id, 1);
    assert.equal(lines[1].id, 2);
    assert.equal(lines[1].result.isError, false);
    assert.equal(lines[2].error.code, -32700);
    assert.equal(lines[3].id, 3);
    assert.deepEqual(lines[3].result, {});
    assert.equal(api.calls.find((c) => c.name === 'intent').args[1].text, '流式发言');
  });
});

describe('mcp.js：默认 HTTP api 客户端（createHttpApi）', () => {
  function mockFetch(responder) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      const r = responder(url, init);
      return {
        ok: r.status >= 200 && r.status < 300, status: r.status,
        text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
      };
    };
    return { fetchImpl, calls };
  }

  test('URL/方法/请求体映射正确（含 baseUrl 默认值与 URL 编码）', async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ status: 200, body: { ok: true } }));
    const api = C.createHttpApi({ baseUrl: 'http://127.0.0.1:3170/', fetchImpl });
    await api.status();
    await api.status('a 1');
    await api.list();
    await api.register({ aiId: 'a1', role: 'black' });
    await api.remove('a 1');
    await api.observe('a1', { recentLimit: 4, format: 'compact' });
    await api.plan('a1', { id: 'p1', steps: [] });
    await api.cancelPlan('a1', 'p1');
    await api.act('a1', { intent: { t: 'say', text: 'x' } });
    await api.intent('a1', { t: 'say', text: 'x' });
    await api.intents('a1', [{ t: 'stop' }]);
    await api.meeting('a1', { meeting: { currentTime: 1 }, question: 'vote' });
    await api.control('pause', { aiId: 'a1' });
    const got = calls.map((c) => `${c.method} ${c.url}`);
    assert.deepEqual(got, [
      'GET http://127.0.0.1:3170/api/status',
      'GET http://127.0.0.1:3170/api/status?aiId=a%201',
      'GET http://127.0.0.1:3170/api/ais',
      'POST http://127.0.0.1:3170/api/ais',
      'DELETE http://127.0.0.1:3170/api/ais/a%201',
      'GET http://127.0.0.1:3170/api/ais/a1/observe?recentLimit=4&format=compact',
      'POST http://127.0.0.1:3170/api/ais/a1/plan',
      'POST http://127.0.0.1:3170/api/ais/a1/cancel',
      'POST http://127.0.0.1:3170/api/ais/a1/act',
      'POST http://127.0.0.1:3170/api/ais/a1/intent',
      'POST http://127.0.0.1:3170/api/ais/a1/intents',
      'POST http://127.0.0.1:3170/api/ais/a1/meeting',
      'POST http://127.0.0.1:3170/api/control',
    ]);
    assert.deepEqual(calls[3].body, { aiId: 'a1', role: 'black' });
    assert.deepEqual(calls[6].body, { id: 'p1', steps: [] });
    assert.deepEqual(calls[7].body, { planId: 'p1' });
    assert.deepEqual(calls[9].body, { intent: { t: 'say', text: 'x' } });
    assert.deepEqual(calls[10].body, { intents: [{ t: 'stop' }] });
    assert.deepEqual(calls[11].body, { meeting: { currentTime: 1 }, question: 'vote' });
    assert.deepEqual(calls[12].body, { action: 'pause', aiId: 'a1' });
    // 默认 baseUrl 从 env 读取（AI_PLAYER_URL），否则默认 3170
    const a2 = C.createHttpApi({ fetchImpl });
    assert.equal(a2.baseUrl, String(process.env.AI_PLAYER_URL || C.DEFAULT_SERVER_URL).replace(/\/+$/, ''));
  });

  test('HTTP 非 2xx → ApiError（带服务端 code/message）；网络失败 → api_unreachable 并提示 dttool serve', async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 404, body: { ok: false, error: 'unknown_ai', message: '未注册的 AI: z' } }));
    const api = C.createHttpApi({ baseUrl: 'http://x', fetchImpl });
    await assert.rejects(() => api.observe('z'), (err) => {
      assert.equal(err.name, 'ApiError');
      assert.equal(err.status, 404);
      assert.equal(err.code, 'unknown_ai');
      assert.match(err.message, /未注册/);
      return true;
    });
    const badJson = C.createHttpApi({ baseUrl: 'http://x', fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not json' }) });
    assert.deepEqual(await badJson.status(), { ok: true });
    const down = C.createHttpApi({ baseUrl: 'http://127.0.0.1:1', fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
    await assert.rejects(() => down.status(), (err) => {
      assert.equal(err.name, 'ApiError');
      assert.equal(err.code, 'api_unreachable');
      assert.match(err.message, /dttool serve/);
      assert.match(err.message, /ECONNREFUSED/);
      return true;
    });
  });
});

// ===========================================================================
// 6. cli.js + bin/dttool.js（不 spawn 子进程，全部进程内验证）
// ===========================================================================

function captureIo() {
  const out = [];
  const err = [];
  return { out, err, io: { out: (s) => out.push(String(s)), err: (s) => err.push(String(s)) }, outText: () => out.join('\n'), errText: () => err.join('\n') };
}

describe('cli.js：parseArgv 参数解析', () => {
  test('子命令、位置参数、布尔开关、数值参数、--key=value、-- 终止符', () => {
    let a = CLI.parseArgv(['plan', 'a1', '--plan', '{"id":"p1","steps":[]}', '--json', '--priority', '900']);
    assert.equal(a.command, 'plan');
    assert.deepEqual(a.positionals, ['a1']);
    assert.equal(a.flags.plan, '{"id":"p1","steps":[]}');
    assert.equal(a.flags.json, true);
    assert.equal(a.flags.priority, 900);
    assert.equal(a.json, true);

    a = CLI.parseArgv(['say', 'a1', '你好', '世界', '--channel', 'team']);
    assert.equal(a.command, 'say');
    assert.deepEqual(a.positionals, ['a1', '你好', '世界']);
    assert.equal(a.flags.channel, 'team');

    a = CLI.parseArgv(['observe', 'a1', '--recent=5', '--no-validate', '--url=http://127.0.0.1:4000', '--prompt']);
    assert.equal(a.flags.recent, 5);
    assert.equal(a.flags.validate, false);
    assert.equal(a.flags.url, 'http://127.0.0.1:4000');
    assert.equal(a.flags.prompt, true);

    a = CLI.parseArgv(['vote', 'a1', '-1']);
    assert.equal(a.command, 'vote');
    assert.deepEqual(a.positionals, ['a1', '-1']);

    a = CLI.parseArgv(['--', 'plan', 'x']);
    assert.equal(a.command, 'plan');
    assert.deepEqual(a.positionals, ['x']);

    // 别名
    assert.equal(CLI.parseArgv(['ls']).command, 'list');
    assert.equal(CLI.parseArgv(['rm', 'a1']).command, 'remove');
    assert.equal(CLI.parseArgv(['meet', 'a1']).command, 'meeting');
    assert.equal(CLI.parseArgv(['obs', 'a1']).command, 'observe');
    assert.equal(CLI.parseArgv(['st']).command, 'status');
    assert.equal(CLI.parseArgv(['reg', 'a1']).command, 'register');
    // 无参数 / --help / --version
    assert.equal(CLI.parseArgv([]).command, 'help');
    assert.equal(CLI.parseArgv(['--help']).command, 'help');
    assert.equal(CLI.parseArgv(['-h']).command, 'help');
    assert.equal(CLI.parseArgv(['--version']).command, 'version');
    assert.equal(CLI.parseArgv(['unknown-cmd']).command, 'unknown-cmd');
  });
});

describe('cli.js：runCli 命令（注入假 api）', () => {
  test('register / list / remove / status：参数映射与人类可读/--json 输出', async () => {
    const api = makeFakeApi();
    // register
    let cap = captureIo();
    let code = await CLI.runCli(['register', 'a1', '--name', '甲', '--role', 'black', '--team', 'black', '--character', '5', '--priority', '1', '--json'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[0], { name: 'register', args: [{ aiId: 'a1', name: '甲', role: 'black', team: 'black', characterId: 5 }] });
    const reg = JSON.parse(cap.outText());
    assert.equal(reg.ok, true);
    assert.equal(reg.aiId, 'a1');
    assert.equal(reg.role, 'black');
    // register 人类可读
    cap = captureIo();
    code = await CLI.runCli(['register', 'a2', '--name', '乙'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.match(cap.outText(), /已注册 AI：a2/);
    // register 缺 aiId → 退出码 2
    cap = captureIo();
    code = await CLI.runCli(['register'], { io: cap.io, api });
    assert.equal(code, 2);
    assert.match(cap.errText(), /missing_ai_id/);
    // list 人类可读 & --json
    cap = captureIo();
    code = await CLI.runCli(['list'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.match(cap.outText(), /a1/);
    assert.equal(api.calls[api.calls.length - 1].name, 'list');
    cap = captureIo();
    code = await CLI.runCli(['list', '--json'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.equal(JSON.parse(cap.outText()).ok, true);
    // remove
    cap = captureIo();
    code = await CLI.runCli(['remove', 'a1'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[api.calls.length - 1], { name: 'remove', args: ['a1'] });
    assert.match(cap.outText(), /已注销 AI：a1/);
    // status 人类可读 / 带 aiId / --json
    cap = captureIo();
    code = await CLI.runCli(['status'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.match(cap.outText(), /AI 玩家中间层/);
    assert.match(cap.outText(), /AI（1）/);
    cap = captureIo();
    code = await CLI.runCli(['status', 'a1', '--json'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[api.calls.length - 1], { name: 'status', args: ['a1'] });
    assert.deepEqual(JSON.parse(cap.outText()).ai, { aiId: 'a1', view: { self: { playerId: 1 } } });
  });

  test('observe / prompt：映射 recent 参数；--prompt 输出分层上下文与 token 估算', async () => {
    const api = makeFakeApi();
    let cap = captureIo();
    let code = await CLI.runCli(['observe', 'a1', '--recent', '7', '--json'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[0], { name: 'observe', args: ['a1', { recentLimit: 7 }] });
    const obs = JSON.parse(cap.outText());
    assert.equal(obs.ok, true);
    assert.equal(obs.ai.aiId, 'a1');

    cap = captureIo();
    code = await CLI.runCli(['observe', 'a1'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.match(cap.outText(), /AI a1/);
    assert.match(cap.outText(), /阶段：trial/);

    cap = captureIo();
    code = await CLI.runCli(['observe', 'a1', '--prompt', '--tokens', '300'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.match(cap.outText(), /可用工具|你是《Deadly Trick》/);
    assert.match(cap.outText(), /估算 tokens/);
    assert.match(cap.outText(), /【自己】/);

    cap = captureIo();
    code = await CLI.runCli(['prompt', 'a1', '--tokens', '500', '--json'], { io: cap.io, api });
    assert.equal(code, 0);
    const bundle = JSON.parse(cap.outText());
    assert.equal(bundle.ok, true);
    assert.ok(bundle.prompt.context.tokens <= 500);
    assert.ok(bundle.prompt.messages.length === 2);
  });

  test('plan：--plan/--file/位置参数/管道 stdin；本地 compilePlan 校验与 --no-validate', async () => {
    const api = makeFakeApi();
    const planJson = JSON.stringify({ id: 'p1', priority: 600, phase: 'trial', steps: [{ t: 'say', text: '我投 3' }, { t: 'vote', targetId: '3' }] });
    let cap = captureIo();
    let code = await CLI.runCli(['plan', 'a1', '--plan', planJson], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[0], { name: 'plan', args: ['a1', JSON.parse(planJson)] });
    assert.match(cap.outText(), /计划已提交：p1/);

    // 位置参数 JSON
    cap = captureIo();
    code = await CLI.runCli(['plan', 'a1', planJson, '--json'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.equal(JSON.parse(cap.outText()).ok, true);

    // 非法 JSON → 退出码 2
    cap = captureIo();
    code = await CLI.runCli(['plan', 'a1', '--plan', '{oops'], { io: cap.io, api });
    assert.equal(code, 2);
    assert.match(cap.errText(), /不是合法 JSON/);
    // 计划校验失败（未知动作）→ 退出码 2，不调用 api
    const before = api.calls.length;
    cap = captureIo();
    code = await CLI.runCli(['plan', 'a1', '--plan', JSON.stringify({ id: 'bad', steps: [{ t: 'dance' }] })], { io: cap.io, api });
    assert.equal(code, 2);
    assert.match(cap.errText(), /计划校验失败/);
    assert.match(cap.errText(), /未知动作/);
    assert.equal(api.calls.length, before, '校验失败不应提交计划');
    // --no-validate 跳过本地校验，交给服务端
    cap = captureIo();
    code = await CLI.runCli(['plan', 'a1', '--plan', JSON.stringify({ id: 'bad', steps: [{ t: 'dance' }] }), '--no-validate'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.equal(api.calls.length, before + 1);
    // 缺少计划 → 2
    cap = captureIo();
    code = await CLI.runCli(['plan', 'a1'], { io: cap.io, api });
    assert.equal(code, 2);
    assert.match(cap.errText(), /missing_plan/);
  });

  test('act：--say/--vote/--plan/--intent/--cancel/--pause 映射；空行动报用法错误', async () => {
    const api = makeFakeApi();
    let cap = captureIo();
    let code = await CLI.runCli(['act', 'a1', '--say', '我投 3'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[0], { name: 'act', args: ['a1', { intent: { t: 'say', text: '我投 3' } }] });
    assert.match(cap.outText(), /已执行立即行动：a1/);

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1', '--vote', '3'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[1].args[1], { intent: { t: 'vote', targetId: '3' } });

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1', '--skip'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[2].args[1], { intent: { t: 'vote', skip: true } });

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1', '--plan', '{"id":"hot","steps":[{"t":"stop"}]}', '--priority', '990'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.equal(api.calls[3].args[1].priority, 990);
    assert.deepEqual(api.calls[3].args[1].plan, { id: 'hot', steps: [{ t: 'stop' }] });

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1', '--intent', '{"type":"emote","id":"help"}'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[4].args[1], { intent: { type: 'emote', id: 'help' } });

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1', '--cancel', 'p1'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[5].args[1], { cancelPlanId: 'p1' });

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1', '--pause'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[6].args[1], { control: { action: 'pause' } });

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1'], { io: cap.io, api });
    assert.equal(code, 2);
    assert.match(cap.errText(), /empty_act/);

    cap = captureIo();
    code = await CLI.runCli(['act', 'a1', '--intent', '{bad'], { io: cap.io, api });
    assert.equal(code, 2);
    assert.match(cap.errText(), /不是合法 JSON/);
  });

  test('say / vote / proposition / photo：意图形状正确，缺参数退出码 2', async () => {
    const api = makeFakeApi();
    const run = async (argv, code = 0) => {
      const cap = captureIo();
      const got = await CLI.runCli(argv, { io: cap.io, api });
      assert.equal(got, code, `argv=${argv.join(' ')} out=${cap.outText()} err=${cap.errText()}`);
      return cap;
    };
    await run(['say', 'a1', '你好', '世界']);
    assert.deepEqual(api.calls.at(-1), { name: 'intent', args: ['a1', { t: 'say', text: '你好 世界', channel: 'public' }] });
    await run(['say', 'a1', '暗号', '--channel', 'team']);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'say', text: '暗号', channel: 'team' });
    let cap = await run(['say', 'a1'], 2);
    assert.match(cap.errText(), /missing_text/);

    await run(['vote', 'a1', '3']);
    assert.deepEqual(api.calls.at(-1), { name: 'intent', args: ['a1', { t: 'vote', targetId: '3' }] });
    await run(['vote', 'a1', 'skip']);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'vote', skip: true });
    cap = await run(['vote', 'a1'], 2);
    assert.match(cap.errText(), /missing_target/);

    await run(['proposition', 'a1', '--player', '2', '--time', '600', '--room', '3']);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'proposition', info: { playerId: 2, time: 600, roomId: 3 } });
    cap = await run(['proposition', 'a1', '--player', '2'], 2);
    assert.match(cap.errText(), /missing_fields/);

    await run(['photo', 'a1']);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'photo', data: {} });
    await run(['photo', 'a1', '--shot-id', '-1', '--record-time', '600', '--room', '3']);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'photo', data: { shotId: -1, recordTime: 600, roomId: 3 } });
    // 已移除的合成照片参数 --clue / --auto-card，以及旧 --forged 均不再进入照片载荷
    await run(['photo', 'a1', '--photo-id', '5', '--record-time', '600', '--room', '3', '--forged', '--clue', '9', '--auto-card', '--title', '伪造卡片']);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'photo', data: { photoId: 5, recordTime: 600, roomId: 3 } });
    // 只给 --clue/--auto-card 时也不会生成任何合成字段：载荷为空对象
    await run(['photo', 'a1', '--clue', '9', '--auto-card']);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'photo', data: {} });
    await run(['say', 'a1', '--text', '用 flag 文本'], 0);
    assert.deepEqual(api.calls.at(-1).args[1], { t: 'say', text: '用 flag 文本', channel: 'public' });
  });

  test('meeting：人类可读报告 / --json / --question / 位置参数 JSON；api 失败返回 1', async () => {
    const api = makeFakeApi();
    let cap = captureIo();
    let code = await CLI.runCli(['meeting', 'a1'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.deepEqual(api.calls[0], { name: 'meeting', args: ['a1', { meeting: {}, question: 'all' }] });
    assert.match(cap.outText(), /会议推理报告/);
    assert.match(cap.outText(), /嫌疑人评分/);
    assert.match(cap.outText(), /投票建议/);
    assert.match(cap.outText(), /不确定性声明/);

    cap = captureIo();
    code = await CLI.runCli(['meeting', 'a1', '--json', '--question', 'vote'], { io: cap.io, api });
    assert.equal(code, 0);
    const parsed = JSON.parse(cap.outText());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.question, 'vote');
    assert.equal(api.calls[1].args[1].question, 'vote');

    // 位置参数传入会议 JSON（含自己的线索，会使嫌疑人 2 的分数升高）
    const meeting = JSON.stringify({ currentTime: 700, clues: [{ type: 'clue', info: { playerId: 2, time: 600, roomId: 3 } }] });
    cap = captureIo();
    code = await CLI.runCli(['meeting', 'a1', meeting, '--json'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.equal(api.calls[2].args[1].meeting.currentTime, 700);
    assert.equal(JSON.parse(cap.outText()).report.suspects.find((s) => s.playerId === 2).killer.score > 0.3, true);

    cap = captureIo();
    code = await CLI.runCli(['meeting', 'a1', '--json', '{bad'], { io: cap.io, api });
    assert.equal(code, 2);
    assert.equal(JSON.parse(cap.outText()).error, 'invalid_json');
    assert.match(cap.outText(), /不是合法 JSON/);

    // 业务失败（api 抛 ApiError）→ 退出码 1 + 错误信息
    const failing = makeFakeApi({ meeting: () => { throw new C.ApiError('未注册的 AI: z', { code: 'unknown_ai', status: 404 }); } });
    cap = captureIo();
    code = await CLI.runCli(['meeting', 'z', '--json'], { io: cap.io, api: failing });
    assert.equal(code, 1);
    const e = JSON.parse(cap.outText());
    assert.equal(e.ok, false);
    assert.equal(e.error, 'unknown_ai');
  });

  test('help / version / 未知命令 / 退出码', async () => {
    const api = makeFakeApi();
    let cap = captureIo();
    let code = await CLI.runCli(['help'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.match(cap.outText(), /用法：dttool <命令>/);
    assert.match(cap.outText(), /serve\s+启动中间层/);
    assert.match(cap.outText(), /photo <aiId>.*侦探阶段无参数抓拍/);
    // photo 的合成照片参数与说明已移除，help 不再鼓励 jpegBase64/autoCard/clue
    assert.equal(/--clue|--auto-card|jpegBase64|autoCard|auto-card|合成/.test(cap.outText()), false);
    cap = captureIo();
    code = await CLI.runCli(['--help'], { io: cap.io, api });
    assert.equal(code, 0);
    cap = captureIo();
    code = await CLI.runCli(['version'], { io: cap.io, api });
    assert.equal(code, 0);
    assert.match(cap.outText(), /^dttool \d+\.\d+\.\d+/);
    cap = captureIo();
    code = await CLI.runCli(['frobnicate'], { io: cap.io, api });
    assert.equal(code, 2);
    assert.match(cap.errText(), /未知命令：frobnicate/);
    assert.equal(api.calls.length, 0, '本地命令不应调用 api');
  });
});

// ===========================================================================
// 7. cli.js：中间层 HTTP 服务（createApiServer / startServe / meetingInputFromView）
// ===========================================================================

function makeFakeRuntime(views = {}) {
  const state = {
    running: false, phase: 'trial', phaseTime: 35, roundId: 'r1', plans: [], receipts: [], stats: { ticks: 3 }, ais: new Map(),
    intents: [], controls: [],
  };
  const defaultView = (def) => ({
    aiId: def.aiId, name: def.name || def.aiId, playerId: 1, phase: 'trial', phaseTime: 35, roundId: 'r1',
    self: { playerId: 1, name: def.name || def.aiId, role: def.role || 'white', alive: true, pos: { x: 1, y: 2 } },
    players: playersOf([1, def.name || def.aiId], [2, '黑B'], [3, '白C'], [4, '黑幕D']),
    clues: [{ info: { playerId: 2, time: 600, roomId: 3 } }],
    statements: [{ type: 'statement', speakerId: 2, text: '我 10:00 在房间 1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
    deaths: [{ playerId: 3, name: '白C', roomId: 3, deadTime: 600, deadTimeKnown: true }],
    team: null, events: [], stale: false,
  });
  const runtime = {
    state,
    start() { state.running = true; return this; },
    stop() { state.running = false; return this; },
    register(def) {
      if (state.ais.has(def.aiId)) return { aiId: def.aiId, duplicate: true };
      const view = views[def.aiId] || defaultView(def);
      state.ais.set(def.aiId, {
        aiId: def.aiId, name: def.name || def.aiId, role: def.role || 'white', team: def.team || null, characterId: def.characterId ?? null,
        paused: false, phase: 'trial', currentTaskId: null, scheduler: { current: null }, ledger: { entries: [] }, view, stats: { accepted: 0 },
      });
      return { aiId: def.aiId, duplicate: false, role: def.role || 'white', team: def.team || null, name: def.name || def.aiId };
    },
    getAgent(aiId) { return state.ais.get(aiId) || null; },
    remove(aiId) { return state.ais.delete(aiId); },
    async addPlan(aiId, plan) {
      if (!state.ais.has(aiId)) return { ok: false, error: 'unknown_ai', message: `未注册的 AI: ${aiId}` };
      state.plans.push({ aiId, ...plan });
      return { ok: true, id: plan.id, status: 'queued' };
    },
    cancelPlan(aiId, planId) { return { ok: true, id: planId, status: 'cancelled' }; },
    async submitIntent(aiId, intent) {
      if (!state.ais.has(aiId)) return { ok: false, error: 'unknown_ai', message: `未注册的 AI: ${aiId}`, accepted: [], rejected: [] };
      state.intents.push({ aiId, intent });
      return { ok: true, id: 'manual-1', status: 'accepted', accepted: ['manual-1'], rejected: [] };
    },
    async submitIntents(aiId, intents) {
      if (!state.ais.has(aiId)) return { ok: false, error: 'unknown_ai', message: `未注册的 AI: ${aiId}`, accepted: [], rejected: [] };
      for (const intent of intents) state.intents.push({ aiId, intent });
      return { ok: true, accepted: intents.map((_, i) => `i${i}`), rejected: [] };
    },
    async control(action, payload) { state.controls.push({ action, payload }); return { ok: true, action, aiId: payload.aiId ?? null }; },
    getSnapshot() {
      return {
        running: state.running, paused: false, phase: state.phase, phaseTime: state.phaseTime, roundId: state.roundId, seq: 12,
        ais: [...state.ais.values()], plans: state.plans.map((p) => ({ id: p.id, aiId: p.aiId, status: 'queued', priority: p.priority, phase: p.phase })), pending: [], receipts: [],
        stats: state.stats, lastError: null, client: { connected: false, status: 'idle' },
      };
    },
  };
  return runtime;
}

describe('cli.js：meetingInputFromView 适配', () => {
  test('从运行时视图构造合法会议输入，并只从 view.team 取私有身份信息', () => {
    const view = {
      aiId: 'a1', name: '黑B', phase: 'trial', phaseTime: 30, roundId: 'r2',
      self: { playerId: 2, name: '黑B', role: 'black', alive: true },
      players: playersOf([1, '白A'], [2, '黑B'], [3, '白C'], [4, '黑幕D']),
      clues: [{ info: { playerId: 2, time: 600, roomId: 3 } }, { info: { playerId: 66613, time: 590, roomId: 2 } }],
      statements: [{ type: 'statement', speakerId: 3, text: '我在房间 1', claim: { type: 'alibi', time: 600, roomId: 1 } }],
      deaths: [{ victimId: 3, roomId: 3, deadTime: 600, deadTimeKnown: true }],
      events: [{ t: 500, type: 'chat', text: '事件里的发言', actorId: 1 }],
      trial: { state: 'discuss', round: 1 },
      team: { role: 'black', partnerId: 4 },
      rules: { secondVote: false },
    };
    const input = CLI.meetingInputFromView(view, { aiId: 'a1', role: 'black', name: '黑B' });
    assert.equal(input.self.playerId, 2);
    assert.equal(input.self.role, 'black');
    assert.equal(input.players.length, 4);
    assert.equal(input.clues.length, 2);
    assert.equal(input.statements.length, 1);
    assert.deepEqual(input.deaths[0], { playerId: 3, name: undefined, roomId: 3, deadTime: 600, deadTimeKnown: true, deadTimeRange: undefined, foundTime: null, foundById: null, reported: undefined });
    assert.equal(input.round.index, 1);
    assert.equal(input.round.state, 'discuss');
    assert.equal(input.knownRoles[4].role, 'mastermind');
    assert.equal(input.rules.secondVote, false);
    // 没有 view.team 时不能凭空给出队友身份
    const input2 = CLI.meetingInputFromView({ ...view, team: null }, { aiId: 'a1', role: 'black' });
    assert.equal(input2.knownRoles, undefined);
    // 视图里的 statements 缺失时从 chat 事件回退
    const input3 = CLI.meetingInputFromView({ ...view, statements: undefined }, { aiId: 'a1', role: 'black' });
    assert.equal(input3.statements.length, 1);
    assert.equal(input3.statements[0].text, '事件里的发言');
  });
});

describe('cli.js：createApiServer HTTP 适配（真实 fetch 走本地端口）', () => {
  test('health / status / register / observe / plan / act / intent / meeting / control / remove 全链路', async () => {
    const runtime = makeFakeRuntime();
    runtime.start();
    const { server } = CLI.createApiServer({ runtime });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const api = C.createHttpApi({ baseUrl: base, timeoutMs: 5000 });
    try {
      let r = await api.request('GET', '/api/health');
      assert.equal(r.ok, true);
      assert.equal(r.service, 'ai-player');

      // 未注册前 observe → 404 unknown_ai
      await assert.rejects(() => api.observe('nobody'), (e) => e.status === 404 && e.code === 'unknown_ai');

      // register
      r = await api.register({ aiId: 'a1', name: '甲', role: 'white' });
      assert.equal(r.ok, true);
      assert.equal(r.aiId, 'a1');
      assert.equal(runtime.state.ais.has('a1'), true);
      // 重复注册幂等
      r = await api.register({ aiId: 'a1', name: '甲', role: 'white' });
      assert.equal(r.duplicate, true);

      // list / status
      r = await api.list();
      assert.equal(r.ais.length, 1);
      r = await api.status();
      assert.equal(r.ok, true);
      assert.equal(r.running, true);
      assert.equal(r.ais[0].aiId, 'a1');
      assert.equal(r.ais[0].view, undefined, 'status 不应携带完整 view');
      r = await api.status('a1');
      assert.equal(r.ai.aiId, 'a1');
      assert.ok(r.ai.view);

      // observe（含 recentLimit 截断 events）
      r = await api.observe('a1', { recentLimit: 0 });
      assert.equal(r.ok, true);
      assert.equal(r.ai.role, 'white');
      assert.deepEqual(r.view.events, []);
      assert.equal(r.phase, 'trial');
      assert.ok(Array.isArray(r.view.clues));

      // plan
      r = await api.plan('a1', { id: 'p1', priority: 800, phase: 'trial', steps: [{ t: 'say', text: 'hi' }] });
      assert.equal(r.ok, true);
      assert.equal(r.id, 'p1');
      assert.equal(runtime.state.plans.at(-1).priority, 800);
      // plan 未知 ai → 404
      await assert.rejects(() => api.plan('nobody', { id: 'x', steps: [] }), (e) => e.status === 404 && e.code === 'unknown_ai');

      // act：intent / intents / plan（默认 950 抢占）/ cancelPlanId / control pause
      r = await api.act('a1', { intent: { t: 'say', text: '我投 3' } });
      assert.equal(r.ok, true);
      assert.equal(runtime.state.intents.at(-1).intent.text, '我投 3');
      r = await api.act('a1', { intents: [{ t: 'say', text: 'a' }, { t: 'vote', targetId: '2' }] });
      assert.equal(r.ok, true);
      assert.equal(runtime.state.intents.length, 3);
      r = await api.act('a1', { plan: { id: 'hot', steps: [{ t: 'stop' }] } });
      assert.equal(r.ok, true);
      assert.equal(runtime.state.plans.at(-1).priority, 950, 'act 的 plan 未指定优先级时默认 950 抢占');
      r = await api.act('a1', { plan: { id: 'hot2', priority: 100, steps: [{ t: 'stop' }] }, priority: 990 });
      assert.equal(runtime.state.plans.at(-1).priority, 990, '显式 priority 覆盖计划内优先级');
      r = await api.act('a1', { cancelPlanId: 'p1' });
      assert.equal(r.ok, true);
      r = await api.act('a1', { control: { action: 'pause' } });
      assert.equal(r.ok, true);
      assert.deepEqual(runtime.state.controls.at(-1), { action: 'pause', payload: { aiId: 'a1' } });

      // intent / intents 直连
      r = await api.intent('a1', { t: 'vote', targetId: '2' });
      assert.equal(r.status, 'accepted');
      r = await api.intents('a1', [{ t: 'stop' }]);
      assert.equal(r.ok, true);
      // 未知 ai 的 intent → 404 unknown_ai
      await assert.rejects(() => api.intent('nobody', { t: 'say', text: 'x' }), (e) => e.status === 404 && e.code === 'unknown_ai');

      // meeting：由 view 拼出的会议输入（线索 + alibi 陈述）应给出嫌疑人 2 的评分
      r = await api.meeting('a1', { question: 'all' });
      assert.equal(r.ok, true);
      assert.equal(r.report.ok, true);
      assert.equal(r.report.vote.targetId, 2);
      assert.ok(r.report.contradictions.some((c) => c.type === 'alibi-conflict'));
      const s2 = r.report.suspects.find((s) => s.playerId === 2);
      assert.ok(s2.killer.score > 0.3);
      // question=vote 只返回投票部分
      r = await api.meeting('a1', { question: 'vote' });
      assert.equal(r.question, 'vote');
      assert.ok(r.report.vote && r.report.voteStrategy);
      assert.equal(r.report.suspects, undefined);
      // 显式传入场外身份 → 被拒绝
      r = await api.meeting('a1', { meeting: { knownRoles: { 2: { role: 'black', source: 'god' } } } });
      assert.ok(r.report.rejectedEvidence.some((x) => x.code === 'META_ROLE_SOURCE'));
      assert.equal(r.report.roles.known[2], undefined);

      // control 路由
      r = await api.control('pause', { aiId: 'a1' });
      assert.equal(r.ok, true);
      assert.equal(r.action, 'pause');

      // remove
      r = await api.remove('a1');
      assert.equal(r.ok, true);
      assert.equal(r.ok && r.removed, true);
      await assert.rejects(() => api.observe('a1'), (e) => e.status === 404);
      // 未知路由 / 非法 JSON / 非法 control
      let res = await fetch(`${base}/api/nope`);
      assert.equal(res.status, 404);
      assert.equal((await res.json()).error, 'not_found');
      res = await fetch(`${base}/api/ais`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'invalid_json');
      res = await fetch(`${base}/api/control`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'missing_action');
      // 缺 aiId 的注册 → 400
      res = await fetch(`${base}/api/ais`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"x"}' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'missing_ai_id');
      // remote:true 走 runtime.control('add')
      res = await fetch(`${base}/api/ais`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aiId: 'r1', remote: true, name: '远端' }) });
      assert.equal(res.status, 200);
      assert.equal(runtime.state.controls.at(-1).action, 'add');
      assert.equal(runtime.state.controls.at(-1).payload.remote, undefined);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('act 空载荷 → 400 empty_act；未知 ai → 404；{ok:false} 的业务码保持 HTTP 语义', async () => {
    const runtime = makeFakeRuntime();
    runtime.register({ aiId: 'a1' });
    const { server } = CLI.createApiServer({ runtime });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      let res = await fetch(`${base}/api/ais/a1/act`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'empty_act');
      res = await fetch(`${base}/api/ais/nobody/act`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ intent: { t: 'stop' } }) });
      assert.equal(res.status, 404);
      res = await fetch(`${base}/api/ais/a1/plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'p1', steps: [] }) });
      assert.equal(res.status, 200);
      res = await fetch(`${base}/api/ais/a1/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'missing_plan_id');
      res = await fetch(`${base}/api/ais/a1/intent`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'missing_intent');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('HTTP 层不再做命题/照片角色硬拒绝：意图原样交给 runtime（合法性由服务端判定）', async () => {
    const runtime = makeFakeRuntime();
    runtime.register({ aiId: 'a1', name: '白A', role: 'white' });
    runtime.register({ aiId: 'm1', name: '黑幕D', role: 'mastermind' });
    runtime.register({ aiId: 'b1', name: '黑B', role: 'black' });
    const { server } = CLI.createApiServer({ runtime });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const api = C.createHttpApi({ baseUrl: `http://127.0.0.1:${server.address().port}` });
    try {
      // 白方：不在自己线索列表的命题、伪造照片都不会被中间层 403 拦截，而是交给 runtime/服务端
      let r = await api.intent('a1', { t: 'proposition', info: { playerId: 2, time: 601, roomId: 3 } });
      assert.equal(r.ok, true);
      r = await api.intent('a1', { t: 'photo', data: { forged: true, recordTime: 600, roomId: 3 } });
      assert.equal(r.ok, true);
      // 黑幕：任意命题
      r = await api.intent('m1', { t: 'proposition', info: { playerId: 2, time: 601, roomId: 3 } });
      assert.equal(r.ok, true);
      // act 路径（单个 intent 与 intents 数组）同样不拦截
      r = await api.act('a1', { intent: { t: 'proposition', info: { playerId: 3, time: 600, roomId: 3 } } });
      assert.equal(r.ok, true);
      r = await api.act('a1', { intents: [{ t: 'stop' }, { t: 'photo', forged: true }] });
      assert.equal(r.ok, true);
      // 黑方
      r = await api.intent('b1', { t: 'proposition', info: { playerId: 1, time: 500, roomId: 7 } });
      assert.equal(r.ok, true);
      r = await api.intent('b1', { t: 'photo', data: { forged: true, recordTime: 600, roomId: 3 } });
      assert.equal(r.ok, true);
      // 全部意图都进入 runtime（由服务端规则决定是否接受）：a1 = 2 个 intent + act 的 1 个 intent + 2 个 intents
      assert.equal(runtime.state.intents.filter((x) => x.aiId === 'a1').length, 5);
      assert.equal(runtime.state.intents.filter((x) => x.aiId === 'm1').length, 1);
      assert.equal(runtime.state.intents.filter((x) => x.aiId === 'b1').length, 2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('startServe：注入 runtime / runtimeFactory，端口 0 自动分配；close 释放端口并停止 runtime', async () => {
    const runtime = makeFakeRuntime();
    const started = await CLI.startServe({ runtime, env: {}, flags: { host: '127.0.0.1', port: 0 }, io: { out: () => {}, err: () => {} }, autoStart: true });
    try {
      assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(runtime.state.running, true);
      const api = C.createHttpApi({ baseUrl: started.url });
      const health = await api.request('GET', '/api/health');
      assert.equal(health.ok, true);
      const reg = await api.register({ aiId: 's1', name: '服务测试', role: 'white' });
      assert.equal(reg.ok, true);
      const obs = await api.observe('s1');
      assert.equal(obs.ok, true);
    } finally {
      await started.close();
    }
    assert.equal(runtime.state.running, false);

    // runtimeFactory 延迟到没有 runtime 时使用
    let made = 0;
    const started2 = await CLI.startServe({
      runtimeFactory: () => { made++; return makeFakeRuntime(); }, env: {}, flags: { host: '127.0.0.1', port: 0 },
      io: { out: () => {}, err: () => {} }, autoStart: false,
    });
    try {
      assert.equal(made, 1);
      assert.match(started2.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await started2.close();
    }
    // 非法端口
    await assert.rejects(() => CLI.startServe({ runtime: makeFakeRuntime(), env: {}, flags: { port: 'not-a-port' }, io: { out: () => {}, err: () => {} } }), (e) => e.code === 'invalid_port');
  });
});
