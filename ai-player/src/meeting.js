// 作用：根据庭审证据与个人回忆生成推理报告；同行迹象只用于追问。
import { whenSeen } from './witness.js';
// 会议（学级裁判）推理助手：确定性、可测、可解释。
// 输入：自己的合法线索、已公开照片/命题、发言记录、投票记录、已知身份/阵营私有信息、阶段时间线、投票规则。
// 输出：killer（黑）与 mastermind（黑幕）两个假设下的嫌疑人评分、时间线矛盾、可公开追问的问题、
//       建议发言/命题/照片，以及第一轮/第二轮投票建议。
//
// 规则依据（0.2.4 反编译 Server.Game，路径相对 .tmps/decomp-024b；模组规则另注）：
// 1) 会议子阶段：Discuss → VotePhase → VoteResult → (Replay) → TrialResult（TrialManager.StartState）。
// 2) 投票：存活候选人各一票、可改票、TargetId=-1 为撤票；每次投票广播 S_VOTE_TRIAL（TrialManager.VotePlayer 884-922）。
//    黑幕不计入"所有人都投了"的判定（TrialManager.CheckAllVote 924-935）。
// 3) 计票（TrialManager.MostVotedPlayerId 1046-1096）：无人投票 → -1；最高票并列 → -1；最高票是黑方 → 处刑：
//    白胜；最高票是黑幕 → 黑幕（特殊结算）；其它 → -1：黑胜。
// 4) 结算（TrialManager.FinalizeTrialResult 1008-1027）：
//    处刑对象==黑 → 白胜；否则黑胜；黑幕是否判负：Room.MastermindVoteLoss 且最高票==黑幕（且不为黑）。
// 5) 双黑（黑与黑幕都在场）且黑被投出：黑幕存活时 RemainingExecute=2 / RemainingId=黑幕 id，黑幕一并处刑
//    （TrialManager.StartTrialResult 988-994；客户端 UI_TrialEvent.TrialResult 1647-1660, 1732-1738）。
// 6) 黑幕二次投票（ClueDetail 线索拓展 Features/Host/SecondVote，非原版）：
//    首轮投出黑幕时不结算，黑幕标为本轮不可投并立即重开一轮投票（不重开讨论）；第二轮拒收投给黑幕的票
//    （ClueDetail/Features/Host/SecondVote/Patch.cs、ClueDetail/docs/审判规则-二次投票.md）。
// 7) 命题：白方/黑幕只能提交本人或持有线索的命题；黑方可任意提交（TrialManager.SubmitProposition 647）。
//    照片：仅黑方的 Forged 记伪证（HostPacketHandler.cs:635-638）；RecordTime 无对应时间线帧时归零（:568-571）。
// 8) 黑/黑幕互知：拿刀时 S_NOTIFY_BLACK 互发，前提是黑幕存活（Server.Game/Player.cs:227-244）。
//
// 本模块不读取服务端真值；标记为场外（meta/god/...）的输入会被拒绝。

import {
  ROLES,
  EVIDENCE_TYPES,
  normalizeRole,
  roleCapabilities,
  roleClueRole,
  clueKey,
  normalizeInfo,
  formatGameTime,
  formatProposition,
  filterOutOfGame,
  sanitizeKnownRoles,
  validatePropositionLegality,
  normalizeEvidenceList,
  sightingOf,
  resolveNames,
} from './evidence.js';

/** 默认投票/推理规则；全部可被 input.rules 覆盖。 */
export const DEFAULT_RULES = Object.freeze({
  // 是否启用了线索拓展的「黑幕二次投票」（ClueDetail SecondVote）。原版没有二次投票。
  secondVote: false,
  // 原版 MastermindVoteLoss：黑幕被投出（且不是投出黑方）时黑幕判负。默认 true；MastermindVoteNoLoss 开关相反。
  mastermindVoteLoss: true,
  // 投出黑方时若黑幕存活，黑幕一并处刑（RemainingExecute=2）。
  blackCatchExecutesMastermind: true,
  // 最高票并列 → 不处刑。
  tieMeansNoExecution: true,
  // 无人投票 → 不处刑。
  noVoteMeansNoExecution: true,
  // 第二轮黑幕是否可被投（SecondVote 规则：false = 不可投）。
  mastermindVotableInSecondRound: false,
  // 黑幕是否必须投票（false = 不计入"全部已投"）。
  mastermindVoteRequired: false,
  // 白方在双黑都确认时的投票顺序：'black-first'（直接投黑，稳赢）或 'mastermind-first'（先投黑幕触发二次投票，再投黑）。
  whiteVoteOrder: 'black-first',
  // 双黑（黑与黑幕都在场且互知）的顺投顺序：'mastermind-first' | 'black-first' | 'none'。
  blackTeamVoteOrder: 'mastermind-first',
  // 顺投：后投者跟投先投者的目标。
  blackTeamFollow: true,
  // 投票建议参考已公开的得票领先者，避免分票/平票（仅在领先者也是合理嫌疑对象时提示）。
  followConsensus: true,
  // 同一个人在同一时刻不同房间的判定窗口（秒）。
  sameMomentWindow: 10,
  // 不在场证明与行踪冲突的判定窗口（秒）。
  alibiWindow: 30,
  // 死亡时间容差（秒）。
  deathWindowGrace: 8,
  // 角色线索（黑/黑幕留痕）与候选人行踪同房间的判定窗口（秒）。
  roleActWindow: 25,
  // 两条行踪相互印证的时间窗口（秒）。
  corroborationWindow: 30,
  // 建议公开点名/归票的最低嫌疑分。
  suspicionThreshold: 0.35,
  // "高置信"阈值。
  confidenceThreshold: 0.6,
  // 打分权重（可覆盖）。
  weights: {
    prior: 0.05,
    scene: 0.34,
    sceneRoomOnly: 0.1,
    exeunt: 0.28,
    roleAct: 0.32,
    alibiBroken: 0.3,
    accuse: 0.1,
    mastermindSceneFactor: 0.35,
    mastermindAlibiFactor: 0.6,
    capScene: 0.5,
    capRoleAct: 0.42,
    capAlibi: 0.36,
    capAccuse: 0.12,
  },
});

