// ai-player/src/evidence.js
// 证据模型：把游戏里合法可见的信息（自己的线索、亲见、发言、照片、命题、公开事实）
// 规范成统一的证据对象，并给出可信度、时效（freshness）、可见性与矛盾点。
//
// 机制锚点（0.2.4 反编译 Server.Game，路径相对 .tmps/decomp-024b）：
// - 命题结构 PropositionInfo{PlayerId, Time, RoomId}：Protocol/PropositionInfo.cs。
// - 命题提交校验（TrialManager.SubmitProposition）：
//   本人 / 黑方（EPlayerColor.Black）任意 / 服务端 ClueExists（任一设备 ClueList 中的真实线索）三者之一，且每人一次。
//   见 Server.Game/TrialManager.cs:647（`info.PlayerId == 自己 || Color == Black || ClueExists`），ClueExists 在 :672-685。
//   ⇒ 白方与黑幕（EPlayerColor.Dark）不能伪造命题（但可以提交服务端存在真实线索的命题，即使不在自己的线索列表里）；黑方可以任意伪造。
// - 照片：C_CHAT_PHOTO 带 RecordTime/Pos/Room/Forged；服务端把不存在的 RecordTime 归零
//   （HostPacketHandler.cs:568-571）；仅黑方提交 Forged 才记伪证奖励（:635-638）。
// - 颜色语义：White=白，Black=黑（杀手），Dark=黑幕（Mastermind）。见 Protocol/EPlayerColor.cs。
// - 角色线索 id：66613=黑，11037/11038=黑幕（见 ClueDetail/docs/线索角色-调查.md）。
//
// 本文件只做"信息整形 + 可解释打分"，不读取任何服务端真值；调用方传入的场外信息会被拒绝。

export const EVIDENCE_KINDS = Object.freeze({
  SELF_OBSERVED: 'selfObserved',
  STATEMENT: 'statement',
  SUBMITTED: 'submitted',
  PUBLIC_FACT: 'publicFact',
});

export const EVIDENCE_TYPES = Object.freeze({
  OBSERVATION: 'observation',
  CLUE: 'clue',
  STATEMENT: 'statement',
  PHOTO: 'photo',
  PROPOSITION: 'proposition',
  FACT: 'fact',
});

export const ROLES = Object.freeze({ WHITE: 'white', BLACK: 'black', MASTERMIND: 'mastermind' });

/** 游戏内角色线索的 PlayerId（不是玩家 id，是"角色留痕"）。 */
export const ROLE_CLUE_IDS = Object.freeze({
  BLACK: 66613,
  MASTERMIND_POWER: 11037, // 黑幕切断电力 / 黑幕破坏
  MASTERMIND_DESTROY: 11038, // 黑幕销毁证据
});

/** 把各种写法归一成 white | black | mastermind。无法识别返回 null（不猜）。 */
export function normalizeRole(role) {
  if (role == null) return null;
  const s = String(role).trim().toLowerCase();
  if (['white', 'w', '白', '白方', '平民', '好人'].includes(s)) return ROLES.WHITE;
  if (['black', 'killer', 'b', '黑', '黑方', '杀手', '凶手'].includes(s)) return ROLES.BLACK;
  if (['mastermind', 'dark', 'mastermind', 'm', '黑幕', '幕后黑手', '暗'].includes(s)) return ROLES.MASTERMIND;
  return null;
}

/** 某角色在"提交命题 / 照片"上的规则能力。陈述层面任何人都有撒谎的可能。 */
export function roleCapabilities(role) {
  const r = normalizeRole(role);
  return {
    role: r,
    known: r != null,
    white: r === ROLES.WHITE,
    black: r === ROLES.BLACK,
    mastermind: r === ROLES.MASTERMIND,
    // 黑方（拿到刀的人）可提交任意假命题；白方/黑幕受"本人或持有线索"限制。
    canForgeProposition: r === ROLES.BLACK,
    // 只有黑方提交 Forged 照片才记伪证；白方/黑幕不能伪造照片。
    canForgePhoto: r === ROLES.BLACK,
    // 任何人的发言都可能是假话（规则不校验聊天内容）。
    canLieInStatement: true,
    // 黑幕（黑幕本人）不参与"所有人都已投票"的检查（TrialManager.CheckAllVote 排除 MasterMind）。
    voteRequired: r !== ROLES.MASTERMIND,
    // 首轮可被投票；第二轮（线索拓展 SecondVote）黑幕不可投（SecondVote/Patch.cs:59）。
    mayBeKiller: r !== ROLES.MASTERMIND,
    mayBeMastermind: r !== ROLES.BLACK,
  };
}

/** 角色线索 id → 它代表哪一方留下的痕迹；普通玩家 id 返回 null。 */
export function roleClueRole(playerOrClueId) {
  const id = Number(playerOrClueId);
  if (id === ROLE_CLUE_IDS.BLACK) return ROLES.BLACK;
  if (id === ROLE_CLUE_IDS.MASTERMIND_POWER || id === ROLE_CLUE_IDS.MASTERMIND_DESTROY) return ROLES.MASTERMIND;
  return null;
}