/** 合并并校验规则；遇到未知取值回退默认并记 warnings。 */
export function normalizeRules(inputRules) {
  const warnings = [];
  const rules = { ...DEFAULT_RULES, weights: { ...DEFAULT_RULES.weights } };
  if (!inputRules || typeof inputRules !== 'object') return { rules, warnings };
  const src = inputRules;
  if (src.mastermindVoteNoLoss !== undefined && src.mastermindVoteLoss === undefined) {
    rules.mastermindVoteLoss = !src.mastermindVoteNoLoss;
  }
  if (src.secondVoteEnabled !== undefined && src.secondVote === undefined) rules.secondVote = Boolean(src.secondVoteEnabled);
  const boolKeys = [
    'secondVote', 'mastermindVoteLoss', 'blackCatchExecutesMastermind', 'tieMeansNoExecution', 'noVoteMeansNoExecution',
    'mastermindVotableInSecondRound', 'mastermindVoteRequired', 'blackTeamFollow', 'followConsensus',
  ];
  for (const k of boolKeys) {
    if (src[k] !== undefined) {
      if (typeof src[k] === 'boolean') rules[k] = src[k];
      else warnings.push(`rules.${k} 应为布尔值，已忽略`);
    }
  }
  const enumKeys = {
    whiteVoteOrder: ['black-first', 'mastermind-first'],
    blackTeamVoteOrder: ['mastermind-first', 'black-first', 'none'],
  };
  for (const [k, allowed] of Object.entries(enumKeys)) {
    if (src[k] !== undefined) {
      if (allowed.includes(src[k])) rules[k] = src[k];
      else warnings.push(`rules.${k}=${JSON.stringify(src[k])} 不在 ${allowed.join('/')} 中，回退为 ${rules[k]}`);
    }
  }
  const numKeys = [
    'sameMomentWindow', 'alibiWindow', 'deathWindowGrace', 'roleActWindow', 'corroborationWindow',
    'suspicionThreshold', 'confidenceThreshold',
  ];
  for (const k of numKeys) {
    if (src[k] !== undefined) {
      const v = Number(src[k]);
      if (Number.isFinite(v) && v >= 0) rules[k] = v;
      else warnings.push(`rules.${k} 应为非负数，已忽略`);
    }
  }
  if (src.weights && typeof src.weights === 'object') {
    for (const [k, v] of Object.entries(src.weights)) {
      if (k in DEFAULT_RULES.weights && Number.isFinite(Number(v)) && Number(v) >= 0) rules.weights[k] = Number(v);
      else warnings.push(`rules.weights.${k} 无效，已忽略`);
    }
  }
  return { rules, warnings };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const round3 = (x) => Math.round(Number(x) * 1000) / 1000;

function levelOf(score, thresholds = { high: 0.7, medium: 0.45, low: 0.2 }) {
  if (score >= thresholds.high) return 'high';
  if (score >= thresholds.medium) return 'medium';
  if (score >= thresholds.low) return 'low';
  return 'none';
}

function pick(d, ...keys) {
  if (!d || typeof d !== 'object') return undefined;
  for (const k of keys) if (d[k] !== undefined && d[k] !== null) return d[k];
  return undefined;
}

function normalizePlayer(raw, idx) {
  if (raw == null) return null;
  if (typeof raw === 'number' || typeof raw === 'string') {
    const id = Number(raw);
    if (!Number.isFinite(id)) return null;
    return { playerId: id, name: `玩家${id}`, alive: true, isSelf: false, isSpectator: false, isDummy: false };
  }
  const playerId = Number(pick(raw, 'playerId', 'id', 'PlayerId'));
  if (!Number.isFinite(playerId)) return null;
  return {
    playerId,
    name: raw.name != null ? String(raw.name) : `玩家${playerId}`,
    alive: raw.alive !== undefined ? Boolean(raw.alive) : raw.isAlive !== undefined ? Boolean(raw.isAlive) : true,
    isSelf: Boolean(raw.isSelf),
    isSpectator: Boolean(raw.isSpectator),
    isDummy: Boolean(raw.isDummy),
    characterId: raw.characterId ?? null,
    raw,
  };
}

function normalizeDeaths(input, names) {
  const list = [];
  const src = Array.isArray(input.deaths) ? input.deaths : Array.isArray(input.corpses) ? input.corpses : Array.isArray(input.corpse) ? [input.corpse] : [];
  for (const raw of src) {
    if (!raw || typeof raw !== 'object') continue;
    if (isOutOfGameDeath(raw)) continue;
    const roomId = raw.roomId != null ? Number(raw.roomId) : raw.deathRoomId != null ? Number(raw.deathRoomId) : null;
    const deadTimeRaw = raw.deadTime != null ? raw.deadTime : raw.deathTime != null ? raw.deathTime : null;
    const deadTimeKnown = raw.deadTimeKnown !== undefined ? Boolean(raw.deadTimeKnown) : deadTimeRaw != null && Number.isFinite(Number(deadTimeRaw));
    const deadTime = deadTimeKnown && deadTimeRaw != null && Number.isFinite(Number(deadTimeRaw)) ? Number(deadTimeRaw) : null;
    const range = Array.isArray(raw.deadTimeRange) && raw.deadTimeRange.length === 2 ? raw.deadTimeRange.map(Number).filter(Number.isFinite) : null;
    const foundTime = raw.foundTime != null && Number.isFinite(Number(raw.foundTime)) ? Number(raw.foundTime) : null;
    const playerId = raw.playerId != null ? Number(raw.playerId) : null;
    list.push({
      playerId: Number.isFinite(playerId) ? playerId : null,
      name: playerId != null ? names[playerId] ?? `玩家${playerId}` : '未知死者',
      roomId: Number.isFinite(roomId) ? roomId : null,
      deadTime,
      deadTimeKnown,
      deadTimeRange: range && range.length === 2 ? [Math.min(...range), Math.max(...range)] : null,
      foundTime,
      foundById: raw.foundById != null ? Number(raw.foundById) : null,
      reported: raw.reported !== undefined ? Boolean(raw.reported) : true,
      reason: raw.reason ?? null,
    });
  }
  return list;
}

function isOutOfGameDeath(raw) {
  return Boolean(raw.meta || raw.outOfGame || raw.godView || raw.serverTruth || ['god', 'meta', 'server-truth'].includes(String(raw.source ?? '').toLowerCase()));
}

// ---------------------------------------------------------------------------
// 证据整合：行踪、角色留痕、不在场声明、指控、角色声称
// ---------------------------------------------------------------------------

function collectEvidence(input, baseCtx) {
  const rejected = [];
  const evidence = [];
  const buckets = [
    ['clues', { type: EVIDENCE_TYPES.CLUE }],
    ['observations', { type: EVIDENCE_TYPES.OBSERVATION }],
    ['statements', { type: EVIDENCE_TYPES.STATEMENT }],
    ['photos', { type: EVIDENCE_TYPES.PHOTO }],
    ['propositions', { type: EVIDENCE_TYPES.PROPOSITION }],
    ['facts', { type: EVIDENCE_TYPES.FACT }],
  ];
  for (const [key, defaults] of buckets) {
    const arr = Array.isArray(input[key]) ? input[key] : [];
    for (const raw of arr) {
      if (!raw || typeof raw !== 'object') {
        rejected.push({ where: key, code: 'INVALID_ITEM', message: '不是对象', item: raw });
        continue;
      }
      // 场外信息优先拒绝（即使它同时缺少字段，也标记为 outOfGame）。
      const metaHit = classifyMeta(raw);
      if (metaHit) {
        rejected.push({ where: key, code: metaHit.code, message: metaHit.message, outOfGame: true, item: raw });
        continue;
      }
      const merged = { ...defaults, ...raw };
      if (key === 'propositions' && merged.type === EVIDENCE_TYPES.PROPOSITION) {
        // 允许 propositions: [{submittedBy, info}] 这种简写
        if (merged.info == null && merged.playerId != null && merged.time != null && merged.roomId != null) {
          merged.info = { playerId: merged.playerId, time: merged.time, roomId: merged.roomId };
        }
      }
      const normalized = normalizeEvidenceList([merged], baseCtx);
      evidence.push(...normalized.evidence);
      for (const r of normalized.rejected) rejected.push({ where: key, ...r });
    }
  }
  if (Array.isArray(input.evidence)) {
    const normalized = normalizeEvidenceList(input.evidence, baseCtx);
    evidence.push(...normalized.evidence);
    for (const r of normalized.rejected) rejected.push({ where: 'evidence', ...r });
  }
  return { evidence, rejected };
}

function classifyMeta(raw) {
  // 复用 evidence.js 的场外判定（避免重复实现）。
  const hit = filterOutOfGame([raw]).rejected[0];
  return hit ? { code: hit.code, message: hit.message } : null;
}

function buildDerived(evidence, rules) {
  const sightings = []; // 人类玩家的行踪
  const roleActs = []; // 角色线索（黑 / 黑幕留痕）
  const alibis = []; // 不在场声明
  const accusations = []; // 指控
  const roleClaims = [];
  const observations = []; // 不以三元组为载体的照片等，供时间线用

  for (const ev of evidence) {
    if (ev.type === EVIDENCE_TYPES.CLUE || ev.type === EVIDENCE_TYPES.OBSERVATION || ev.type === EVIDENCE_TYPES.PROPOSITION) {
      const role = roleClueRole(ev.subjectId);
      const rel = ev.credibility?.score ?? 0.5;
      if (role) {
        roleActs.push({ evidenceId: ev.id, role, time: ev.time, roomId: ev.roomId, reliability: rel, sourceType: ev.type });
      } else if (ev.subjectId != null && ev.time != null && ev.roomId != null) {
        sightings.push({
          evidenceId: ev.id, subjectId: ev.subjectId, time: ev.time, roomId: ev.roomId,
          reliability: rel, sourceType: ev.type, submittedBy: ev.submittedBy ?? null,
        });
      }
    } else if (ev.type === EVIDENCE_TYPES.STATEMENT) {
      const c = ev.claim;
      const rel = ev.credibility?.score ?? 0.3;
      if (!c) continue;
      if (c.type === 'sighting') {
        if (roleClueRole(c.playerId)) {
          roleActs.push({ evidenceId: ev.id, role: roleClueRole(c.playerId), time: c.time, roomId: c.roomId, reliability: rel * 0.5, sourceType: 'statement' });
        } else {
          sightings.push({
            evidenceId: ev.id, subjectId: c.playerId, time: c.time, roomId: c.roomId,
            reliability: rel * 0.6, sourceType: 'statement', submittedBy: null,
          });
        }
      } else if (c.type === 'alibi') {
        alibis.push({ evidenceId: ev.id, playerId: c.playerId, time: c.time, roomId: c.roomId, reliability: rel });
      } else if (c.type === 'accuse') {
        accusations.push({ evidenceId: ev.id, from: ev.speakerId, targetId: c.targetId, role: c.role ?? null, reliability: rel });
      } else if (c.type === 'role') {
        roleClaims.push({ evidenceId: ev.id, speakerId: ev.speakerId, role: c.role });
      }
    } else if (ev.type === EVIDENCE_TYPES.PHOTO) {
      const rel = ev.credibility?.score ?? 0.5;
      if (ev.time != null && ev.roomId != null) {
        // 照片能证明"拍摄者当时在该房间"（前提：非伪造、时间未被归零）。
        sightings.push({
          evidenceId: ev.id, subjectId: ev.ownerId, time: ev.time, roomId: ev.roomId,
          reliability: rel * 0.85, sourceType: 'photo', submittedBy: ev.ownerId,
        });
        for (const sid of ev.shows || []) {
          if (roleClueRole(sid)) continue;
          sightings.push({
            evidenceId: ev.id, subjectId: sid, time: ev.time, roomId: ev.roomId,
            reliability: rel * 0.75, sourceType: 'photo', submittedBy: ev.ownerId,
          });
        }
      } else {
        observations.push(`照片${ev.photoId != null ? ` #${ev.photoId}` : ''}（${ev.source?.name || '玩家' + ev.ownerId}）：拍摄时间未知，不能定位时刻`);
      }
    }
  }
  return { sightings, roleActs, alibis, accusations, roleClaims, observations };
}

// ---------------------------------------------------------------------------
// 矛盾与印证
// ---------------------------------------------------------------------------

function detectContradictions(evidence, derived, deaths, rules, roles) {
  const contradictions = [];
  const items = derived.sightings;
  const bySubject = new Map();
  for (const s of items) {
    if (!bySubject.has(s.subjectId)) bySubject.set(s.subjectId, []);
    bySubject.get(s.subjectId).push(s);
  }
  const add = (c) => {
    contradictions.push({ id: `ct-${contradictions.length + 1}`, ...c });
  };

  // 1) 同一人同一时刻、不同房间
  for (const [subjectId, arr] of bySubject) {
    const list = arr.slice().sort((a, b) => a.time - b.time || a.evidenceId.localeCompare(b.evidenceId));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (b.time - a.time > rules.sameMomentWindow) break;
        if (a.roomId === b.roomId) continue;
        if (a.evidenceId === b.evidenceId) continue;
        if (a.reliability < 0.35 || b.reliability < 0.35) continue;
        // 陈述对陈述的矛盾最弱，避免用低可信发言制造噪声。
        if (a.sourceType === 'statement' && b.sourceType === 'statement') continue;
        const severity = round3(clamp01((a.reliability + b.reliability) / 2));
        add({
          type: 'same-time-different-room',
          subjectId,
          severity,
          evidenceIds: [a.evidenceId, b.evidenceId],
          message: `同一人同一时刻出现在两个房间：${formatGameTime(a.time)} 房间 ${a.roomId}，${formatGameTime(b.time)} 房间 ${b.roomId}（相差 ${Math.abs(b.time - a.time)} 秒）`,
        });
      }
    }
  }

  // 2) 不在场声明被可靠行踪推翻
  for (const alibi of derived.alibis) {
    for (const s of bySubject.get(alibi.playerId) || []) {
      if (s.evidenceId === alibi.evidenceId) continue;
      if (s.roomId === alibi.roomId) continue;
      if (Math.abs(s.time - alibi.time) > rules.alibiWindow) continue;
      if (s.reliability < 0.5) continue;
      const severity = round3(clamp01(s.reliability));
      add({
        type: 'alibi-conflict',
        subjectId: alibi.playerId,
        severity,
        evidenceIds: [alibi.evidenceId, s.evidenceId],
        message: `玩家 ${alibi.playerId} 自称 ${formatGameTime(alibi.time)} 在房间 ${alibi.roomId}，但证据显示其 ${formatGameTime(s.time)} 在房间 ${s.roomId}`,
      });
    }
  }

  // 3) 已公开死亡时间之后仍有行踪/发言
  for (const d of deaths) {
    if (d.playerId == null || !d.deadTimeKnown || d.deadTime == null) continue;
    for (const s of bySubject.get(d.playerId) || []) {
      if (s.time > d.deadTime + rules.deathWindowGrace) {
        add({
          type: 'dead-player-sighting',
          subjectId: d.playerId,
          severity: 0.9,
          evidenceIds: [s.evidenceId],
          message: `玩家 ${d.playerId} 的公开死亡时间为 ${formatGameTime(d.deadTime)}，但 ${formatGameTime(s.time)} 仍有其出现在房间 ${s.roomId} 的信息`,
        });
      }
    }
    for (const ev of evidence) {
      if (ev.type === EVIDENCE_TYPES.STATEMENT && ev.speakerId === d.playerId && ev.time != null && ev.time > d.deadTime + rules.deathWindowGrace) {
        add({
          type: 'dead-player-sighting',
          subjectId: d.playerId,
          severity: 0.8,
          evidenceIds: [ev.id],
          message: `玩家 ${d.playerId} 的公开死亡时间为 ${formatGameTime(d.deadTime)}，但之后仍有其发言记录`,
        });
      }
    }
  }

  // 4) 身份声称与合法已知身份不符（属于私有信息，不用于公开追问）
  for (const rc of derived.roleClaims) {
    const known = roles[rc.speakerId];
    if (known && rc.role && known.role !== rc.role) {
      add({
        type: 'role-claim-mismatch',
        subjectId: rc.speakerId,
        severity: 0.9,
        private: true,
        evidenceIds: [rc.evidenceId],
        message: `玩家 ${rc.speakerId} 声称自己是 ${rc.role}，但己方合法已知其身份为 ${known.role}`,
      });
    }
  }

  // 把矛盾挂回证据
  const byId = new Map(evidence.map((e) => [e.id, e]));
  for (const c of contradictions) {
    for (const id of c.evidenceIds) {
      const ev = byId.get(id);
      if (!ev) continue;
      if (!ev.contradictions) ev.contradictions = [];
      for (const other of c.evidenceIds) if (other !== id && !ev.contradictions.includes(other)) ev.contradictions.push(other);
    }
  }

  // 5) 相互印证：同一人、同一房间、时间相近的不同证据
  for (const [, arr] of bySubject) {
    const list = arr.slice().sort((a, b) => a.time - b.time || a.evidenceId.localeCompare(b.evidenceId));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (b.time - a.time > rules.corroborationWindow) break;
        if (a.roomId !== b.roomId || a.evidenceId === b.evidenceId) continue;
        // 同一提交者的两条命题不算独立印证
        if (a.submittedBy != null && a.submittedBy === b.submittedBy) continue;
        const ea = byId.get(a.evidenceId);
        const eb = byId.get(b.evidenceId);
        if (ea) { if (!ea.corroborations) ea.corroborations = []; if (!ea.corroborations.includes(eb.id)) ea.corroborations.push(eb.id); }
        if (eb) { if (!eb.corroborations) eb.corroborations = []; if (!eb.corroborations.includes(ea.id)) eb.corroborations.push(ea.id); }
      }
    }
  }

  return contradictions;
}

// ---------------------------------------------------------------------------
// 嫌疑人评分
// ---------------------------------------------------------------------------