export function isRoleClueId(playerOrClueId) {
  return roleClueRole(playerOrClueId) != null;
}

/** 命题去重键（与游戏内一致：玩家 + 时间 + 房间）。 */
export function clueKey(info) {
  if (!info || typeof info !== 'object') return '';
  return `${info.playerId ?? info.PlayerId ?? 0}|${info.time ?? info.Time ?? 0}|${info.roomId ?? info.RoomId ?? 0}`;
}

/** 把 camelCase / PascalCase 的命题结构统一成 {playerId, time, roomId}。 */
export function normalizeInfo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pick = (a, b) => (raw[a] !== undefined ? raw[a] : raw[b]);
  const playerId = Number(pick('playerId', 'PlayerId'));
  const time = Number(pick('time', 'Time'));
  const roomId = Number(pick('roomId', 'RoomId'));
  if (!Number.isFinite(playerId) || !Number.isFinite(time) || !Number.isFinite(roomId)) return null;
  return { playerId, time, roomId };
}

/** 游戏内时钟：Time 是存活秒数（每局从 420=07:00 起算，见 AI玩家补位-调查报告 §2.3）。 */
export function formatGameTime(time) {
  if (time == null || !Number.isFinite(Number(time))) return '未知时间';
  const t = Math.max(0, Math.floor(Number(time)));
  const h = Math.floor(t / 60) % 24;
  const m = t % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** 把命题三元组渲染成一句人话。names 可为 {id: name} 或函数；角色线索按角色渲染。 */
export function formatProposition(info, names) {
  const n = normalizeInfo(info);
  if (!n) return '（无效命题）';
  const resolve = (id) => {
    const role = roleClueRole(id);
    if (role === ROLES.BLACK) return '黑';
    if (role === ROLES.MASTERMIND) return '黑幕';
    if (typeof names === 'function') return names(id) || `玩家${id}`;
    if (names && names[id] != null) return names[id];
    return `玩家${id}`;
  };
  return `${resolve(n.playerId)} 在 ${formatGameTime(n.time)} 出现在房间 ${n.roomId}`;
}

// ---------------------------------------------------------------------------
// 场外信息（meta）检查
// ---------------------------------------------------------------------------

export const META_CHANNELS = Object.freeze(['meta', 'god', 'godview', 'god-view', 'admin', 'debug', 'oracle', 'server-truth', 'serverTruth', 'console']);

const META_SOURCE_FIELDS = ['meta', 'outOfGame', 'godView', 'godview', 'serverTruth', 'trueRole', 'hiddenTruth', 'oracle', 'internalTruth'];

/**
 * 判断一条输入是否属于场外信息。
 * 返回 null 表示"未发现场外特征"；否则返回 {code, message}。
 * 注意：只按结构特征判定，不读取也不推断任何隐藏真值。
 */
export function classifyOutOfGame(item) {
  if (!item || typeof item !== 'object') return null;
  for (const f of META_SOURCE_FIELDS) {
    if (item[f] !== undefined && item[f] !== null && item[f] !== false) {
      return { code: 'META_FIELD', message: `含场外/真值字段 ${f}` };
    }
  }
  const channel = item.channel ?? item.sourceChannel ?? (item.source && typeof item.source === 'object' ? item.source.channel : undefined);
  if (typeof channel === 'string' && META_CHANNELS.map((x) => x.toLowerCase()).includes(channel.toLowerCase())) {
    return { code: 'META_CHANNEL', message: `来源通道为 ${channel}（非游戏内可见）` };
  }
  const vis = item.visibility;
  if (typeof vis === 'string' && ['meta', 'god', 'server-truth', 'sertruth', 'hidden', 'truth'].includes(vis.toLowerCase())) {
    return { code: 'META_VISIBILITY', message: `可见性为 ${vis}（非游戏内可见）` };
  }
  if (item.source && typeof item.source === 'object') {
    for (const f of ['meta', 'outOfGame', 'godView', 'serverTruth', 'truth']) {
      if (item.source[f] !== undefined && item.source[f] !== null && item.source[f] !== false) {
        return { code: 'META_FIELD', message: `来源含场外字段 ${f}` };
      }
    }
  }
  return null;
}

/** 过滤掉所有场外信息，返回保留项与被拒绝项（带原因）。不修改入参。 */
export function filterOutOfGame(list) {
  const kept = [];
  const rejected = [];
  const arr = Array.isArray(list) ? list : [];
  for (const item of arr) {
    const hit = classifyOutOfGame(item);
    if (hit) rejected.push({ code: hit.code, message: hit.message, item });
    else kept.push(item);
  }
  return { kept, rejected };
}

/**
 * 只接受"合法来源"的已知身份：
 * - source 省略或为 private/public/inferred 才可采信；
 * - 带 god / meta / server-truth 等来源的一律拒绝（场外）。
 * 支持 {playerId: 'black'} 或 {playerId: {role, source, evidenceId?}}。
 */
export function sanitizeKnownRoles(knownRoles) {
  const roles = {};
  const rejected = [];
  if (!knownRoles || typeof knownRoles !== 'object') return { roles, rejected };
  for (const [pid, raw] of Object.entries(knownRoles)) {
    const id = Number(pid);
    if (!Number.isFinite(id)) continue;
    let roleRaw = raw;
    let source = 'private';
    let metaLike = false;
    if (raw && typeof raw === 'object') {
      roleRaw = raw.role;
      source = raw.source ?? 'private';
      metaLike = Boolean(raw.meta || raw.outOfGame || raw.godView || raw.serverTruth);
    }
    const role = normalizeRole(roleRaw);
    const src = String(source).toLowerCase();
    if (metaLike || META_CHANNELS.map((x) => x.toLowerCase()).includes(src) || src === 'inferred-god') {
      rejected.push({ playerId: id, source, code: 'META_ROLE_SOURCE', message: `身份来源 ${source} 属于场外信息，已丢弃` });
      continue;
    }
    if (!role) {
      rejected.push({ playerId: id, source, code: 'UNKNOWN_ROLE', message: `无法识别的身份 ${String(roleRaw)}` });
      continue;
    }
    roles[id] = { role, source: src, certainty: raw && typeof raw === 'object' && raw.certainty != null ? raw.certainty : 1 };
  }
  return { roles, rejected };
}

/**
 * 本地估算一条提案的合法性（不访问服务端，只根据提交者身份与自己持有的线索列表做提示性判断）。
 * - 黑：可以任意提交（可能为假）→ legal:true, canBeFalse:true。
 * - 白/黑幕：关于本人，或在自己的线索列表里 → legal:true, canBeFalse:false。
 * - 白/黑幕：不在自己线索列表、也不是本人 → **legal:null**（本地无法判断，不判非法）：
 *   服务端 ClueExists 检查所有设备 ClueList 里的真实线索（TrialManager.cs:672-685），
 *   自己的列表没有不代表服务端会拒绝；是否接受由服务端判定。
 * - 命题结构无效 → legal:false；role 未知 → legal:null。
 * clueKeys 为提交者持有的线索键集合（clueKey 的结果）。
 */
export function validatePropositionLegality({ role, submitterId, info, clueKeys } = {}) {
  const r = normalizeRole(role);
  const n = normalizeInfo(info);
  const sub = Number(submitterId);
  if (!n) return { legal: false, canBeFalse: false, code: 'INVALID_INFO', reason: '命题结构无效' };
  if (r == null) return { legal: null, canBeFalse: null, code: 'UNKNOWN_ROLE', reason: '提交者身份未知，无法判断命题是否可以为假' };
  if (r === ROLES.BLACK) {
    // 黑方：任意命题均可提交；命题的真假没有任何规则保证（提交者可以伪造）。
    return {
      legal: true,
      canBeFalse: true,
      code: 'BLACK_MAY_SUBMIT_ANY',
      reason: '黑方可以提交任意命题（包括伪造命题），命题内容不保证为真',
    };
  }
  if (n.playerId === sub) {
    return { legal: true, canBeFalse: false, code: 'SELF_PROPOSITION', reason: '关于本人的命题，规则允许提交，且非黑方不能伪造' };
  }
  if (clueKeysSet(clueKeys).has(clueKey(n))) {
    return { legal: true, canBeFalse: false, code: 'BACKED_BY_CLUE', reason: '提交者持有对应线索，规则允许提交，且非黑方不能伪造' };
  }
  return {
    legal: null,
    canBeFalse: null,
    code: 'NOT_IN_LOCAL_CLUES',
    reason: '自己的线索列表里没有这条命题，也不是关于本人的命题；本地无法判断服务端是否接受（服务端 ClueExists 检查所有设备的真实线索，可能仍然接受）。是否合法交给服务端判定',
  };
}

function clueKeysSet(clueKeys) {
  if (clueKeys instanceof Set) return new Set([...clueKeys].map(String));
  if (Array.isArray(clueKeys)) {
    return new Set(clueKeys.map((k) => (typeof k === 'string' ? k : clueKey(k))));
  }
  return new Set();
}

// ---------------------------------------------------------------------------
// 时效与可信度
// ---------------------------------------------------------------------------

export const DEFAULT_FRESHNESS_THRESHOLDS = Object.freeze({ fresh: 90, recent: 300 });

/** 证据时效：距离"当前游戏时间"多少秒。时间未知时不猜，标记 unknown。 */
export function freshnessOf(time, currentTime, thresholds = DEFAULT_FRESHNESS_THRESHOLDS) {
  const t = Number(time);
  const now = Number(currentTime);
  if (time == null || !Number.isFinite(t)) return { known: false, ageSec: null, level: 'unknown', stale: false };
  if (currentTime == null || !Number.isFinite(now)) return { known: false, ageSec: null, level: 'unknown', stale: false };
  const ageSec = now - t;
  if (ageSec < 0) return { known: true, ageSec, level: 'future', stale: false };
  if (ageSec <= (thresholds.fresh ?? 90)) return { known: true, ageSec, level: 'fresh', stale: false };
  if (ageSec <= (thresholds.recent ?? 300)) return { known: true, ageSec, level: 'recent', stale: false };
  return { known: true, ageSec, level: 'stale', stale: true };
}

/**
 * 证据"是否为假"的可能性与基础可信度（0..1）。
 * 说明：可信度不是真值判定，只是用于排序的可解释先验；
 *      黑方伪造、陈述撒谎都会在理由里写明。
 */
export function baseCredibility(ev, ctx = {}) {
  const roles = ctx.roles || {};
  const roleOf = (id) => (roles[id] && roles[id].role) || null;
  const reasons = [];
  let score;
  const kind = ev.kind;
  const type = ev.type;

  if (kind === EVIDENCE_KINDS.PUBLIC_FACT || type === EVIDENCE_TYPES.FACT) {
    return { score: 1, reasons: ['服务端公开广播的事实（阶段、投票记录、审判结果、公开死亡信息）'] };
  }
  if (kind === EVIDENCE_KINDS.SELF_OBSERVED) {
    if (type === EVIDENCE_TYPES.CLUE) {
      score = ctx.clueTrust ?? 0.85;
      reasons.push('自己持有的线索（由本人扫描/获得；若装线索伪造类模组，线索本身可能被污染或伪造）');
      if (ctx.moddedClues) {
        score = ctx.moddedClueTrust ?? 0.6;
        reasons.push('检测到线索拓展类模组：自己线索也可能被伪造/匿名化，已下调可信度');
      }
    } else {
      score = 1;
      reasons.push('自己亲见（自己亲眼看到/亲耳听到）');
    }
    return { score, reasons };
  }
  if (type === EVIDENCE_TYPES.STATEMENT) {
    const speaker = ev.speakerId;
    const r = roleOf(speaker);
    score = 0.45;
    reasons.push('他人发言：任何人都有可能在聊天里撒谎，内容不受规则约束');
    if (r === ROLES.BLACK || r === ROLES.MASTERMIND) {
      score = 0.25;
      reasons.push('发言者已确认属于黑方阵营，有说谎动机，可信度下调');
    } else if (r === ROLES.WHITE) {
      score = 0.6;
      reasons.push('发言者已知是白方（但白方发言仍可撒谎）');
    }
    return { score, reasons };
  }
  if (type === EVIDENCE_TYPES.PHOTO) {
    const owner = ev.ownerId ?? ev.submittedBy;
    const r = roleOf(owner);
    score = 0.7;
    reasons.push('已公开的照片：拍摄时间/房间由提交端填写，可能被摆拍或伪造');
    if (r === ROLES.BLACK) {
      score = 0.25;
      reasons.push('照片提交者已确认是黑方：可以伪造照片（服务端只对黑方的 Forged 记伪证）');
    } else if (r === ROLES.WHITE || r === ROLES.MASTERMIND) {
      score = 0.9;
      reasons.push('照片提交者不是黑方：按规则不能伪造照片，但画面/时间仍可能被误读');
    }
    if (ev.forged === true) {
      score = 0;
      reasons.push('证据自带 forged=true：己方已知这是伪造照片');
    }
    if (ev.time == null || Number(ev.recordTime) === 0 || ev.timeUnknown) {
      score = Math.min(score, 0.4);
      reasons.push('照片的拍摄时间未知或已被服务端归零（RecordTime 不在时间线帧内），不能用来定位时刻');
    }
    return { score, reasons };
  }
  if (type === EVIDENCE_TYPES.PROPOSITION) {
    const sub = ev.submittedBy;
    const r = roleOf(sub);
    if (r === ROLES.BLACK) {
      score = 0.25;
      reasons.push('命题提交者已确认是黑方：可以伪造命题');
    } else if (r === ROLES.WHITE || r === ROLES.MASTERMIND) {
      score = 0.92;
      reasons.push('命题提交者不是黑方：按规则只能提交本人或持有线索的命题，不能凭空伪造');
    } else {
      score = 0.55;
      reasons.push('命题提交者身份未知：若他是黑方则可伪造命题，否则受规则约束');
    }
    if (ev.legality && ev.legality.legal === false) {
      score = 0;
      reasons.push(`命题在规则上不可能由该提交者合法提交（${ev.legality.code}）：视为无效/异常来源`);
    }
    if (ev.forged === true) {
      score = Math.min(score, 0.05);
      reasons.push('己方已知这是一条伪造命题（forged=true）');
    }
    return { score, reasons };
  }
  // observation / clue 等
  return { score: 0.8, reasons: ['来源未分类的证据，按较低基础可信度处理'] };
}

/** 合并"基础可信度 + 矛盾/印证数量"得到最终可信度。 */
export function scoreCredibility(ev, ctx = {}) {
  const base = baseCredibility(ev, ctx);
  let score = base.score;
  const reasons = [...base.reasons];
  const contra = Array.isArray(ev.contradictions) ? ev.contradictions.length : 0;
  const corroborations = Array.isArray(ev.corroborations) ? ev.corroborations.length : 0;
  if (contra > 0) {
    const penalty = Math.min(0.45, 0.12 * contra);
    score -= penalty;
    reasons.push(`与 ${contra} 条其他证据矛盾（已扣 ${penalty.toFixed(2)}）`);
  }
  if (corroborations > 0) {
    const bonus = Math.min(0.25, 0.08 * corroborations);
    score += bonus;
    reasons.push(`与 ${corroborations} 条独立证据相互印证（已加 ${bonus.toFixed(2)}）`);
  }
  score = Math.max(0, Math.min(1, Number(score.toFixed(3))));
  return { score, reasons };
}

// ---------------------------------------------------------------------------
// 证据规范化
// ---------------------------------------------------------------------------

let _evidenceSeq = 0;
/** 生成稳定 id（允许调用方传入 id 覆盖）。测试内用 ctx.idPrefix 可复现。 */
function nextId(prefix = 'ev') {
  _evidenceSeq += 1;
  return `${prefix}-${_evidenceSeq}`;
}

function inferKind(type) {
  switch (type) {
    case EVIDENCE_TYPES.OBSERVATION:
    case EVIDENCE_TYPES.CLUE:
      return EVIDENCE_KINDS.SELF_OBSERVED;
    case EVIDENCE_TYPES.STATEMENT:
      return EVIDENCE_KINDS.STATEMENT;
    case EVIDENCE_TYPES.PHOTO:
    case EVIDENCE_TYPES.PROPOSITION:
      return EVIDENCE_KINDS.SUBMITTED;
    case EVIDENCE_TYPES.FACT:
      return EVIDENCE_KINDS.PUBLIC_FACT;
    default:
      return EVIDENCE_KINDS.PUBLIC_FACT;
  }
}

/**
 * 把一条原始证据规范成统一对象。不合法/场外输入返回 {ok:false, code, message}。
 * 支持的输入：
 *  - 线索：{type:'clue', info:{playerId,time,roomId}, deviceId?, what?, id?}
 *  - 亲见：{type:'observation', playerId, time, roomId, what?, text?, id?}
 *  - 发言：{type:'statement', speakerId, text, time?, claim?, channel?, id?}
 *  - 照片：{type:'photo', photoId, ownerId, recordTime, roomId, pos?, forged?, shows?/subjects?, id?}
 *  - 命题：{type:'proposition', submittedBy, info, forged?, clueKeys?, id?}
 *  - 公开事实：{type:'fact', text?, fact?, time?, roomId?, playerId?, id?}
 */
export function normalizeEvidence(raw, ctx = {}) {
  if (!raw || typeof raw !== 'object') return { ok: false, code: 'INVALID_ITEM', message: '证据不是对象' };
  const meta = classifyOutOfGame(raw);
  if (meta) return { ok: false, code: meta.code, message: meta.message, outOfGame: true };

  const selfId = ctx.selfId != null ? Number(ctx.selfId) : null;
  const names = ctx.names || {};
  const roles = ctx.roles || {};
  const typeIn = raw.type || raw.kind || EVIDENCE_TYPES.OBSERVATION;
  const type = String(typeIn);
  const kind = raw.kind && Object.values(EVIDENCE_KINDS).includes(raw.kind) ? raw.kind : inferKind(type);
  const sourcePlayer = raw.source && typeof raw.source === 'object'
    ? (raw.source.playerId ?? raw.source.id ?? null)
    : (raw.sourcePlayerId ?? null);
  const nameOf = (id) => (names[id] != null ? names[id] : names[String(id)]);

  const ev = {
    id: raw.id || (typeof ctx.makeId === 'function' ? ctx.makeId(type) : nextId(ctx.idPrefix || 'ev')),
    kind,
    type,
    source: {
      playerId: sourcePlayer,
      name: sourcePlayer != null ? nameOf(sourcePlayer) ?? null : null,
      self: sourcePlayer != null && selfId != null && Number(sourcePlayer) === selfId,
      channel: 'game',
    },
    visibility: normalizeVisibility(raw.visibility, type),
    time: null,
    roomId: null,
    pos: raw.pos ?? null,
    text: typeof raw.text === 'string' ? raw.text : null,
    what: raw.what ?? null,
    claim: raw.claim && typeof raw.claim === 'object' ? raw.claim : null,
    forged: raw.forged === true ? true : raw.forged === false ? false : undefined,
    outOfGame: false,
    raw,
  };

  const roleOf = (id) => (roles[id] && roles[id].role) || null;

  if (type === EVIDENCE_TYPES.CLUE || type === EVIDENCE_TYPES.OBSERVATION) {
    const src = raw.info ? normalizeInfo(raw.info) : null;
    const subject = raw.playerId != null ? Number(raw.playerId) : raw.subjectId != null ? Number(raw.subjectId) : src ? src.playerId : null;
    const time = raw.time != null ? Number(raw.time) : src ? src.time : null;
    const roomId = raw.roomId != null ? Number(raw.roomId) : src ? src.roomId : null;
    if (subject == null || !Number.isFinite(time) || !Number.isFinite(roomId)) {
      return { ok: false, code: 'INVALID_SIGHTING', message: '线索/亲见缺少 playerId/time/roomId' };
    }
    ev.subjectId = subject;
    ev.time = time;
    ev.roomId = roomId;
    if (raw.info) ev.info = normalizeInfo(raw.info);
    ev.source.playerId = sourcePlayer != null ? sourcePlayer : selfId;
    ev.source.name = ev.source.playerId != null ? nameOf(ev.source.playerId) ?? null : null;
    ev.source.self = selfId != null && Number(ev.source.playerId) === selfId;
    ev.deviceId = raw.deviceId ?? null;
    ev.provenance = type === EVIDENCE_TYPES.CLUE ? 'own-clue' : 'observed';
    ev.roleActor = roleClueRole(subject); // 角色线索（66613/11037/11038）不是具体玩家
    ev.visibility = raw.visibility ? ev.visibility : (ev.roleActor ? 'private' : 'private');
  } else if (type === EVIDENCE_TYPES.STATEMENT) {
    const speaker = raw.speakerId != null ? Number(raw.speakerId) : raw.playerId != null ? Number(raw.playerId) : sourcePlayer != null ? Number(sourcePlayer) : null;
    if (speaker == null) return { ok: false, code: 'INVALID_STATEMENT', message: '发言缺少 speakerId' };
    ev.speakerId = speaker;
    ev.source.playerId = speaker;
    ev.source.name = nameOf(speaker) ?? null;
    ev.source.self = selfId != null && speaker === selfId;
    ev.subjectId = null;
    ev.time = raw.time != null && Number.isFinite(Number(raw.time)) ? Number(raw.time) : null;
    ev.roomId = raw.roomId != null && Number.isFinite(Number(raw.roomId)) ? Number(raw.roomId) : null;
    ev.provenance = 'chat';
    const ch = String(raw.channel ?? 'normal').toLowerCase();
    ev.chatChannel = ch;
    if (!raw.visibility) ev.visibility = ch === 'secret' ? 'team' : ch === 'device' ? 'public' : 'public';
    if (!ev.text) return { ok: false, code: 'INVALID_STATEMENT', message: '发言缺少 text' };
    if (ev.claim) ev.claim = normalizeClaim(ev.claim, speaker);
  } else if (type === EVIDENCE_TYPES.PHOTO) {
    const owner = raw.ownerId != null ? Number(raw.ownerId) : raw.playerId != null ? Number(raw.playerId) : raw.submittedBy != null ? Number(raw.submittedBy) : sourcePlayer != null ? Number(sourcePlayer) : null;
    if (owner == null) return { ok: false, code: 'INVALID_PHOTO', message: '照片缺少 ownerId' };
    const rt = raw.recordTime !== undefined ? raw.recordTime : raw.time;
    ev.photoId = raw.photoId ?? null;
    ev.ownerId = owner;
    ev.submittedBy = owner;
    ev.source.playerId = owner;
    ev.source.name = nameOf(owner) ?? null;
    ev.source.self = selfId != null && owner === selfId;
    const rtNum = rt == null ? null : Number(rt);
    ev.timeUnknown = rtNum == null || !Number.isFinite(rtNum) || rtNum === 0;
    ev.time = ev.timeUnknown ? null : rtNum;
    ev.recordTime = rtNum;
    ev.roomId = raw.roomId != null && Number.isFinite(Number(raw.roomId)) ? Number(raw.roomId) : null;
    ev.shows = Array.isArray(raw.shows) ? raw.shows.map(Number).filter(Number.isFinite) : Array.isArray(raw.subjects) ? raw.subjects.map(Number).filter(Number.isFinite) : [];
    ev.provenance = 'photo';
    ev.visibility = raw.visibility ? ev.visibility : 'public';
    if (owner === (ctx.knownForgedPhotoOwner ?? null) && raw.forged === undefined) ev.forged = undefined;
  } else if (type === EVIDENCE_TYPES.PROPOSITION) {
    const info = normalizeInfo(raw.info || raw);
    const sub = raw.submittedBy !== undefined ? Number(raw.submittedBy) : raw.submitterId !== undefined ? Number(raw.submitterId) : raw.playerId !== undefined && raw.info ? Number(raw.playerId) : null;
    if (!info) return { ok: false, code: 'INVALID_PROPOSITION', message: '命题缺少 info{playerId,time,roomId}' };
    if (sub == null || !Number.isFinite(sub)) return { ok: false, code: 'INVALID_PROPOSITION', message: '命题缺少 submittedBy' };
    ev.info = info;
    ev.subjectId = info.playerId;
    ev.time = info.time;
    ev.roomId = info.roomId;
    ev.submittedBy = sub;
    ev.source.playerId = sub;
    ev.source.name = nameOf(sub) ?? null;
    ev.source.self = selfId != null && sub === selfId;
    ev.provenance = 'proposition';
    ev.visibility = raw.visibility ? ev.visibility : 'public';
    const submitterRole = raw.submitterRole != null ? normalizeRole(raw.submitterRole) : roleOf(sub);
    ev.legality = validatePropositionLegality({ role: submitterRole, submitterId: sub, info, clueKeys: raw.clueKeys || ctx.clueKeysByPlayer?.[sub] || [] });
    ev.canBeFalse = ev.legality.canBeFalse;
    ev.roleActor = roleClueRole(info.playerId);
  } else if (type === EVIDENCE_TYPES.FACT) {
    ev.fact = raw.fact ?? raw.name ?? null;
    ev.text = typeof raw.text === 'string' ? raw.text : ev.fact ? String(ev.fact) : null;
    ev.time = raw.time != null && Number.isFinite(Number(raw.time)) ? Number(raw.time) : null;
    ev.roomId = raw.roomId != null && Number.isFinite(Number(raw.roomId)) ? Number(raw.roomId) : null;
    ev.subjectId = raw.playerId != null && Number.isFinite(Number(raw.playerId)) ? Number(raw.playerId) : null;
    ev.provenance = 'public-fact';
    ev.visibility = 'public';
    ev.source.playerId = null;
  } else {
    return { ok: false, code: 'UNKNOWN_TYPE', message: `未知证据类型 ${type}` };
  }

  if (ev.kind === EVIDENCE_KINDS.SUBMITTED && roleOf(ev.submittedBy ?? ev.ownerId) === ROLES.BLACK) {
    ev.forgeable = true;
  }
  if (ev.kind !== EVIDENCE_KINDS.PUBLIC_FACT) {
    const rolesCtx = { ...ctx, roles };
    ev.freshness = freshnessOf(ev.time, ctx.currentTime);
    ev.credibility = scoreCredibility(ev, rolesCtx);
  } else {
    ev.freshness = freshnessOf(ev.time, ctx.currentTime);
    ev.credibility = { score: 1, reasons: ['服务端公开广播的事实'] };
  }
  return { ok: true, evidence: ev };
}

function normalizeVisibility(vis, type) {
  if (typeof vis === 'string' && ['private', 'team', 'public'].includes(vis)) return vis;
  if (type === EVIDENCE_TYPES.STATEMENT) return 'public';
  if (type === EVIDENCE_TYPES.PHOTO || type === EVIDENCE_TYPES.PROPOSITION) return 'public';
  return 'private';
}

/** 规范结构化发言主张：sighting / alibi / accuse / role；不认识的保留原样（type:'other'）。 */
export function normalizeClaim(claim, speakerId) {
  if (!claim || typeof claim !== 'object') return null;
  const t = String(claim.type || claim.kind || '').toLowerCase();
  if (t === 'sighting') {
    const playerId = claim.playerId != null ? Number(claim.playerId) : claim.targetId != null ? Number(claim.targetId) : null;
    const time = claim.time != null ? Number(claim.time) : null;
    const roomId = claim.roomId != null ? Number(claim.roomId) : null;
    if (playerId == null || time == null || roomId == null) return { type: 'other', raw: claim };
    return { type: 'sighting', playerId, time, roomId };
  }
  if (t === 'alibi') {
    const who = claim.playerId != null ? Number(claim.playerId) : Number(speakerId);
    const time = claim.time != null ? Number(claim.time) : null;
    const roomId = claim.roomId != null ? Number(claim.roomId) : null;
    if (time == null || roomId == null) return { type: 'other', raw: claim };
    return { type: 'alibi', playerId: who, time, roomId };
  }
  if (t === 'accuse') {
    const targetId = claim.targetId != null ? Number(claim.targetId) : claim.playerId != null ? Number(claim.playerId) : null;
    if (targetId == null) return { type: 'other', raw: claim };
    return { type: 'accuse', targetId, role: normalizeRole(claim.role) };
  }
  if (t === 'role') {
    return { type: 'role', role: normalizeRole(claim.role) };
  }
  return { type: t || 'other', raw: claim };
}

/** 批量规范化；返回 {evidence, rejected}（rejected 含场外与无效项及原因）。 */
export function normalizeEvidenceList(list, ctx = {}) {
  const evidence = [];
  const rejected = [];
  const arr = Array.isArray(list) ? list : [];
  for (const raw of arr) {
    const r = normalizeEvidence(raw, ctx);
    if (r.ok) evidence.push(r.evidence);
    else rejected.push({ code: r.code, message: r.message, outOfGame: Boolean(r.outOfGame), item: raw });
  }
  return { evidence, rejected };
}

/** 判断一条证据是否是"关于某玩家的行踪"（可用来做时间线/不在场证明推理）。 */
export function isSightingEvidence(ev) {
  if (!ev) return false;
  if (ev.type === EVIDENCE_TYPES.CLUE || ev.type === EVIDENCE_TYPES.OBSERVATION || ev.type === EVIDENCE_TYPES.PROPOSITION) {
    return ev.subjectId != null && ev.time != null && ev.roomId != null;
  }
  if (ev.type === EVIDENCE_TYPES.STATEMENT && ev.claim && ev.claim.type === 'sighting') return true;
  return false;
}

/** 从一条证据抽取"某人在某时出现在某房间"的行踪（包括陈述里的 sighting 主张）。 */
export function sightingOf(ev) {
  if (!isSightingEvidence(ev)) return null;
  if (ev.type === EVIDENCE_TYPES.STATEMENT) {
    const c = ev.claim;
    return {
      evidenceId: ev.id,
      subjectId: c.playerId,
      time: c.time,
      roomId: c.roomId,
      sourceKind: 'statement',
      reliability: ev.credibility ? ev.credibility.score * 0.6 : 0.25,
      evidence: ev,
    };
  }
  return {
    evidenceId: ev.id,
    subjectId: ev.subjectId,
    time: ev.time,
    roomId: ev.roomId,
    sourceKind: ev.type,
    reliability: ev.credibility ? ev.credibility.score : 0.5,
    roleActor: roleClueRole(ev.subjectId),
    evidence: ev,
  };
}

/**
 * 汇总 id → 显示名：players / names / self 依次覆盖（玩家名优先于默认"玩家N"）。
 * 只用于展示与推理文本，不引入任何隐藏信息。
 */
export function resolveNames({ names, players, self } = {}) {
  const out = {};
  if (players && Array.isArray(players)) {
    for (const p of players) {
      if (p == null) continue;
      if (typeof p === 'object') {
        const id = Number(p.playerId ?? p.id ?? p.PlayerId);
        if (Number.isFinite(id) && p.name != null) out[id] = String(p.name);
      }
    }
  }
  if (names && typeof names === 'object') {
    for (const [k, v] of Object.entries(names)) {
      const id = Number(k);
      if (Number.isFinite(id) && v != null) out[id] = String(v);
    }
  }
  if (self && typeof self === 'object' && self.playerId != null && self.name != null) {
    out[Number(self.playerId)] = String(self.name);
  }
  return out;
}

/** 发言里的结构化主张：不在场证明 / 指控 / 身份声称。 */
export function claimsOf(ev) {
  if (!ev || ev.type !== EVIDENCE_TYPES.STATEMENT || !ev.claim) return [];
  return [ev.claim];
}

/**
 * 把矛盾/印证对挂回证据对象（在 evidence 上标注 contradictions / corroborations 的 id 列表）。
 * contradictions 为 [{evidenceIds:[idA,idB], type?, ...}]；corroborations 为 [[idA,idB], ...]。
 * 就地修改 evidence 中的对象（id 不存在的条目忽略），返回 evidence。meeting.js 的检测逻辑调用此函数。
 */
export function annotateContradictions(evidence, contradictions = [], corroborations = []) {
  const byId = new Map((evidence || []).map((e) => [e.id, e]));
  for (const c of contradictions || []) {
    const ids = Array.isArray(c?.evidenceIds) ? c.evidenceIds : [];
    for (const id of ids) {
      const ev = byId.get(id);
      if (!ev) continue;
      if (!ev.contradictions) ev.contradictions = [];
      for (const other of ids) if (other !== id && !ev.contradictions.includes(other)) ev.contradictions.push(other);
    }
  }
  for (const pair of corroborations || []) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [a, b] = pair;
    const ea = byId.get(a);
    const eb = byId.get(b);
    if (ea) { if (!ea.corroborations) ea.corroborations = []; if (!ea.corroborations.includes(b)) ea.corroborations.push(b); }
    if (eb) { if (!eb.corroborations) eb.corroborations = []; if (!eb.corroborations.includes(a)) eb.corroborations.push(a); }
  }
  return evidence;
}