function scoreSuspects({ players, evidence, derived, deaths, rules, roles, selfId, contradictions }) {
  const W = rules.weights;
  const byEvId = new Map(evidence.map((e) => [e.id, e]));
  const results = [];
  const deathsFor = (p) => deaths.filter((d) => d.roomId != null && d.playerId !== p.playerId);

  for (const p of players) {
    const pid = p.playerId;
    const known = roles[pid];
    const isVictim = deaths.some((d) => d.playerId === pid);
    const killer = { score: 0, evidenceFor: [], evidenceAgainst: [], contradictions: [] };
    const mastermind = { score: 0, evidenceFor: [], evidenceAgainst: [], contradictions: [] };
    const notes = [];
    let excluded = null;

    const addFor = (hyp, weight, evidenceId, reason, kind) => {
      if (weight <= 0) return;
      hyp.evidenceFor.push({ evidenceId: evidenceId ?? null, kind: kind || 'sighting', weight: round3(weight), reason });
    };
    const addAgainst = (hyp, weight, evidenceId, reason, kind) => {
      if (weight <= 0) return;
      hyp.evidenceAgainst.push({ evidenceId: evidenceId ?? null, kind: kind || 'sighting', weight: round3(weight), reason });
    };

    // ---- 硬约束 ----
    if (known && known.role === ROLES.BLACK) {
      killer.score = 1;
      killer.evidenceFor.push({ evidenceId: null, kind: 'known-role', weight: 1, reason: '己方合法已知身份：黑方（例如 S_NOTIFY_BLACK）' });
      mastermind.score = 0;
      notes.push('身份已知：黑方');
    } else if (known && known.role === ROLES.MASTERMIND) {
      mastermind.score = 1;
      mastermind.evidenceFor.push({ evidenceId: null, kind: 'known-role', weight: 1, reason: '己方合法已知身份：黑幕（例如 S_NOTIFY_BLACK 或二次投票规则）' });
      killer.score = 0;
      notes.push('身份已知：黑幕');
    } else if (known && known.role === ROLES.WHITE) {
      killer.score = 0;
      mastermind.score = 0;
      excluded = 'known-white';
      notes.push('身份已知：白方');
    } else {
      // ---- 软证据 ----
      if (isVictim) {
        excluded = 'victim';
        notes.push('已公开死亡，不在存活候选中');
      } else {
        const mySightings = derived.sightings.filter((s) => s.subjectId === pid);
        let sceneAcc = 0;
        let sceneOnlyAcc = 0;
        let roleAcc = 0;
        let mmRoleAcc = 0;
        let exeuntAcc = 0;
        let alibiAcc = 0;
        let mmAlibiAcc = 0;
        let accuseAcc = 0;

        // (a) 尸体现场
        for (const d of deathsFor(p)) {
          let sceneHit = 0;
          let exeuntHit = 0;
          for (const s of mySightings) {
            if (s.roomId !== d.roomId) {
              // 不在场：仅当死亡时间公开且足够接近时才能排除
              if (d.deadTimeKnown && d.deadTime != null && Math.abs(s.time - d.deadTime) <= rules.deathWindowGrace && s.reliability >= 0.6) {
                const w = W.exeunt * s.reliability;
                if (w > exeuntHit) exeuntHit = w;
                addAgainst(killer, w, s.evidenceId, `公开死亡时刻 ${formatGameTime(d.deadTime)} 前后，该玩家被可靠证据定位在房间 ${s.roomId}（非现场 ${d.roomId}）`, 'exeunt');
              }
              continue;
            }
            if (d.deadTimeKnown && d.deadTime != null) {
              if (Math.abs(s.time - d.deadTime) <= rules.deathWindowGrace) {
                const w = W.scene * s.reliability;
                if (w > sceneHit) sceneHit = w;
                addFor(killer, w, s.evidenceId, `出现在死者 ${d.name} 所在的房间 ${d.roomId}，时间 ${formatGameTime(s.time)} 落在公开死亡时刻 ${formatGameTime(d.deadTime)} 的容差内`, 'scene');
              }
            } else {
              // 死亡时间未知：只能弱关联"在尸体房间出现过"
              const w = W.sceneRoomOnly * s.reliability;
              if (w > sceneOnlyAcc) { sceneOnlyAcc = w; addFor(killer, w, s.evidenceId, `出现在死者 ${d.name} 所在房间 ${d.roomId}（${formatGameTime(s.time)}）；死亡时间未公开，只能弱关联`, 'scene-room-only'); }
            }
          }
          sceneAcc = Math.max(sceneAcc, Math.min(sceneHit, W.capScene * 0.6));
          exeuntAcc = Math.max(exeuntAcc, exeuntHit);
        }

        // (b) 角色留痕（66613=黑，11037/11038=黑幕）
        for (const act of derived.roleActs) {
          for (const s of mySightings) {
            if (s.roomId !== act.roomId) continue;
            if (Math.abs(s.time - act.time) > rules.roleActWindow) continue;
            const w = W.roleAct * s.reliability * (0.85 + 0.15 * act.reliability);
            if (act.role === ROLES.BLACK) {
              if (roleAcc + w > W.capRoleAct + 0.001) continue;
              roleAcc += w;
              addFor(killer, w, s.evidenceId, `角色线索显示「黑」在 ${formatGameTime(act.time)} 出现在房间 ${act.roomId}；该玩家 ${formatGameTime(s.time)} 也在同一房间（证据 ${s.evidenceId}）`, 'role-act');
            } else if (act.role === ROLES.MASTERMIND) {
              if (mmRoleAcc + w > W.capRoleAct + 0.001) continue;
              mmRoleAcc += w;
              const mmFactor = 1;
              addFor(mastermind, w * mmFactor, s.evidenceId, `角色线索显示「黑幕」在 ${formatGameTime(act.time)} 在房间 ${act.roomId} 留下痕迹；该玩家 ${formatGameTime(s.time)} 也在同一房间（证据 ${s.evidenceId}）`, 'role-act');
            }
          }
        }

        // (c) 不在场声明被推翻
        for (const c of contradictions) {
          if (c.type !== 'alibi-conflict' || c.subjectId !== pid) continue;
          const w = W.alibiBroken * c.severity;
          if (alibiAcc + w > W.capAlibi + 0.001) continue;
          alibiAcc += w;
          addFor(killer, w, c.evidenceIds[0], `自己的不在场声明被可靠行踪推翻：${c.message}`, 'alibi-conflict');
          const wm = w * W.mastermindAlibiFactor;
          if (mmAlibiAcc + wm <= W.capAlibi + 0.001) {
            mmAlibiAcc += wm;
            addFor(mastermind, wm, c.evidenceIds[0], `发言与可靠行踪矛盾（黑幕假设下的弱信号）：${c.message}`, 'alibi-conflict');
          }
        }

        // (d) 被他人指控（发言可信度加权，权重很低）
        for (const a of derived.accusations) {
          if (a.targetId !== pid) continue;
          if (a.from === pid) continue;
          const w = W.accuse * clamp01(a.reliability);
          if (accuseAcc + w > W.capAccuse + 0.001) continue;
          accuseAcc += w;
          const ev = byEvId.get(a.evidenceId);
          addFor(killer, w, a.evidenceId, `被玩家 ${a.from} 在发言中指控${a.role ? `（声称是 ${a.role}）` : ''}：${ev?.text ? `「${ev.text.slice(0, 40)}」` : ''}`, 'accusation');
          addFor(mastermind, w * 0.5, a.evidenceId, `被玩家 ${a.from} 在发言中指控（黑幕假设，弱信号）`, 'accusation');
        }

        // 汇总
        const kRaw = W.prior + sceneAcc + sceneOnlyAcc + roleAcc + alibiAcc + accuseAcc - exeuntAcc;
        // 黑幕假设：不出现在凶案现场也能解释（黑幕不亲手杀人），现场权重打折
        const mRaw = W.prior + (sceneAcc + sceneOnlyAcc) * W.mastermindSceneFactor + mmRoleAcc + mmAlibiAcc + accuseAcc * 0.5;
        killer.score = round3(clamp01(kRaw));
        mastermind.score = round3(clamp01(mRaw));
        if (killer.score <= W.prior + 0.001 && mastermind.score <= W.prior + 0.001) notes.push('没有指向该玩家的有效证据');
      }
    }

    for (const c of contradictions) {
      if (c.subjectId === pid) {
        (c.type === 'role-claim-mismatch' ? mastermind : killer).contradictions.push(c.id);
        mastermind.contradictions.push(c.id);
      }
    }

    const combined = Math.max(killer.score, mastermind.score);
    results.push({
      playerId: pid,
      name: p.name,
      alive: p.alive,
      isSelf: pid === selfId,
      votable: p.alive && !p.isSpectator && !p.isDummy,
      excluded,
      notes,
      killer: {
        score: killer.score,
        level: levelOf(killer.score),
        evidenceFor: killer.evidenceFor,
        evidenceAgainst: killer.evidenceAgainst,
        contradictions: killer.contradictions,
      },
      mastermind: {
        score: mastermind.score,
        level: levelOf(mastermind.score),
        evidenceFor: mastermind.evidenceFor,
        evidenceAgainst: mastermind.evidenceAgainst,
        contradictions: mastermind.contradictions,
      },
      combined,
    });
  }

  results.sort((a, b) => b.combined - a.combined || b.killer.score - a.killer.score || a.playerId - b.playerId);
  results.forEach((r, i) => { r.rank = i + 1; });
  return results;
}

// ---------------------------------------------------------------------------
// 投票建议
// ---------------------------------------------------------------------------

function buildPlayers(input, selfId, names, evidence) {
  const map = new Map();
  const arr = Array.isArray(input.players) ? input.players : [];
  arr.forEach((raw, idx) => {
    const p = normalizePlayer(raw, idx);
    if (p) map.set(p.playerId, p);
  });
  if (selfId != null && !map.has(selfId)) {
    map.set(selfId, { playerId: selfId, name: names[selfId] || `玩家${selfId}`, alive: true, isSelf: true, isSpectator: false, isDummy: false });
  }
  // 从证据里出现但名单里没有的玩家：补进来，存活状态未知（不参与投票，只展示）。
  const seen = new Set();
  for (const ev of evidence) {
    for (const id of [ev.subjectId, ev.speakerId, ev.ownerId, ev.submittedBy, ev.shows]) {
      if (Array.isArray(id)) id.forEach((x) => seen.add(Number(x)));
      else if (id != null) seen.add(Number(id));
    }
  }
  for (const id of seen) {
    if (!Number.isFinite(id) || map.has(id) || roleClueRole(id)) continue;
    map.set(id, { playerId: id, name: names[id] || `玩家${id}`, alive: true, isSelf: id === selfId, isSpectator: false, isDummy: false, inferredFromEvidence: true });
  }
  for (const p of map.values()) if (p.playerId === selfId) p.isSelf = true;
  return [...map.values()].sort((a, b) => a.playerId - b.playerId);
}

function voteTally(votes, roundIndex) {
  const lastByVoter = new Map();
  const list = Array.isArray(votes) ? votes : [];
  list.forEach((v, i) => {
    if (!v || typeof v !== 'object') return;
    if (isOutOfGameVote(v)) return;
    const r = v.round != null ? Number(v.round) : 1;
    if (r !== roundIndex) return;
    const voter = Number(v.voterId ?? v.playerId ?? v.from);
    const target = v.targetId !== undefined ? Number(v.targetId) : v.target !== undefined ? Number(v.target) : -1;
    if (!Number.isFinite(voter)) return;
    lastByVoter.set(voter, { voterId: voter, targetId: Number.isFinite(target) ? target : -1, at: v.at ?? v.time ?? i });
  });
  const counts = new Map();
  for (const v of lastByVoter.values()) {
    if (v.targetId < 0) continue;
    counts.set(v.targetId, (counts.get(v.targetId) || 0) + 1);
  }
  const tallies = [...counts.entries()].map(([playerId, votes]) => ({ playerId, votes })).sort((a, b) => b.votes - a.votes || a.playerId - b.playerId);
  return { tallies, ballots: [...lastByVoter.values()] };
}

function isOutOfGameVote(v) {
  return Boolean(v.meta || v.outOfGame || v.godView || v.serverTruth || ['god', 'meta', 'server-truth'].includes(String(v.channel ?? '').toLowerCase()));
}

function isTeamRole(role) {
  return role === ROLES.BLACK || role === ROLES.MASTERMIND;
}

function describeEvidenceBrief(s, names) {
  return formatProposition({ playerId: s.subjectId, time: s.time, roomId: s.roomId }, names);
}

/**
 * 白方某一轮的投票建议（纯函数）。
 * state: { round, suspects, roles, players, selfId, rules, votes, names, inferredMastermindId, publicVotes? }
 */
function computeWhiteVote({ round, suspects, roles, players, selfId, rules, votes, names, inferredMastermindId }) {
  const cfg = rules;
  const byId = new Map(suspects.map((s) => [s.playerId, s]));
  const playerById = new Map(players.map((p) => [p.playerId, p]));
  const knownBlackId = findKnown(roles, ROLES.BLACK);
  const knownMastermindId = findKnown(roles, ROLES.MASTERMIND) ?? inferredMastermindId ?? null;

  // 第二轮（或预览第二轮）黑幕不可投
  const barMastermind = round >= 2 && cfg.secondVote && !cfg.mastermindVotableInSecondRound;

  const isVotable = (s) => {
    if (!s) return false;
    if (s.playerId === selfId) return false;
    if (s.isSelf) return false;
    if (s.excluded === 'known-white' || s.excluded === 'victim') return false;
    const p = playerById.get(s.playerId);
    if (!p || p.alive === false || p.isSpectator || p.isDummy) return false;
    if (barMastermind && s.playerId === knownMastermindId) return false;
    if (barMastermind && s.mastermind.score >= cfg.confidenceThreshold && s.playerId !== knownBlackId) return false;
    const r = roles[s.playerId]?.role;
    if (r === ROLES.WHITE) return false;
    if (barMastermind && r === ROLES.MASTERMIND) return false;
    return true;
  };
  const cands = suspects.filter(isVotable);
  if (cands.length === 0) {
    return {
      round, targetId: null, targetName: null, basis: 'none', reason: '没有可投的候选（候选人均已排除或不可投）',
      confidence: 0, confidenceLabel: 'none', alternatives: [], consensus: null, cautions: ['无有效目标时不投票等于弃权，实战中请核对队友/名单'],
    };
  }
  const killerRank = [...cands].sort((a, b) => b.killer.score - a.killer.score || b.combined - a.combined || a.playerId - b.playerId);
  const mmRank = [...cands].sort((a, b) => b.mastermind.score - a.mastermind.score || a.playerId - b.playerId);
  const combinedRank = [...cands].sort((a, b) => b.combined - a.combined || b.killer.score - a.killer.score || a.playerId - b.playerId);
  const topK = killerRank[0];
  const topM = mmRank[0];
  const topC = combinedRank[0];
  const K = topK.killer.score;
  const M = topM.mastermind.score;
  const kConf = K >= cfg.confidenceThreshold;
  const mConf = M >= cfg.confidenceThreshold;
  const cautions = [];
  let target = null;
  let basis = 'killer';
  let reason = '';
  let conf = 0;

  const pickKiller = (why) => { target = topK; basis = 'killer'; reason = why; };
  const pickMastermind = (why, b = 'mastermind') => { target = topM; basis = b; reason = why; };

  if (round >= 2 || barMastermind) {
    // 第二轮：黑幕已出局/不可投，只能从剩下的玩家里找黑方。
    if (knownBlackId != null && byId.has(knownBlackId) && isVotable(byId.get(knownBlackId))) {
      target = byId.get(knownBlackId); basis = 'killer'; reason = '已知黑方身份，直接归票黑方（投出黑方即白方胜利）';
    } else if (kConf) {
      pickKiller(`第二轮：黑幕已出局/不可投，黑方嫌疑最高的是 ${topK.name}（黑方嫌疑 ${K.toFixed(2)}）；投出黑方即白方胜利`);
    } else {
      pickKiller(`第二轮：黑幕不可投；证据仍不足，投当前黑方嫌疑最高的 ${topK.name}（${K.toFixed(2)}）。不投或平票等于黑方获胜`);
      cautions.push('第二轮证据不足时也要投出最高嫌疑者：无人投票或最高票并列都不处刑，黑方直接获胜');
    }
    conf = computeVoteConfidence(topK.killer.score, killerRank[1]?.killer.score ?? 0, 0.55);
  } else {
    // 第一轮（或原版单轮）
    if (cfg.secondVote && cfg.whiteVoteOrder === 'mastermind-first' && mConf) {
      // 双黑都确认（或只高置信确认黑幕）且配置为先黑幕后黑：先投黑幕触发二次投票，第二轮预案归票黑方。
      pickMastermind(
        `已高置信锁定黑幕 ${topM.name}（黑幕嫌疑 ${M.toFixed(2)}）；按 whiteVoteOrder=mastermind-first，先投黑幕触发二次投票，黑幕不可投，第二轮再归票黑方 ${kConf ? topK.name : '最高嫌疑者'}`,
        'mastermind-trigger-second-vote',
      );
      conf = computeVoteConfidence(topM.mastermind.score, mmRank[1]?.mastermind.score ?? 0, 0.55);
      if (kConf) cautions.push(`若只想一轮定胜负，可直接投黑方 ${topK.name}（whiteVoteOrder=black-first）`);
    } else if (knownBlackId != null && byId.has(knownBlackId) && isVotable(byId.get(knownBlackId))) {
      target = byId.get(knownBlackId); basis = 'killer'; reason = '已知黑方身份，直接投黑方：投出黑方即白方胜利' + (cfg.blackCatchExecutesMastermind ? '（黑幕存活时会一并处刑）' : '');
      conf = 1;
    } else if (kConf) {
      pickKiller(`黑方嫌疑最高：${topK.name}（黑方嫌疑 ${K.toFixed(2)}）。投出黑方白方即胜` + (cfg.blackCatchExecutesMastermind ? '，黑幕存活也会一并处刑' : ''));
      conf = computeVoteConfidence(K, killerRank[1]?.killer.score ?? 0, 0.55);
    } else if (cfg.secondVote && mConf) {
      pickMastermind(
        `黑方证据不足，但黑幕嫌疑最高：${topM.name}（黑幕嫌疑 ${M.toFixed(2)}）。投黑幕会触发二次投票（不结算、黑幕不可投），可在第二轮继续归票黑方；第二轮目标：${topK.name}`,
        'mastermind-trigger-second-vote',
      );
      conf = computeVoteConfidence(M, mmRank[1]?.mastermind.score ?? 0, 0.5);
    } else if (!cfg.secondVote && cfg.mastermindVoteLoss && mConf) {
      pickMastermind(
        `黑方证据不足；黑幕嫌疑最高：${topM.name}（${M.toFixed(2)}）。未启用二次投票时投出黑幕不改变黑方胜局，但 MastermindVoteLoss 开启时黑幕会被判负（${'是'}）`,
      );
      conf = computeVoteConfidence(M, mmRank[1]?.mastermind.score ?? 0, 0.5);
    } else {
      // 证据不足：按综合嫌疑投最高者（一定要投，不投等于黑胜）。
      // 但若黑幕被投出既不判负（MastermindVoteLoss=false）也不触发二次投票，投黑幕没有任何收益 → 仍投黑方嫌疑最高者。
      const bestK = topK.killer.score;
      const bestM = topM.mastermind.score;
      const mastermindVoteUseful = cfg.secondVote === true || cfg.mastermindVoteLoss === true;
      if (bestM > bestK && mastermindVoteUseful) {
        pickMastermind(`证据不足，暂按综合嫌疑最高的 ${topM.name}（黑幕嫌疑 ${M.toFixed(2)}）投票；请继续用追问核对时间线`, 'mastermind-weak');
      } else {
        pickKiller(`证据不足，暂投综合嫌疑最高的 ${topK.name}（黑方嫌疑 ${K.toFixed(2)}）；请继续用追问核对时间线`);
      }
      conf = computeVoteConfidence(topC.combined, combinedRank[1]?.combined ?? 0, 0.35);
      cautions.push('当前证据偏弱：建议先用追问核对，不要过早锁定；投票前复核是否有新公开的照片/命题');
      if (cfg.secondVote && !mConf && !kConf) cautions.push('若始终无法锁定黑方而黑幕嫌疑更高，投黑幕可触发二次投票争取再投一轮');
    }
  }

  // 与公开票型对照：避免分票 / 平票
  const tallyInfo = voteTally(votes, round);
  let consensus = null;
  if (cfg.followConsensus && tallyInfo.tallies.length > 0 && target) {
    const leader = tallyInfo.tallies[0];
    if (leader.playerId !== target.playerId) {
      const leaderSuspect = byId.get(leader.playerId);
      const leaderOk = leaderSuspect && isVotable(leaderSuspect) && leader.votes >= 2
        && (leaderSuspect.combined >= cfg.suspicionThreshold || (barMastermind && leaderSuspect.killer.score >= cfg.suspicionThreshold * 0.5));
      const ourVotes = tallyInfo.tallies.find((t) => t.playerId === target.playerId)?.votes ?? 0;
      const shouldJoin = leaderOk && ourVotes === 0 && (conf < 0.6 || K < 0.55);
      consensus = {
        leaderId: leader.playerId,
        leaderName: names[leader.playerId] || `玩家${leader.playerId}`,
        leaderVotes: leader.votes,
        ourTargetVotes: ourVotes,
        shouldJoin,
        reason: shouldJoin
          ? `公开票型中 ${leader.votes} 票已集中在 ${names[leader.playerId] || '玩家' + leader.playerId}，而你倾向的 ${target.name} 目前 0 票且证据不构成强锁定；为避免分票/并列，可考虑跟票领先者`
          : `公开票型领先者 ${names[leader.playerId] || '玩家' + leader.playerId}（${leader.votes} 票）与你的判断不同；若你没有更强证据，请在投票截止前与多数合票，避免最高票并列导致无人处刑`,
      };
      if (consensus.shouldJoin) cautions.push(consensus.reason);
    } else if (leader.playerId === target.playerId) {
      consensus = {
        leaderId: leader.playerId, leaderName: target.name, leaderVotes: leader.votes, ourTargetVotes: leader.votes, shouldJoin: true,
        reason: `你的目标 ${target.name} 已经是公开票型领先者（${leader.votes} 票）`,
      };
    }
  } else if (cfg.followConsensus && tallyInfo.tallies.length > 0 && !target) {
    const leader = tallyInfo.tallies[0];
    consensus = { leaderId: leader.playerId, leaderName: names[leader.playerId] || `玩家${leader.playerId}`, leaderVotes: leader.votes, shouldJoin: false, reason: '你当前没有可投目标，可考虑跟随领先者' };
  }

  const alternatives = combinedRank.slice(0, 4).map((s) => ({
    playerId: s.playerId, name: s.name, combined: s.combined, killerScore: s.killer.score, mastermindScore: s.mastermind.score,
    roleBasis: s.killer.score >= s.mastermind.score ? 'killer' : 'mastermind',
  }));

  return {
    round,
    targetId: target.playerId,
    targetName: target.name,
    basis,
    reason,
    confidence: round3(conf),
    confidenceLabel: conf >= 0.7 ? 'high' : conf >= 0.45 ? 'medium' : 'low',
    alternatives,
    consensus,
    cautions,
    tallies: tallyInfo.tallies,
  };
}

function computeVoteConfidence(topScore, secondScore, floor) {
  const gap = Math.max(0, topScore - secondScore);
  const raw = topScore * 0.7 + gap * 0.6;
  return round3(clamp01(Math.max(raw, Math.min(floor, topScore))));
}

function findKnown(roles, role) {
  for (const [pid, info] of Object.entries(roles || {})) {
    if (info && info.role === role) return Number(pid);
  }
  return null;
}

/**
 * 黑方阵营（黑 + 黑幕）的投票协作 / 顺投计划。
 */
function computeBlackTeamVote({ round, self, roles, suspects, players, rules, names, inferredMastermindId }) {
  const cfg = rules;
  const selfRole = self.role;
  const selfId = self.playerId;
  const partnerRole = selfRole === ROLES.BLACK ? ROLES.MASTERMIND : ROLES.BLACK;
  const partnerId = findKnown(roles, partnerRole);
  const doubleBlack = partnerId != null && partnerId !== selfId;
  const barMastermind = round >= 2 && cfg.secondVote && !cfg.mastermindVotableInSecondRound;
  const knownMastermindId = selfRole === ROLES.MASTERMIND ? selfId : partnerId ?? inferredMastermindId ?? null;
  const knownBlackId = selfRole === ROLES.BLACK ? selfId : partnerId;
  const playerById = new Map(players.map((p) => [p.playerId, p]));

  // 找替罪羊：不在黑方阵营、存活、可投、公开嫌疑最高的玩家（白方会优先投的人）。
  const scapegoats = suspects.filter((s) => {
    if (s.playerId === selfId || s.playerId === partnerId) return false;
    if (s.playerId === knownBlackId || s.playerId === knownMastermindId) return false;
    const r = roles[s.playerId]?.role;
    if (isTeamRole(r)) return false;
    const p = playerById.get(s.playerId);
    if (!p || !p.alive || p.isSpectator || p.isDummy) return false;
    if (barMastermind && s.playerId === knownMastermindId) return false;
    if (s.excluded === 'victim') return false;
    return true;
  }).sort((a, b) => b.combined - a.combined || a.playerId - b.playerId);
  const scapegoat = scapegoats[0] || null;

  // 顺投顺序
  let order = [];
  if (doubleBlack) {
    if (cfg.blackTeamVoteOrder === 'none') order = [];
    else if (cfg.blackTeamVoteOrder === 'black-first') order = ['black', 'mastermind'];
    else order = ['mastermind', 'black'];
  } else {
    order = [selfRole === ROLES.MASTERMIND ? 'mastermind' : 'black'];
  }
  const idOfRole = (role) => (role === ROLES.BLACK ? knownBlackId : knownMastermindId);
  const sequence = [];
  if (scapegoat) {
    order.forEach((role, i) => {
      const pid = idOfRole(role);
      sequence.push({
        step: i + 1,
        role,
        playerId: pid,
        targetId: scapegoat.playerId,
        targetName: scapegoat.name,
        note: i === 0
          ? (doubleBlack && cfg.blackTeamFollow ? `先投 ${scapegoat.name}；同队跟投同一目标` : `投 ${scapegoat.name}（避免分票）`)
          : (cfg.blackTeamFollow ? `跟投 ${scapegoat.name}（顺投：与先投者同目标，保持同队票型一致）` : `自行投 ${scapegoat.name}`),
      });
    });
  }

  // 自己这一轮该怎么做
  const myStep = sequence.find((s) => s.role === selfRole) || null;
  let selfInstruction;
  if (!scapegoat) {
    selfInstruction = '没有可推的替罪羊（没有其他可投的白方候选），本建议不提供目标';
  } else if (!doubleBlack) {
    selfInstruction = `投 ${scapegoat.name}（玩家 ${scapegoat.playerId}）：这是当前公开嫌疑最高的非黑方玩家`;
  } else if (order.length === 0) {
    selfInstruction = `与队友各自投 ${scapegoat.name}（玩家 ${scapegoat.playerId}），不要投到黑方阵营`;
  } else {
    const firstRole = order[0];
    const firstId = idOfRole(firstRole);
    const firstPid = firstId != null ? firstId : '（未知）';
    if (selfRole === firstRole) {
      selfInstruction = `你先投 ${scapegoat.name}（玩家 ${scapegoat.playerId}）；` + (cfg.blackTeamFollow ? `另一名同队玩家会跟投同一目标` : '另一名同队玩家自行出票');
    } else if (cfg.blackTeamFollow) {
      selfInstruction = `等 ${firstRole === 'mastermind' ? '黑幕' : '黑方'}（玩家 ${firstPid}）先投后，跟投同一目标 ${scapegoat.name}（玩家 ${scapegoat.playerId}）；若其未投或投了别人，仍投 ${scapegoat.name}`;
    } else {
      selfInstruction = `投 ${scapegoat.name}（玩家 ${scapegoat.playerId}）；不与队友的目标绑定（blackTeamFollow=false）`;
    }
  }

  const cautions = [];
  if (barMastermind) cautions.push('第二轮：黑幕不可被投；黑幕的票仍可投出，但不计入"全部已投"的完成条件');
  if (doubleBlack && cfg.blackTeamFollow) cautions.push(`黑幕存活时黑与黑幕通过 S_NOTIFY_BLACK 互知；若黑幕已死，黑方不会再收到队友通知，请勿假设同伴身份`);
  if (scapegoat && scapegoat.combined >= cfg.confidenceThreshold) cautions.push(`注意：${scapegoat.name} 当前反而是公开证据里嫌疑最高的对象，推他容易成功，但也可能被对方用时间线翻盘`);
  if (cfg.blackTeamVoteOrder === 'none' && doubleBlack) cautions.push('blackTeamVoteOrder=none：同队不合票，分票可能让白方集中归票；仅在你确定要各自伪装时使用');
  if (ruleRequiresBlackFollowNote(cfg) && doubleBlack && !cfg.blackTeamFollow) cautions.push('blackTeamFollow=false 与默认顺投口径不同，请确认本局规则');

  return {
    selfRole,
    doubleBlack,
    partner: partnerId != null ? { playerId: partnerId, role: partnerRole, name: names[partnerId] || `玩家${partnerId}` } : null,
    order,
    follow: cfg.blackTeamFollow,
    targetId: scapegoat ? scapegoat.playerId : null,
    targetName: scapegoat ? scapegoat.name : null,
    selfInstruction,
    sequence,
    scapegoats: scapegoats.slice(0, 4).map((s) => ({ playerId: s.playerId, name: s.name, combined: s.combined, killerScore: s.killer.score, mastermindScore: s.mastermind.score })),
    cautions,
  };
}