/**
 * 汇总一条证据的新鲜度/来源/可见性/矛盾点，供展示或日志（不引入任何隐藏信息）。
 */
export function describeEvidence(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const bits = [];
  bits.push(`类型=${ev.type}`);
  bits.push(`来源=${ev.type === 'statement' ? '玩家' + ev.speakerId + '发言' : ev.type === 'proposition' ? '玩家' + ev.submittedBy + '的命题' : ev.type === 'photo' ? '玩家' + ev.ownerId + '的照片' : ev.type === 'clue' ? '自己的线索' : ev.type === 'fact' ? '公开事实' : '自己的亲见'}`);
  bits.push(`时间=${ev.time != null ? formatGameTime(ev.time) : '未知'}`);
  bits.push(`可见性=${ev.visibility}`);
  bits.push(`时效=${ev.freshness?.level || 'unknown'}${ev.freshness?.ageSec != null ? `(${ev.freshness.ageSec}s)` : ''}`);
  bits.push(`可信度=${ev.credibility?.score ?? '?'}`);
  bits.push(`可能为假=${ev.canBeFalse === true ? '是' : ev.canBeFalse === false ? '否' : '未知'}`);
  bits.push(`矛盾=${(ev.contradictions || []).length}`);
  return bits.join('，');
}

export default {
  EVIDENCE_KINDS,
  EVIDENCE_TYPES,
  ROLES,
  ROLE_CLUE_IDS,
  normalizeRole,
  roleCapabilities,
  roleClueRole,
  isRoleClueId,
  clueKey,
  normalizeInfo,
  formatGameTime,
  formatProposition,
  classifyOutOfGame,
  filterOutOfGame,
  sanitizeKnownRoles,
  validatePropositionLegality,
  freshnessOf,
  baseCredibility,
  scoreCredibility,
  normalizeEvidence,
  normalizeEvidenceList,
  normalizeClaim,
  isSightingEvidence,
  sightingOf,
  claimsOf,
  resolveNames,
  annotateContradictions,
  describeEvidence,
};