function ruleRequiresBlackFollowNote(cfg) {
  return cfg.blackTeamVoteOrder !== 'none';
}

// ---------------------------------------------------------------------------
// 追问、发言、命题、照片建议
// ---------------------------------------------------------------------------

function buildQuestions({ suspects, derived, evidence, deaths, contradictions, self, roles, rules, names, players, sightings }) {
  const qs = [];
  const byId = new Map(suspects.map((s) => [s.playerId, s]));
  const evById = new Map(evidence.map((e) => [e.id, e]));
  const knownWhiteIds = new Set(Object.entries(roles).filter(([, v]) => v.role === ROLES.WHITE).map(([k]) => Number(k)));
  const skipIds = new Set([self.playerId, ...knownWhiteIds]);
  if (isTeamRole(self.role)) {
    for (const [pid, info] of Object.entries(roles)) if (isTeamRole(info.role)) skipIds.add(Number(pid));
  }
  const pushQ = (q) => {
    if (q.targetId != null && skipIds.has(q.targetId)) return;
    if (qs.some((x) => x.text === q.text)) return;
    qs.push({ id: `q-${qs.length + 1}`, ...q });
  };

  // 1) 不在场声明被推翻：优先追问
  for (const c of contradictions) {
    if (c.type !== 'alibi-conflict') continue;
    const pid = c.subjectId;
    if (skipIds.has(pid)) continue;
    const [alibiEvId, sightEvId] = c.evidenceIds;
    const alibiEv = evById.get(alibiEvId);
    const sightEv = evById.get(sightEvId);
    const a = derived.alibis.find((x) => x.evidenceId === alibiEvId);
    const s = derived.sightings.find((x) => x.evidenceId === sightEvId);
    if (!a || !s) continue;
    pushQ({
      targetId: pid,
      kind: 'contradiction',
      priority: 100 + c.severity * 10,
      text: `玩家 ${names[pid] || pid}，你说 ${formatGameTime(a.time)} 在房间 ${a.roomId}，但${describeSourceShort(s)}显示你 ${formatGameTime(s.time)} 在房间 ${s.roomId}。你能解释一下这个时间差吗？`,
      reason: c.message,
      evidenceIds: c.evidenceIds,
    });
  }
  // 2) 同一时刻不同房间
  for (const c of contradictions) {
    if (c.type !== 'same-time-different-room') continue;
    const pid = c.subjectId;
    if (skipIds.has(pid)) continue;
    const [ea, eb] = c.evidenceIds.map((id) => evById.get(id));
    const sa = derived.sightings.find((x) => x.evidenceId === c.evidenceIds[0]);
    const sb = derived.sightings.find((x) => x.evidenceId === c.evidenceIds[1]);
    if (!sa || !sb) continue;
    pushQ({
      targetId: pid,
      kind: 'timeline',
      priority: 90 + c.severity * 10,
      text: `关于玩家 ${names[pid] || pid}：有两条记录互相矛盾（${formatGameTime(sa.time)} 在房间 ${sa.roomId} vs ${formatGameTime(sb.time)} 在房间 ${sb.roomId}）。哪一条是真的？另一条是谁提供的？`,
      reason: c.message,
      evidenceIds: c.evidenceIds,
    });
  }
  // 3) 没有不在场证明、但有现场/角色留痕关联的嫌疑人
  for (const s of suspects) {
    if (skipIds.has(s.playerId) || s.excluded === 'victim' || s.excluded === 'known-white') continue;
    if (s.killer.score >= rules.suspicionThreshold || s.mastermind.score >= rules.suspicionThreshold) {
      const top = s.killer.score >= s.mastermind.score ? s.killer : s.mastermind;
      const keyEv = top.evidenceFor.find((e) => e.evidenceId);
      const death = deaths[0];
      const when = death && death.deadTimeKnown && death.deadTime != null ? formatGameTime(death.deadTime) : (death?.foundTime != null ? `${formatGameTime(death.foundTime)}（发现时间）` : '案发前后');
      pushQ({
        targetId: s.playerId,
        kind: 'alibi',
        priority: 60 + s.combined * 20,
        text: `玩家 ${names[s.playerId] || s.playerId}，${when} 你在哪个房间？有没有人能证明？`,
        reason: keyEv ? keyEv.reason : `嫌疑分 ${s.combined.toFixed(2)}，需要本人说明行踪`,
        evidenceIds: keyEv?.evidenceId ? [keyEv.evidenceId] : [],
      });
    }
  }
  // 4) 照片拍摄时间未知：追问拍摄时间
  for (const ev of evidence) {
    if (ev.type !== EVIDENCE_TYPES.PHOTO) continue;
    if (ev.time != null) continue;
    if (skipIds.has(ev.ownerId)) continue;
    pushQ({
      targetId: ev.ownerId,
      kind: 'photo',
      priority: 50,
      text: `玩家 ${names[ev.ownerId] || ev.ownerId}，你提交的那张照片是什么时候、在哪个房间拍的？`,
      reason: '照片的拍摄时间未知（RecordTime 为 0 或未提供），无法用于定位时刻',
      evidenceIds: [ev.id],
    });
  }
  // 5) 通用问题（面向所有人）
  pushQ({
    targetId: null,
    kind: 'general',
    priority: 30,
    text: deaths.length > 0
      ? `有人看到 ${deaths.map((d) => d.name).join('、')} 最后出现在哪个房间、和谁在一起吗？谁发现尸体的？`
      : '有人看到可疑人员或武器出现的位置吗？请报一下时间和房间。',
    reason: '公开征集时间线信息',
    evidenceIds: [],
  });
  if (deaths.some((d) => !d.deadTimeKnown)) {
    pushQ({ targetId: null, kind: 'general', priority: 25, text: '有人知道死者的死亡时间（或最后见到他的时间）吗？', reason: '死亡时间未公开，需要缩小推断窗口', evidenceIds: [] });
  }

  const asked = new Set();
  for (const r of sightings) {
    const id = Number(r?.playerId);
    if (!r?.trailing || !byId.get(id)?.alive || asked.has(id)) continue;
    asked.add(id);
    pushQ({ targetId: id, kind: 'movement', priority: 42, evidenceIds: [], witnessId: r.id,
      text: `${whenSeen(r)}我看到你在我身后走了一段。你当时要去哪里？`,
      reason: '同向移动可能只是顺路，需核对目的地' });
  }
  qs.sort((a, b) => b.priority - a.priority || a.text.localeCompare(b.text));
  return qs.slice(0, 10).map((q, i) => ({ ...q, id: `q-${i + 1}`, targetName: q.targetId != null ? names[q.targetId] || `玩家${q.targetId}` : null, priority: round3(q.priority) }));
}

function describeSourceShort(s) {
  switch (s.sourceType) {
    case 'clue': return '线索';
    case 'proposition': return '公开命题';
    case 'photo': return '照片';
    case 'statement': return '他人发言';
    default: return '证据';
  }
}

function buildActionSuggestions({ input, self, roles, rules, suspects, contradictions, derived, evidence, names, deaths, inferredMastermindId }) {
  const selfId = self.playerId;
  const selfRole = self.role;
  const caps = roleCapabilities(selfRole);
  const ownClueKeys = evidence
    .filter((e) => e.type === EVIDENCE_TYPES.CLUE && (e.source?.self || (e.info && e.info.playerId != null && e.raw?.ownerId === selfId)))
    .map((e) => clueKey(e.info || { playerId: e.subjectId, time: e.time, roomId: e.roomId }));
  // 自己持有的全部线索键（用于合法性校验）：自己获得的线索 + 自己提交过的命题
  const byPlayerClues = { [selfId]: ownClueKeys };
  const actionEv = []; // 复用校验需要完整 evidence + 规则
  const topKiller = [...suspects].filter((s) => s.playerId !== selfId && s.excluded !== 'victim' && s.excluded !== 'known-white').sort((a, b) => b.killer.score - a.killer.score || a.playerId - b.playerId)[0] || null;
  const topMM = [...suspects].filter((s) => s.playerId !== selfId && s.excluded !== 'victim' && s.excluded !== 'known-white').sort((a, b) => b.mastermind.score - a.mastermind.score || a.playerId - b.playerId)[0] || null;
  const knownBlackId = findKnown(roles, ROLES.BLACK);
  const knownMMId = findKnown(roles, ROLES.MASTERMIND) ?? inferredMastermindId ?? null;
  const partnerId = selfRole === ROLES.BLACK ? knownMMId : selfRole === ROLES.MASTERMIND ? knownBlackId : null;
  const whiteTargets = suspects.filter((s) => s.playerId !== selfId && s.playerId !== partnerId && !isTeamRole(roles[s.playerId]?.role) && s.excluded !== 'victim' && !deaths.some((d) => d.playerId === s.playerId));
  const scapegoat = whiteTargets.sort((a, b) => b.combined - a.combined || a.playerId - b.playerId)[0] || null;
  const primaryTarget = topKiller && topKiller.killer.score >= (topMM?.mastermind.score ?? 0) ? topKiller : topMM || topKiller;

  // ---- 发言建议 ----
  let statement;
  if (selfRole === ROLES.WHITE) {
    const facts = [];
    for (const c of contradictions.slice(0, 2)) facts.push(c.message);
    if (primaryTarget && primaryTarget.combined >= rules.suspicionThreshold) {
      const why = (primaryTarget.killer.evidenceFor.find((e) => e.weight > 0) || primaryTarget.mastermind.evidenceFor.find((e) => e.weight > 0));
      statement = {
        kind: 'accuse',
        text: `我先对一下时间线：${facts.length ? facts.join('；') + '。' : ''}结合现有线索，${primaryTarget.name} 的嫌疑最大${why ? `（${why.reason}）` : ''}。我这一轮先投 ${primaryTarget.name}，如果谁有能推翻的证据请现在说。`,
        points: facts,
        targetId: primaryTarget.playerId,
      };
    } else {
      statement = {
        kind: 'ask',
        text: `我这边还没有锁定黑方。先对时间线：${facts.length ? facts.join('；') + '。' : '目前公开证据不足。'}我建议先把 ${topKiller ? topKiller.name : '嫌疑人'} 的行踪问清楚，有线索的请公开。`,
        points: facts,
        targetId: null,
      };
    }
  } else {
    // 黑方 / 黑幕：把怀疑引向替罪羊，避免暴露队友
    const sg = scapegoat || primaryTarget;
    const reasonBits = sg ? (sg.killer.evidenceFor.find((e) => e.evidenceId) || sg.mastermind.evidenceFor.find((e) => e.evidenceId)) : null;
    statement = {
      kind: 'deflect',
      text: sg
        ? `我整理了一下公开信息：${reasonBits ? reasonBits.reason + '。' : ''}${sg.name} 的嫌疑最大，我这一轮投 ${sg.name}。`
        : '我先看看大家的意见，暂时没有更多线索。',
      points: reasonBits ? [reasonBits.reason] : [],
      targetId: sg ? sg.playerId : null,
      teammateNote: partnerId != null ? `不要点名或投票给队友（玩家 ${partnerId}），除非要演戏且事先约定` : null,
    };
  }

  // ---- 命题建议 ----
  let proposition;
  const ownCandidateInfo = pickOwnPropositionCandidate({ input, selfId, evidence, rules });
  const canForge = caps.canForgeProposition;
  if (ownCandidateInfo) {
    const legality = validatePropositionLegality({ role: selfRole, submitterId: selfId, info: ownCandidateInfo, clueKeys: ownClueKeys });
    proposition = {
      skip: false,
      canForge,
      forged: false,
      info: ownCandidateInfo,
      text: formatProposition(ownCandidateInfo, names),
      legal: legality.legal,
      reason: `可提交自己亲见/持有的命题：${legality.reason}`,
      legality,
    };
  } else if (selfRole === ROLES.BLACK) {
    // 黑方可以伪造命题；给出一个可选的伪造模板（若它不与自己已知的可靠证据冲突）。
    const fakeInfo = buildFakePropositionTemplate({ selfId, scapegoat, deaths, ownClueKeys, knownReliable: evidence, input, names, rules });
    proposition = {
      skip: false,
      canForge: true,
      forged: true,
      info: fakeInfo,
      text: fakeInfo ? formatProposition(fakeInfo, names) : null,
      legal: true,
      reason: fakeInfo
        ? '黑方可以提交任意命题（可伪造）；伪造命题没有“本人或持有线索”的限制，但可能与公开线索/发言矛盾，会被拆穿'
        : '黑方可以伪造命题，但当前没有安全的伪造模板（没有可用的时间/房间/对象）',
      risks: fakeInfo ? ['伪造命题若与公开的时间线或你自己的行踪矛盾，会直接暴露黑方身份', '伪造命题不可撤回（每人只能提交一次命题）'] : [],
      legality: fakeInfo ? validatePropositionLegality({ role: ROLES.BLACK, submitterId: selfId, info: fakeInfo, clueKeys: [] }) : null,
    };
  } else {
    // 白方 / 黑幕：不能提交无依据的假命题，没有合法命题就沉默
    const reason = selfRole === ROLES.MASTERMIND
      ? '黑幕只能提交本人或自己持有线索的命题，不能伪造命题；当前没有合法命题，建议保持沉默'
      : '白方只能提交本人或自己持有线索的命题，不能伪造命题；当前没有可提交的合法命题';
    proposition = { skip: true, canForge: false, forged: false, info: null, text: null, legal: null, reason };
  }

  // ---- 照片建议 ----
  const ownPhotos = Array.isArray(input.ownPhotos) ? input.ownPhotos : Array.isArray(input.photoInventory) ? input.photoInventory : [];
  let photo;
  if (ownPhotos.length > 0) {
    const sorted = [...ownPhotos].sort((a, b) => (Number(b.recordTime ?? 0) - Number(a.recordTime ?? 0)) || String(a.photoId ?? '').localeCompare(String(b.photoId ?? '')));
    const p = sorted[0];
    const info = { photoId: p.photoId ?? null, recordTime: p.recordTime ?? p.time ?? null, roomId: p.roomId ?? null, forged: Boolean(p.forged) };
    photo = {
      skip: false,
      canForge: caps.canForgePhoto,
      forged: Boolean(p.forged),
      photo: info,
      text: `提交照片${info.photoId != null ? ` #${info.photoId}` : ''}：拍摄时间 ${formatGameTime(info.recordTime)}，房间 ${info.roomId ?? '未知'}`,
      reason: selfRole === ROLES.BLACK
        ? (info.forged ? '黑方可伪造/摆拍照片提交（服务端只对黑方的 Forged 记伪证）' : '黑方可提交真实或摆拍照片引导舆论')
        : '提交自己拍到的真实照片，用来印证行踪或反驳嫌疑人说法（非黑方不能伪造照片）',
    };
  } else {
    photo = {
      skip: true,
      canForge: caps.canForgePhoto,
      forged: false,
      photo: null,
      text: null,
      reason: caps.canForgePhoto
        ? '黑方可以伪造照片，但当前没有可提交的照片素材（需在讨论阶段准备/提交）'
        : '当前没有可提交的照片（没有自己的照片素材）',
    };
  }

  return { statement, proposition, photo };
}

function pickOwnPropositionCandidate({ input, selfId, evidence, rules }) {
  // 只有"自己合法持有的线索（ClueList 中的真实线索）"或本人才能让白方/黑幕合法提交命题
  // （服务端 SubmitProposition：info.PlayerId == 自己 || Color==Black || ClueExists(info)，TrialManager.cs:647）。
  // 自己"亲眼的行踪 observation"不等于 ClueExists，不能当作合法命题素材；这里只取线索。
  const cands = [];
  for (const ev of evidence) {
    if (ev.type !== EVIDENCE_TYPES.CLUE || !ev.info || ev.time == null || ev.roomId == null) continue;
    // 线索必须是自己获得的：source.self 或 raw.ownerId===selfId 或 raw.fromSelf === true
    const own = ev.source?.self || ev.raw?.ownerId === selfId || ev.raw?.fromSelf === true || ev.raw?.mine === true;
    if (!own) continue;
    cands.push({ info: { playerId: ev.info.playerId, time: ev.info.time, roomId: ev.info.roomId }, weight: 2 });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => b.weight - a.weight || a.info.time - b.info.time || a.info.playerId - b.info.playerId);
  return cands[0].info;
}

function buildFakePropositionTemplate({ selfId, scapegoat, deaths, knownReliable, input, names, rules }) {
  if (!scapegoat) return null;
  const d = deaths.find((x) => x.roomId != null) || null;
  if (!d) return null;
  const roomId = d.roomId;
  // 时间：尽量选在有公开线索出现的时间附近、且不在自己已知的可靠行踪中
  const times = knownReliable
    .filter((e) => [EVIDENCE_TYPES.CLUE, EVIDENCE_TYPES.PROPOSITION, EVIDENCE_TYPES.PHOTO].includes(e.type) && e.time != null)
    .map((e) => e.time);
  let time = d.deadTimeKnown && d.deadTime != null ? d.deadTime : (times.length ? Math.max(...times) : (input.currentTime != null ? Number(input.currentTime) : 600));
  // 避免恰好等于被害人自己的死亡时间或已有记录的同一三元组
  const existing = new Set(knownReliable.filter((e) => e.info).map((e) => clueKey(e.info)));
  let info = { playerId: scapegoat.playerId, time, roomId };
  let guard = 0;
  while (existing.has(clueKey(info)) && guard < 20) { time -= 15; info = { playerId: scapegoat.playerId, time, roomId }; guard++; }
  if (time < 0) return null;
  return info;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 分析一场会议，返回推理报告。
 * 输入结构（全部字段可选，缺失时按"不知道"处理，不猜测）：
 * {
 *   self: { playerId, name?, role?: 'white'|'black'|'mastermind' },
 *   players: [{ playerId, name?, alive?, isSelf?, isSpectator?, isDummy? }],
 *   names?: { [id]: name }, currentTime?: number,
 *   round?: { index?: 1|2, state?: 'discuss'|'votephase'|'voteresult'|'replay'|'trialresult' },
 *   rules?: Partial<typeof DEFAULT_RULES>,
 *   clues?: [{ type:'clue', info:{playerId,time,roomId}, ownerId?, deviceId?, what?, fromSelf? }],
 *   observations?: [{ type:'observation', playerId, time, roomId, what? }],
 *   statements?: [{ type:'statement', speakerId, text, time?, claim? }],
 *   photos?: [{ type:'photo', photoId?, ownerId, recordTime, roomId, shows?, forged? }],
 *   propositions?: [{ type:'proposition', submittedBy, info:{playerId,time,roomId}, forged? }],
 *   ownPhotos?: [{ photoId?, recordTime, roomId, forged? }],
 *   deaths?: [{ playerId?, name?, roomId, deadTime?, deadTimeKnown?, deadTimeRange?, foundTime? }],
 *   votes?: [{ round?, voterId, targetId }],
 *   knownRoles?: { [playerId]: 'black'|'mastermind'|{ role, source } },
 *   roleClaims?, facts?, evidence?: [...], meta?: 不采信
 * }
 */
export function analyzeMeeting(input = {}) {
  if (!input || typeof input !== 'object') input = {};
  const { rules, warnings: ruleWarnings } = normalizeRules(input.rules);
  const warnings = [...ruleWarnings];
  const rejected = [];

  // ---- 自己 ----
  const selfRaw = input.self && typeof input.self === 'object' ? input.self : {};
  const selfIdRaw = selfRaw.playerId ?? input.selfId ?? input.playerId;
  const selfId = selfIdRaw != null && Number.isFinite(Number(selfIdRaw)) ? Number(selfIdRaw) : null;
  const declaredRole = normalizeRole(selfRaw.role ?? input.selfRole ?? input.role ?? null);
  const selfRole = declaredRole ?? ROLES.WHITE;
  const roleInferred = declaredRole == null;
  if (roleInferred) warnings.push('未提供自己的身份（self.role），按白方策略生成建议；如你是黑/黑幕请显式传入 role');

  // ---- 已知身份（只接受合法来源）----
  const sanitized = sanitizeKnownRoles(input.knownRoles);
  for (const r of sanitized.rejected) rejected.push({ where: 'knownRoles', ...r });
  const roles = { ...sanitized.roles };
  if (declaredRole && selfId != null) roles[selfId] = { role: declaredRole, source: 'self', certainty: 1 };

  // ---- 名字 ----
  const names = resolveNames({ names: input.names, players: input.players, self: { playerId: selfId, name: selfRaw.name } });

  // ---- 证据 ----
  const evidenceCtx = {
    selfId, names, roles, currentTime: input.currentTime != null && Number.isFinite(Number(input.currentTime)) ? Number(input.currentTime) : null,
    clueKeysByPlayer: input.clueKeysByPlayer && typeof input.clueKeysByPlayer === 'object' ? input.clueKeysByPlayer : {},
    // 每次分析使用独立序号：同一输入重复分析得到完全一致的证据 id（确定性）。
    makeId: (() => { let n = 0; return () => `ev-${++n}`; })(),
  };
  const collected = collectEvidence(input, evidenceCtx);
  for (const r of collected.rejected) rejected.push(r);

  // ---- 玩家名单 ----
  let players = buildPlayers(input, selfId, names, collected.evidence);
  // 已知身份里出现但名单里没有的玩家也补进来
  for (const pid of Object.keys(roles)) {
    const id = Number(pid);
    if (!players.some((p) => p.playerId === id)) players.push({ playerId: id, name: names[id] || `玩家${id}`, alive: id !== selfId, isSelf: id === selfId, isSpectator: false, isDummy: false });
  }
  players.sort((a, b) => a.playerId - b.playerId);
  const playerById = new Map(players.map((p) => [p.playerId, p]));
  names[selfId] = selfRaw.name || names[selfId] || `玩家${selfId}`;

  // ---- 死亡信息 ----
  const deaths = normalizeDeaths(input, names);
  for (const raw of (Array.isArray(input.deaths) ? input.deaths : Array.isArray(input.corpses) ? input.corpses : [])) {
    if (raw && isOutOfGameDeath(raw)) rejected.push({ where: 'deaths', code: 'META_FIELD', message: '死亡信息带场外/真值来源，已丢弃', outOfGame: true, item: raw });
  }
  // 由已公开死亡信息更新存活状态（只在明确给出死亡时间/尸体时）
  for (const d of deaths) {
    if (d.playerId == null) continue;
    const p = playerById.get(d.playerId);
    if (p && input.round?.state !== 'final') {
      // 有尸体的玩家死亡是公开信息（但不覆盖显式 alive:true —— 可能是复活/食尸鬼玩法，保留玩家名单为准并记 warning）
      if (rawExplicitAlive(input, d.playerId)) warnings.push(`玩家 ${d.playerId} 在 deaths 中但 players 标记为存活，按 players 为准`);
      else p.alive = false;
    }
  }

  // ---- 投票记录/轮次 ----
  const roundIndex = Math.max(1, Math.floor(Number(input.round?.index ?? input.roundIndex ?? 1) || 1));
  const roundState = input.round?.state ?? null;
  const votes = Array.isArray(input.votes) ? input.votes : [];
  let inferredMastermindId = null;
  if (input.round?.mastermindId != null) inferredMastermindId = Number(input.round.mastermindId);
  else if (input.round?.firstRoundTopId != null) inferredMastermindId = Number(input.round.firstRoundTopId);
  if (roundIndex >= 2 && rules.secondVote) {
    if (inferredMastermindId == null) {
      // 第二轮只会由"首轮投出黑幕"触发：首轮唯一最高票者即黑幕（规则推断，不是场外信息）
      const r1 = voteTally(votes, 1);
      if (r1.tallies.length > 0 && (r1.tallies.length === 1 || r1.tallies[0].votes > r1.tallies[1].votes)) {
        inferredMastermindId = r1.tallies[0].playerId;
      }
    }
    if (inferredMastermindId != null) {
      const existing = roles[inferredMastermindId];
      if (existing && existing.role !== ROLES.MASTERMIND) {
        warnings.push(`规则推断第二轮的黑幕为玩家 ${inferredMastermindId}，但已知身份为 ${existing.role}；请核对 votes 或 round.mastermindId`);
      } else {
        roles[inferredMastermindId] = { role: ROLES.MASTERMIND, source: existing?.source === 'self' ? 'self' : 'rule', certainty: 1 };
      }
    } else {
      warnings.push('当前是第二轮（启用二次投票），但没有首轮唯一最高票可用于推断黑幕');
    }
  }
  // 自己若声明为黑/黑幕，不在规则推断里覆盖自己的身份
  if (selfId != null && declaredRole && roles[selfId] && roles[selfId].role !== declaredRole) {
    warnings.push(`规则推断与自己的身份（${declaredRole}）冲突，保留自己的身份`);
    roles[selfId] = { role: declaredRole, source: 'self', certainty: 1 };
  }

  // ---- 派生（行踪/角色留痕/声明/指控）----
  const derived = buildDerived(collected.evidence, rules);

  // ---- 矛盾 ----
  const contradictions = detectContradictions(collected.evidence, derived, deaths, rules, roles);
  // 用矛盾/印证重算可信度
  for (const ev of collected.evidence) {
    if (ev.kind === 'publicFact') continue;
    const before = ev.credibility?.score ?? 0.5;
    const after = roleIndependentCredibility(ev, { roles, currentTime: evidenceCtx.currentTime, rules });
    ev.credibility = { ...after, baseScore: before };
  }
  // 可信度变化后重建派生（可靠性以最终可信度为准）
  const derivedFinal = buildDerived(collected.evidence, rules);
  const contradictionsFinal = detectContradictions(collected.evidence, derivedFinal, deaths, rules, roles);

  // ---- 嫌疑人评分 ----
  const suspects = scoreSuspects({
    players, evidence: collected.evidence, derived: derivedFinal, deaths, rules, roles, selfId, contradictions: contradictionsFinal,
  });
  // 把矛盾挂到嫌疑人（最后一遍，保证 id 一致）
  for (const s of suspects) {
    s.killer.contradictions = contradictionsFinal.filter((c) => c.subjectId === s.playerId && c.type !== 'role-claim-mismatch').map((c) => c.id);
    s.mastermind.contradictions = contradictionsFinal.filter((c) => c.subjectId === s.playerId).map((c) => c.id);
  }

  // ---- 自己 ----
  const self = {
    playerId: selfId,
    name: selfRaw.name || names[selfId] || `玩家${selfId}`,
    role: selfRole,
    roleKnown: !roleInferred,
    roleInferred,
    capabilities: roleCapabilities(selfRole),
  };

  // ---- 投票 ----
  const whiteCtx = { suspects, roles, players, selfId, rules, votes, names, inferredMastermindId };
  const round1White = rules.secondVote ? computeWhiteVote({ ...whiteCtx, round: 1 }) : null;
  // 当前轮的白方建议：未启用二次投票时恒按第一轮（原版只有一轮）
  const currentWhite = rules.secondVote && roundIndex >= 2
    ? computeWhiteVote({ ...whiteCtx, round: 2, inferredMastermindId })
    : computeWhiteVote({ ...whiteCtx, round: 1 });
  // 预览第二轮（启用二次投票时）：用规则推断的黑幕（或已知黑幕）排除后再排序
  let round2White = null;
  if (rules.secondVote) {
    let previewMM = inferredMastermindId ?? findKnown(roles, ROLES.MASTERMIND);
    if (previewMM == null) {
      const mmRank = [...suspects].filter((s) => s.playerId !== selfId).sort((a, b) => b.mastermind.score - a.mastermind.score || a.playerId - b.playerId);
      if (mmRank[0] && mmRank[0].mastermind.score >= rules.suspicionThreshold) previewMM = mmRank[0].playerId;
    }
    round2White = computeWhiteVote({ ...whiteCtx, round: 2, inferredMastermindId: previewMM });
    round2White.preview = roundIndex < 2;
    if (previewMM != null) round2White.excludedMastermindId = previewMM;
  }
  let vote;
  let blackTeam = null;
  if (selfRole === ROLES.WHITE) {
    vote = currentWhite;
  } else {
    blackTeam = computeBlackTeamVote({ round: roundIndex, self, roles, suspects, players, rules, names, inferredMastermindId });
    vote = {
      round: roundIndex,
      targetId: blackTeam.targetId,
      targetName: blackTeam.targetName,
      basis: selfRole === ROLES.MASTERMIND ? 'black-team-mastermind' : 'black-team-black',
      reason: blackTeam.selfInstruction,
      confidence: 1,
      confidenceLabel: 'high',
      alternatives: blackTeam.scapegoats,
      consensus: null,
      cautions: blackTeam.cautions,
      team: blackTeam,
    };
  }
  const voteStrategy = {
    round: roundIndex,
    roundState,
    secondVoteEnabled: rules.secondVote,
    mastermindBarred: roundIndex >= 2 && rules.secondVote && !rules.mastermindVotableInSecondRound,
    order: selfRole === ROLES.WHITE ? rules.whiteVoteOrder : rules.blackTeamVoteOrder,
    white: {
      round1: rules.secondVote ? round1White : currentWhite,
      round2: rules.secondVote ? round2White : null,
    },
    blackTeam,
    current: vote,
  };

  // ---- 追问 ----
  const sightings = Array.isArray(input.sightings) ? input.sightings : [];
  const questions = buildQuestions({
    sightings,
    suspects, derived: derivedFinal, evidence: collected.evidence, deaths, contradictions: contradictionsFinal,
    self, roles, rules, names, players,
  });

  // ---- 行动建议（发言/命题/照片）----
  const actionSuggestions = buildActionSuggestions({
    input, self, roles, rules, suspects, contradictions: contradictionsFinal, derived: derivedFinal,
    evidence: collected.evidence, names, deaths, inferredMastermindId,
  });

  // ---- 不确定性声明 ----
  const uncertainties = [
    '不使用场外信息：以上结论只来自自己的线索/亲见、公开发言、公开照片/命题/投票记录与合法私有信息。',
    '他人的发言（身份声称、不在场证明、指控）任何人都可能撒谎；发言可信度只是先验权重。',
    '黑方可以伪造命题与照片；白方与黑幕只能提交本人或持有线索的命题。身份（黑/黑幕）在审判结果公开前不可见，嫌疑分只是排序。',
    '平票或无人投票不处刑（黑方获胜）；投票时务必确认没有分票或并列最高票。',
  ];
  if (rules.secondVote) {
    uncertainties.push('已启用「黑幕二次投票」（线索拓展）：第一轮投出黑幕不会结算，黑幕被标为本轮不可投并立即重开一轮投票（不重开讨论）；第二轮只有投出黑方，白方才能获胜。');
  } else {
    uncertainties.push('未启用「黑幕二次投票」（原版规则）：第一轮投出黑幕直接结算，黑方仍胜；仅当 MastermindVoteLoss 开启时黑幕本人判负。');
  }
  if (rules.blackCatchExecutesMastermind) {
    uncertainties.push('投出黑方时若黑幕仍存活，黑幕会被一并处刑（RemainingExecute=2）；黑幕已死时不存在这一项。');
  }
  if (deaths.some((d) => !d.deadTimeKnown || d.deadTime == null)) {
    uncertainties.push('有死者的死亡时间未公开：只能用发现时间/你已知的时间窗推断，不能假装知道精确死亡时刻。');
  }
  if (collected.evidence.some((e) => e.type === EVIDENCE_TYPES.PHOTO && e.time == null)) {
    uncertainties.push('存在拍摄时间未知的照片（RecordTime 为 0 或未提供）：无法用于定位时刻。');
  }
  uncertainties.push('若本局安装了线索拓展类模组（线索伪造、匿名化、延迟、二次投票等），线索内容与规则可能与本报告默认口径不同，请以本局实际表现为准。');
  if (blackTeam && blackTeam.doubleBlack) {
    uncertainties.push('双黑互知依赖 S_NOTIFY_BLACK：只有黑幕存活时拿刀的黑方才收到黑幕 id；黑幕死亡后黑方不会再得知新黑方身份。');
  }
  if (rules.secondVote && roundIndex >= 2 && inferredMastermindId != null) {
    uncertainties.push('第二轮的黑幕身份由「首轮唯一最高票 + 二次投票规则」推断，不是场外信息；若首轮票型记录不全请忽略该推断。');
  }

  // ---- 时间线 ----
  const timeline = buildTimeline({ evidence: collected.evidence, derived: derivedFinal, deaths, votes, roundIndex, names, rules });

  // ---- 公开事实/事件摘要 ----
  const summary = buildSummary({ self, roles, suspects, deaths, rules, contradictions: contradictionsFinal, vote, inferredMastermindId });

  const report = {
    ok: true,
    generatedFor: self,
    self,
    rules: { ...rules, weights: { ...rules.weights } },
    round: { index: roundIndex, state: roundState, secondVoteEnabled: rules.secondVote, mastermindBarred: voteStrategy.mastermindBarred },
    roles: {
      known: roles,
      inferredMastermindId,
      doubleBlack: Boolean(blackTeam && blackTeam.doubleBlack),
      partner: blackTeam?.partner ?? null,
    },
    suspects,
    contradictions: contradictionsFinal,
    roleActs: derivedFinal.roleActs,
    timeline,
    sightings,
    questions,
    actionSuggestions,
    vote,
    voteStrategy,
    uncertainties,
    warnings,
    rejectedEvidence: rejected,
    meta: { outOfGameUsed: false, deterministic: true, version: 'ai-player-meeting/1' },
  };
  report.summary = summary;
  return report;
}

function rawExplicitAlive(input, playerId) {
  const arr = Array.isArray(input.players) ? input.players : [];
  const p = arr.find((x) => Number(x?.playerId ?? x?.id ?? x?.PlayerId) === playerId);
  return Boolean(p && (p.alive === true || p.isAlive === true) && p.alive !== false);
}

function roleIndependentCredibility(ev, { roles, currentTime, rules }) {
  // 依据最终矛盾/印证重算（与 evidence.js 的 baseCredibility 同口径，但这里基于已挂接的 contradictions/corroborations）。
  const reasons = [];
  let score;
  const roleOf = (id) => roles[id]?.role ?? null;
  switch (ev.type) {
    case EVIDENCE_TYPES.CLUE:
      score = 0.85;
      reasons.push('自己持有的线索（若装线索伪造类模组，线索可能被污染/伪造）');
      break;
    case EVIDENCE_TYPES.OBSERVATION:
      score = 1;
      reasons.push('自己亲见');
      break;
    case EVIDENCE_TYPES.STATEMENT: {
      const r = roleOf(ev.speakerId);
      score = 0.45;
      reasons.push('他人发言：任何人可能撒谎');
      if (r === ROLES.BLACK || r === ROLES.MASTERMIND) { score = 0.25; reasons.push('发言者已确认属于黑方阵营，有说谎动机'); }
      else if (r === ROLES.WHITE) { score = 0.6; reasons.push('发言者已知是白方（仍可能撒谎）'); }
      break;
    }
    case EVIDENCE_TYPES.PHOTO: {
      const r = roleOf(ev.ownerId);
      score = 0.7;
      reasons.push('已公开照片：时间/房间由提交端填写，可能被摆拍或伪造');
      if (r === ROLES.BLACK) { score = 0.25; reasons.push('提交者已确认是黑方，可伪造照片'); }
      else if (r === ROLES.WHITE || r === ROLES.MASTERMIND) { score = 0.9; reasons.push('提交者非黑方，按规则不能伪造照片'); }
      if (ev.forged === true) { score = 0; reasons.push('己方已知是伪造照片'); }
      if (ev.time == null) { score = Math.min(score, 0.4); reasons.push('拍摄时间未知/被归零，不能定位时刻'); }
      break;
    }
    case EVIDENCE_TYPES.PROPOSITION: {
      const r = roleOf(ev.submittedBy);
      if (r === ROLES.BLACK) { score = 0.25; reasons.push('提交者已确认是黑方，可伪造命题'); }
      else if (r === ROLES.WHITE || r === ROLES.MASTERMIND) { score = 0.92; reasons.push('提交者非黑方，按规则不能伪造命题'); }
      else { score = 0.55; reasons.push('提交者身份未知：可能是黑方（可伪造）也可能是白/黑幕'); }
      if (ev.legality && ev.legality.legal === false) { score = 0; reasons.push(`规则上不可能由该提交者合法提交（${ev.legality.code}）`); }
      if (ev.forged === true) { score = 0.05; reasons.push('己方已知是伪造命题'); }
      break;
    }
    default:
      score = 1; reasons.push('公开事实');
  }
  const contra = ev.contradictions?.length ?? 0;
  const corr = ev.corroborations?.length ?? 0;
  if (contra > 0) { const p = Math.min(0.45, 0.12 * contra); score -= p; reasons.push(`与 ${contra} 条证据矛盾（-${p.toFixed(2)}）`); }
  if (corr > 0) { const b = Math.min(0.25, 0.08 * corr); score += b; reasons.push(`与 ${corr} 条独立证据相互印证（+${b.toFixed(2)}）`); }
  return { score: Math.max(0, Math.min(1, Number(score.toFixed(3)))), reasons };
}

function buildTimeline({ evidence, derived, deaths, votes, roundIndex, names, rules }) {
  const events = [];
  const who = (id) => {
    const r = roleClueRole(id);
    if (r === ROLES.BLACK) return '黑';
    if (r === ROLES.MASTERMIND) return '黑幕';
    return names[id] || `玩家${id}`;
  };
  for (const s of derived.sightings) {
    const ev = evidence.find((e) => e.id === s.evidenceId);
    if (!ev) continue;
    const src = describeSourceShort(s) + (ev.source?.name ? `（${ev.source.name}）` : '');
    events.push({
      time: s.time, kind: 'sighting', subjectId: s.subjectId, roomId: s.roomId,
      text: `${formatGameTime(s.time)} ${who(s.subjectId)} 在房间 ${s.roomId}（${src}，${s.sourceType === 'statement' ? '主张' : '证据'}）`,
      evidenceIds: [s.evidenceId], reliability: round3(s.reliability),
    });
  }
  for (const a of derived.roleActs) {
    events.push({
      time: a.time, kind: 'role-act', role: a.role, roomId: a.roomId,
      text: `${formatGameTime(a.time)} 角色线索：${a.role === ROLES.BLACK ? '黑' : '黑幕'} 在房间 ${a.roomId} 留下痕迹（线索 ${a.evidenceId}）`,
      evidenceIds: [a.evidenceId], reliability: round3(a.reliability),
    });
  }
  for (const d of deaths) {
    if (d.deadTimeKnown && d.deadTime != null) {
      events.push({ time: d.deadTime, kind: 'death', subjectId: d.playerId, roomId: d.roomId, text: `${formatGameTime(d.deadTime)} 公开死亡时间：${d.name}（房间 ${d.roomId ?? '未知'}）`, evidenceIds: [], timeKnown: true });
    } else {
      events.push({
        time: d.foundTime ?? null, kind: 'death', subjectId: d.playerId, roomId: d.roomId,
        text: `${d.foundTime != null ? formatGameTime(d.foundTime) + ' ' : ''}发现死者 ${d.name}（房间 ${d.roomId ?? '未知'}；死亡时间未公开${d.deadTimeRange ? `，时间窗 ${formatGameTime(d.deadTimeRange[0])}–${formatGameTime(d.deadTimeRange[1])}` : ''}）`,
        evidenceIds: [], timeKnown: false,
      });
    }
  }
  for (const ev of evidence) {
    if (ev.type === EVIDENCE_TYPES.PHOTO && ev.time != null) {
      events.push({ time: ev.time, kind: 'photo', subjectId: ev.ownerId, roomId: ev.roomId, text: `${formatGameTime(ev.time)} 照片（${who(ev.ownerId)} 提交）：房间 ${ev.roomId ?? '未知'}`, evidenceIds: [ev.id], reliability: round3(ev.credibility?.score ?? 0) });
    } else if (ev.type === EVIDENCE_TYPES.PHOTO) {
      events.push({ time: null, kind: 'photo', subjectId: ev.ownerId, text: `照片（${who(ev.ownerId)} 提交）：拍摄时间未知`, evidenceIds: [ev.id] });
    } else if (ev.type === EVIDENCE_TYPES.PROPOSITION) {
      // 规则上不可能由该提交者合法提交的命题（非黑方无依据命题）不进入时间线。
      if (ev.legality && ev.legality.legal === false) continue;
      events.push({
        time: ev.time, kind: 'proposition', subjectId: ev.subjectId, roomId: ev.roomId,
        text: `${formatGameTime(ev.time)} 命题（${who(ev.submittedBy)} 提交）：${formatProposition({ playerId: ev.subjectId, time: ev.time, roomId: ev.roomId }, names)}`,
        evidenceIds: [ev.id], reliability: round3(ev.credibility?.score ?? 0),
      });
    }
  }
  for (const v of votes || []) {
    if (!v || typeof v !== 'object') continue;
    if (v.round != null && Number(v.round) !== roundIndex) continue;
    const voter = Number(v.voterId ?? v.playerId ?? v.from);
    const target = v.targetId !== undefined ? Number(v.targetId) : v.target !== undefined ? Number(v.target) : -1;
    if (!Number.isFinite(voter)) continue;
    events.push({ time: null, kind: 'vote', subjectId: voter, text: `投票：${who(voter)} → ${target < 0 ? '撤票/未投' : who(target)}`, evidenceIds: [], targetId: target });
  }
  events.sort((a, b) => {
    if (a.time == null && b.time == null) return 0;
    if (a.time == null) return 1;
    if (b.time == null) return -1;
    return a.time - b.time || String(a.kind).localeCompare(String(b.kind)) || String(a.text).localeCompare(String(b.text));
  });
  return events.slice(0, 120);
}

function buildSummary({ self, roles, suspects, deaths, rules, contradictions, vote, inferredMastermindId }) {
  const ranked = suspects.filter((s) => !s.isSelf && s.excluded !== 'known-white').slice(0, 4).map((s) => ({
    playerId: s.playerId, name: s.name, killer: s.killer.score, mastermind: s.mastermind.score, combined: s.combined,
  }));
  const known = Object.entries(roles).map(([pid, info]) => ({ playerId: Number(pid), role: info.role, source: info.source }));
  return {
    selfRole: self.role,
    knownRoles: known,
    inferredMastermindId,
    suspects: ranked,
    deaths: deaths.map((d) => ({ playerId: d.playerId, name: d.name, roomId: d.roomId, deadTimeKnown: d.deadTimeKnown, deadTime: d.deadTime })),
    contradictionCount: contradictions.length,
    vote: vote ? { round: vote.round, targetId: vote.targetId, targetName: vote.targetName, basis: vote.basis, confidence: vote.confidence, confidenceLabel: vote.confidenceLabel } : null,
    totalVotersHint: rules.mastermindVoteRequired ? '黑幕也计入投票完成' : '黑幕不计入"全部已投"的完成条件',
  };
}

/** 把报告渲染成人类可读的中文文本（CLI 默认输出）。 */
export function formatMeetingReport(report) {
  if (!report) return '（无报告）';
  const lines = [];
  const self = report.self || {};
  const roleName = { white: '白方', black: '黑方（杀手）', mastermind: '黑幕' };
  lines.push(`== 会议推理报告（${self.name || 'AI'} / ${roleName[self.role] || self.role}）==`);
  const r = report.round || {};
  lines.push(`轮次：第 ${r.index} 轮${r.secondVoteEnabled ? '（已启用黑幕二次投票）' : '（原版单轮）'}${r.mastermindBarred ? '；黑幕本轮不可投' : ''}`);
  const known = report.roles?.known || {};
  const knownList = Object.entries(known).map(([pid, v]) => `玩家${pid}=${roleName[v.role] || v.role}（${v.source}）`);
  if (knownList.length) lines.push(`已知身份：${knownList.join('，')}`);
  if (report.roles?.doubleBlack) lines.push(`双黑互知：是；同伴 ${report.roles.partner ? report.roles.partner.name + '（' + report.roles.partner.role + '）' : '未知'}`);
  lines.push('');
  lines.push('【嫌疑人评分】');
  for (const s of report.suspects || []) {
    const flags = [];
    if (s.isSelf) flags.push('自己');
    if (!s.alive) flags.push('死亡/出局');
    if (s.excluded) flags.push(`排除:${s.excluded}`);
    lines.push(`  #${s.rank} ${s.name}（玩家 ${s.playerId}）黑=${s.killer.score.toFixed(2)} 黑幕=${s.mastermind.score.toFixed(2)} 综合=${s.combined.toFixed(2)} ${flags.join(' ')}`);
    if (s.killer.evidenceFor.length) {
      const top = [...s.killer.evidenceFor].sort((a, b) => b.weight - a.weight)[0];
      lines.push(`      黑方依据：${top.reason}`);
    }
    if (s.mastermind.evidenceFor.length) {
      const top = [...s.mastermind.evidenceFor].sort((a, b) => b.weight - a.weight)[0];
      lines.push(`      黑幕依据：${top.reason}`);
    }
    if (s.killer.evidenceAgainst.length) {
      const top = [...s.killer.evidenceAgainst].sort((a, b) => b.weight - a.weight)[0];
      lines.push(`      反证：${top.reason}`);
    }
  }
  lines.push('');
  if ((report.contradictions || []).length) {
    lines.push('【矛盾点】');
    for (const c of report.contradictions) lines.push(`  - [${c.type}] ${c.message}`);
    lines.push('');
  }
  if ((report.questions || []).length) {
    lines.push('【可公开追问】');
    report.questions.forEach((q, i) => lines.push(`  ${i + 1}. ${q.targetName ? `@${q.targetName}：` : '公开：'}${q.text}`));
    lines.push('');
  }
  lines.push('【建议发言】');
  lines.push(`  ${report.actionSuggestions?.statement?.text || '（无）'}`);
  lines.push('');
  lines.push('【建议命题】');
  const prop = report.actionSuggestions?.proposition;
  if (prop?.skip) lines.push(`  沉默：${prop.reason}`);
  else lines.push(`  ${prop?.text || '（无）'}${prop?.forged ? '（伪造命题，黑方可为）' : ''} — ${prop?.reason || ''}`);
  lines.push('');
  lines.push('【建议照片】');
  const ph = report.actionSuggestions?.photo;
  if (ph?.skip) lines.push(`  不提交：${ph.reason}`);
  else lines.push(`  ${ph?.text || ''} — ${ph?.reason || ''}`);
  lines.push('');
  lines.push('【投票建议】');
  const vote = report.vote;
  if (vote) {
    lines.push(`  第 ${vote.round} 轮投：${vote.targetName || '（无目标）'}${vote.targetId != null ? `（玩家 ${vote.targetId}）` : ''} [${vote.basis}] 置信 ${vote.confidenceLabel}`);
    lines.push(`  理由：${vote.reason}`);
    for (const c of vote.cautions || []) lines.push(`  ⚠ ${c}`);
  }
  const vs = report.voteStrategy;
  if (vs?.white?.round1 && vs.white.round2) {
    lines.push(`  第一轮方案：${vs.white.round1.targetName}（${vs.white.round1.basis}） → 第二轮预案：${vs.white.round2.targetName || '—'}（${vs.white.round2.basis}）`);
  }
  if (vs?.blackTeam) {
    lines.push(`  双黑顺投顺序：${(vs.blackTeam.order || []).join(' → ') || '无'}；替罪羊：${vs.blackTeam.targetName || '—'}`);
    if (vs.blackTeam.selfInstruction) lines.push(`  你的动作：${vs.blackTeam.selfInstruction}`);
  }
  lines.push('');
  if ((report.uncertainties || []).length) {
    lines.push('【不确定性声明】');
    for (const u of report.uncertainties) lines.push(`  - ${u}`);
  }
  if ((report.warnings || []).length) {
    lines.push('【警告】');
    for (const w of report.warnings) lines.push(`  - ${w}`);
  }
  if ((report.rejectedEvidence || []).length) {
    lines.push(`【已拒绝的场外/无效输入】${report.rejectedEvidence.length} 条`);
  }
  return lines.join('\n');
}

export default {
  DEFAULT_RULES,
  normalizeRules,
  analyzeMeeting,
  formatMeetingReport,
  voteTally,
};
