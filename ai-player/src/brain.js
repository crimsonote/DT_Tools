// ai-player/src/brain.js
// LLM 侧决策策略（纯函数）：分阶段优先级预设、计划 DSL 生成与校验、黑方协作发言模板/顺投计划、
// 白方任务/搜证/求助（help 表情）策略，以及把 meeting.js 的推理报告落成可提交的计划。
// 底层移动/交互/发包由 midcore 的 policies.js + runtime + 模组执行层负责，这里不重复实现。
//
// 计划 DSL 形状（与 protocol.compilePlan 对齐）：
//   计划 {id, priority(0-1000), phase?, conditions?, steps:[step...]}
//   步骤 {t:'say', text, channel?} / {t:'emote', id} / {t:'vote', targetId|skip} /
//        {t:'proposition', info:{playerId,time,roomId}} / {t:'photo', data:{...}} /
//        {t:'goto', x, y} / {t:'interact', targetId, kind?} / {t:'report', victimId} /
//        {t:'wait', ms} / {t:'if', cond, then:[...], else:[...]} / {t:'repeat', count, steps:[...]}
//   注意：intent 的 id 字段（targetId/victimId/emote id/characterId）必须是字符串（protocol.validateIntent 会 trim）。

import {
  ROLES,
  normalizeRole,
  roleCapabilities,
  validatePropositionLegality,
  clueKey,
  formatGameTime,
  formatProposition,
} from './evidence.js';

/** 阶段归一（与 core 的 PHASES 对齐；'pick' 并入 lobby）。 */
export function normalizePhaseLoose(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'lobby';
  if (['lobby', '大厅', 'pick', 'pickcharacter', 'pick_character', '选角', 'ready'].includes(s)) return 'lobby';
  if (['survive', 'survival', '生存', '生存期'].includes(s)) return 'survive';
  if (['detective', 'investigation', '调查', '调查期'].includes(s)) return 'detective';
  if (['trial', 'meeting', '会议', '裁判', '审判', 'vote'].includes(s)) return 'trial';
  if (['ended', 'end', 'result', 'totalresult', '结算', '结束'].includes(s)) return 'ended';
  return 'lobby';
}

/**
 * 分阶段优先级预设（0–1000，数值越大越优先）。
 * 供 LLM 参考，也用于自动计划的 priority；与 core 的调度器配合（高优先级抢占低优先级）。
 */
export const PHASE_PRIORITIES = Object.freeze({
  lobby: {
    white: [
      { key: 'ready', priority: 700, label: '准备/选角', hint: '选好角色后尽快 ready；等待房主开始' },
      { key: 'say', priority: 200, label: '大厅社交', hint: '可选；不要泄露自己的私有信息' },
    ],
    black: [
      { key: 'ready', priority: 700, label: '准备/选角', hint: '选好角色并 ready' },
      { key: 'say', priority: 200, label: '大厅社交', hint: '可选；保持低调' },
    ],
    mastermind: [
      { key: 'ready', priority: 700, label: '准备/选角', hint: '选好角色并 ready' },
      { key: 'say', priority: 200, label: '大厅社交', hint: '可选；保持低调' },
    ],
  },
  survive: {
    white: [
      { key: 'report_corpse', priority: 950, label: '发现尸体立即报告', hint: '报告尸体进入调查/会议，避免黑方继续出刀' },
      { key: 'survive', priority: 850, label: '保命/远离黑方', hint: '不要落单；必要时用 help 表情向队友求助' },
      { key: 'quest', priority: 700, label: '做任务/推进班级活动', hint: '完成任务是白方的主要胜利途径' },
      { key: 'help', priority: 500, label: '求助（help 表情 + 喊话）', hint: '迷路/被追/发现可疑人员时呼救' },
      { key: 'record', priority: 300, label: '记时间线', hint: '记住谁在哪、谁拿了刀，为会议准备证据' },
    ],
    black: [
      { key: 'kill', priority: 900, label: '把握出刀窗口', hint: '找落单的白方，注意冷却与见证人' },
      { key: 'hide_identity', priority: 750, label: '伪装/撤离现场', hint: '不要被看到持刀；制造不在场证明' },
      { key: 'team_sync', priority: 600, label: '与黑幕配合', hint: '黑幕存活时通过秘密频道/团队板协调；不要暴露队友' },
      { key: 'destroy_evidence', priority: 550, label: '处理证据/时间线', hint: '按策略销毁证据；不要与公开线索冲突' },
    ],
    mastermind: [
      { key: 'assist_black', priority: 850, label: '协助黑方', hint: '替黑方取/转刀、制造混乱；不要自己被投出' },
      { key: 'sabotage', priority: 700, label: '破坏白方进度', hint: '断电/销毁证据等（按本局可用手段）' },
      { key: 'hide_identity', priority: 650, label: '隐藏黑幕身份', hint: '不要被看到在破坏点附近' },
    ],
  },
  detective: {
    white: [
      { key: 'search_clue', priority: 900, label: '搜证（扫描设备/尸体）', hint: '在调查结束前尽量多拿线索并记住时间/房间' },
      { key: 'report_corpse', priority: 880, label: '报告尸体', hint: '未报告时优先报告；报告后进入会议' },
      { key: 'help', priority: 600, label: '求助（help 表情）', hint: '找不到调查目标或怀疑被跟踪时向队友求助' },
      { key: 'prepare_trial', priority: 550, label: '整理会议发言', hint: '按 who/time/room 整理线索，准备追问' },
    ],
    black: [
      { key: 'destroy_evidence', priority: 880, label: '销毁/干扰证据', hint: '优先处理会指向自己的线索' },
      { key: 'photo', priority: 650, label: '准备伪证/照片', hint: '黑方可伪造照片与命题；但不要与公开时间线冲突' },
      { key: 'team_sync', priority: 620, label: '与黑幕对表', hint: '统一口径与投票目标' },
    ],
    mastermind: [
      { key: 'sabotage', priority: 850, label: '继续破坏/干扰', hint: '按本局手段干扰搜证' },
      { key: 'hide_identity', priority: 700, label: '隐藏身份', hint: '避免被线索留痕指向' },
      { key: 'team_sync', priority: 600, label: '与黑方对表', hint: '统一口径' },
    ],
  },
  trial: {
    white: [
      { key: 'speak_evidence', priority: 900, label: '公开时间线/证据', hint: '用合法的线索、照片、命题核对不在场证明' },
      { key: 'ask', priority: 850, label: '追问矛盾点', hint: '优先追问被推翻的不在场声明、时间线冲突' },
      { key: 'vote', priority: 950, label: '归票黑方', hint: '投票前复核证据与票型；投出黑方白方即胜，注意别分票/平票' },
    ],
    black: [
      { key: 'deflect', priority: 880, label: '引导怀疑到白方', hint: '把焦点引向公开嫌疑最高的白方；不要暴露队友' },
      { key: 'fake_evidence', priority: 700, label: '必要时伪造命题/照片', hint: '黑方可伪造，但被矛盾拆穿会直接暴露' },
      { key: 'vote_follow', priority: 920, label: '顺投（跟票替罪羊）', hint: '按团队顺序：默认黑幕先投、黑方跟投同一目标' },
    ],
    mastermind: [
      { key: 'deflect', priority: 880, label: '引导怀疑到白方', hint: '只发言/投票；不能伪造命题与照片' },
      { key: 'stay_silent', priority: 820, label: '无合法命题时沉默', hint: '黑幕不能提交无依据命题；没有本人/持有线索的命题就不提' },
      { key: 'vote_follow', priority: 900, label: '顺投/先投替罪羊', hint: '黑幕首轮可先投替罪羊，黑方跟投；第二轮黑幕不可被投' },
    ],
  },
  ended: {
    white: [],
    black: [],
    mastermind: [],
  },
});

/** 取某阶段某角色的优先级列表（已按 priority 降序）；未知角色当白方。 */
export function getPhasePriorities(role, phase) {
  const r = normalizeRole(role) || ROLES.WHITE;
  const p = normalizePhaseLoose(phase);
  const list = (PHASE_PRIORITIES[p] && PHASE_PRIORITIES[p][r]) || [];
  return [...list].sort((a, b) => b.priority - a.priority);
}

/** 把优先级列表转成 LLM 可读的简短说明（用于系统提示/上下文）。 */
export function describePhasePriorities(role, phase) {
  const list = getPhasePriorities(role, phase);
  if (!list.length) return '（当前阶段无预设优先级）';
  return list.map((x) => `- [${x.priority}] ${x.label}：${x.hint}`).join('\n');
}

// ---------------------------------------------------------------------------
// 发言模板（黑方协作 / 白方）
// ---------------------------------------------------------------------------

export const TALK_TEMPLATES = Object.freeze({
  blackFrame: (targetName, reason = '') => `我整理了一下公开信息：${reason ? reason + '。' : ''}${targetName} 的嫌疑最大，我这一轮投 ${targetName}。`,
  blackDeflect: (targetName, reason = '') => `大家先别急着投别人。${reason ? reason + '。' : ''}我觉得 ${targetName} 的时间线最对不上，建议先集中问他。`,
  mastermindDeflect: (targetName, reason = '') => `我这边看到的公开线索里，${targetName} 最可疑${reason ? `（${reason}）` : ''}。我投 ${targetName}。`,
  defendPartner: (partnerName, reason = '') => `我不觉得 ${partnerName} 有问题${reason ? `，${reason}` : ''}。把票投给 ${partnerName} 可能会让真正的黑方得利。`,
  blackAlibi: (timeText, roomId) => `我 ${timeText} 一直在房间 ${roomId}，没有离开过。`,
  whiteAccuse: (targetName, reason = '') => `根据目前的时间线${reason ? `（${reason}）` : ''}，我投 ${targetName}。如果有人能推翻请现在说。`,
  whiteAsk: (targetName, timeText, roomText) => `${targetName}，${timeText} 你在哪个房间？${roomText ? `有人说你出现在 ${roomText}，能解释一下吗？` : '有没有人能证明？'}`,
  whiteHelp: (need = '有人能告诉我线索/任务点在哪里吗？') => need,
});

/**
 * 黑方协作（发言）计划：黑方或黑幕把怀疑引向替罪羊，必要时替队友辩护。
 * 返回 {ok, steps, talk, notes}；steps 为 say 步骤（可交给 decisionsToPlan 或直接作为计划 steps）。
 */
export function blackTeamTalkPlan({ role, targetId, targetName, partnerId, partnerName, reason = '', mode = 'frame', withVote = false, round = 1, round2MastermindId = null } = {}) {
  const r = normalizeRole(role);
  const notes = [];
  if (r !== ROLES.BLACK && r !== ROLES.MASTERMIND) {
    return { ok: false, error: 'not_black_team', message: '只有黑方/黑幕使用黑方协作话术', steps: [], talk: null, notes };
  }
  const target = targetName || (targetId != null ? `玩家${targetId}` : '嫌疑人');
  const name = partnerName || (partnerId != null ? `玩家${partnerId}` : '队友');
  const talk = [];
  if (mode === 'defend') {
    talk.push(TALK_TEMPLATES.defendPartner(name, reason));
    if (partnerId != null) notes.push(`点名维护队友 ${name}（玩家 ${partnerId}）可能把两人的票绑在一起，仅在队友已被怀疑时使用`);
  } else {
    talk.push(r === ROLES.MASTERMIND ? TALK_TEMPLATES.mastermindDeflect(target, reason) : TALK_TEMPLATES.blackFrame(target, reason));
    if (targetId == null) notes.push('未给出替罪羊 targetId：先由 meeting 报告或公开信息确定目标再发言');
  }
  if (mode === 'frame' && partnerId != null && partnerId === targetId) {
    return { ok: false, error: 'target_is_partner', message: '不能把怀疑引向自己的队友', steps: [], talk: null, notes };
  }
  const steps = talk.map((text) => ({ t: 'say', text }));
  if (withVote && targetId != null) {
    if (round >= 2 && round2MastermindId != null && Number(round2MastermindId) === Number(targetId)) {
      notes.push('第二轮黑幕不可被投：目标不能是黑幕，已跳过投票步');
    } else {
      steps.push({ t: 'vote', targetId: String(targetId) });
    }
  }
  return { ok: true, steps, talk: talk.join('\n'), notes };
}

/**
 * 白方求助策略：使用 help 表情（intent 动作 emote{id:'help'}）+ 可选喊话。
 * 触发条件：显式求助信号（state.help.needed / state.lost / state.inDanger）或 opts.force；
 * 没有可用帮助动作的阶段（会议阶段不允许 emote）会退化为只喊话。
 */
export function planHelp(state = {}, opts = {}) {
  const phase = normalizePhaseLoose(opts.phase ?? state.phase);
  const role = normalizeRole(opts.role ?? state?.self?.role) || ROLES.WHITE;
  const help = state.help && typeof state.help === 'object' ? state.help : {};
  const inTrial = phase === 'trial';
  const inEnded = phase === 'ended';
  const needed = opts.force === true || help.needed === true || state.lost === true || state.inDanger === true || state?.help?.reason != null;
  if (role !== ROLES.WHITE) return { ok: false, needHelp: false, steps: [], reason: '只有白方使用求助策略' };
  if (inEnded) return { ok: false, needHelp: false, steps: [], reason: '已结算，不能求助' };
  if (!needed) return { ok: false, needHelp: false, steps: [], reason: '未检测到求助信号（可传 force:true 强制）' };
  const text = typeof help.text === 'string' && help.text.trim() ? help.text.trim() : (opts.text || TALK_TEMPLATES.whiteHelp());
  const emoteId = String(opts.helpEmoteId ?? help.emoteId ?? 'help');
  const steps = [];
  const notes = [];
  if (inTrial) {
    notes.push('会议阶段不允许 emote，只发喊话');
  } else if (opts.includeEmote !== false) {
    // 与 compilePlan 对齐：顶层 id 会被当作步骤 id，emote 的参数必须放在 data 里。
    steps.push({ t: 'emote', data: { id: emoteId } });
  }
  if (opts.includeSay !== false) steps.push({ t: 'say', text, channel: 'public' });
  return { ok: steps.length > 0, needHelp: true, steps, talk: text, notes, reason: help.reason || opts.reason || '白方求助：用 help 表情与喊话吸引队友/征集线索' };
}

/**
 * 白方任务/搜证计划：根据 state 里给出的目标点（objective/device/corpse）生成 goto→interact/report 步骤。
 * 不自行寻路（goto 由 compilePlan 在给 map/from 时拆 waypoints；否则编译成单步 moveTo）。
 * state 可用字段：objectives:[{id,x,y,kind?,label?}]、search:{nextDevice:{id,x,y}}、corpses:[{victimId,x,y,reported?}]、
 *                self.pos:{x,y}、phase、help。
 */
export function planWhiteField(state = {}, opts = {}) {
  const phase = normalizePhaseLoose(opts.phase ?? state.phase);
  const role = normalizeRole(opts.role ?? state?.self?.role) || ROLES.WHITE;
  const steps = [];
  const notes = [];
  if (role !== ROLES.WHITE) return { ok: false, steps, notes: ['只有白方使用任务/搜证计划'], objective: null };
  if (phase === 'ended' || phase === 'trial' || phase === 'lobby') return { ok: false, steps, notes: [`阶段 ${phase} 不走任务/搜证计划`], objective: null };
  const selfPos = state?.self?.pos;
  const posOf = (target) => {
    if (!target) return null;
    const x = target.x ?? target.pos?.x;
    const y = target.y ?? target.pos?.y;
    return Number.isFinite(Number(x)) && Number.isFinite(Number(y)) ? { x: Number(x), y: Number(y) } : null;
  };
  const gotoStep = (target, id) => {
    const pos = posOf(target);
    if (!pos) return null;
    // 已在目标附近时不必移动（默认 0.75 单位内）
    if (selfPos && Number.isFinite(Number(selfPos.x)) && Number.isFinite(Number(selfPos.y))) {
      const d = Math.hypot(Number(selfPos.x) - pos.x, Number(selfPos.y) - pos.y);
      if (d <= (opts.arriveRadius ?? 0.75)) return null;
    }
    return { t: 'goto', x: pos.x, y: pos.y, id };
  };

  // 1) 可报告尸体优先
  const corpses = Array.isArray(state.corpses) ? state.corpses : [];
  const reportable = corpses.find((c) => c && c.reported !== true && c.victimId != null && (!c.reportable === false || c.reportable === true || c.found === true)) || corpses.find((c) => c && c.reported !== true && c.victimId != null);
  if (reportable && opts.allowReport !== false) {
    const g = gotoStep(reportable, 'goto-corpse');
    if (g) steps.push(g);
    steps.push({ t: 'report', victimId: String(reportable.victimId) });
    return { ok: steps.length > 0, steps, notes: ['发现可报告尸体：先靠近/报告（若 moveTo 失败可只发 report）'], objective: { kind: 'report', victimId: reportable.victimId } };
  }
  // 2) 调查阶段优先搜证（搜索设备/目标点）
  if (phase === 'detective' && state.search && state.search.nextDevice) {
    const dev = state.search.nextDevice;
    const g = gotoStep(dev, 'goto-search');
    if (g) steps.push(g);
    if (dev.id != null) steps.push({ t: 'interact', targetId: String(dev.id), kind: 'scan' });
    return { ok: steps.length > 0, steps, notes: ['调查阶段：靠近并扫描下一台设备'], objective: { kind: 'search', targetId: dev.id } };
  }
  // 3) 任务目标（生存阶段）
  const objectives = Array.isArray(state.objectives) ? state.objectives : [];
  const obj = objectives.find((o) => o && (o.active !== false) && (o.x != null || o.pos));
  if (obj) {
    const g = gotoStep(obj, 'goto-objective');
    if (g) steps.push(g);
    if (obj.id != null) steps.push({ t: 'interact', targetId: String(obj.id) });
    return { ok: steps.length > 0, steps, notes: ['前往当前任务目标并交互'], objective: { kind: 'quest', targetId: obj.id } };
  }
  // 4) 没有目标：白方可求助
  if (phase === 'survive' || phase === 'detective') {
    const help = planHelp({ ...state, help: { needed: true, reason: '没有可用任务/搜索目标' } }, { phase, role: ROLES.WHITE, ...opts });
    if (help.ok) return { ok: true, steps: help.steps, notes: [...help.notes, '没有可用目标，已改为求助'], objective: { kind: 'help' } };
  }
  return { ok: false, steps, notes: ['当前没有可用目标（objectives/search/corpses 为空）'], objective: null };
}

// ---------------------------------------------------------------------------
// 决策 → 计划 DSL（校验并规范化）
// ---------------------------------------------------------------------------

const VALID_ACTIONS = new Set([
  'say', 'emote', 'photo', 'proposition', 'vote', 'ready', 'pick', 'moveTo', 'goto', 'stop',
  'interact', 'press', 'tablet', 'attack', 'useSkill', 'carryCorpse', 'putCorpse', 'report', 'discover', 'destroyEvidence', 'dropItem', 'wait',
]);
const TRIAL_ACTIONS = new Set(['say', 'vote', 'proposition', 'photo', 'wait']);
const LOBBY_ACTIONS = new Set(['pick', 'ready', 'say', 'emote', 'wait', 'moveTo', 'goto', 'stop', 'press', 'photo', 'tablet']);
const STEP_ORDER = [
  'pick', 'ready', 'emote', 'say', 'proposition', 'photo', 'report', 'discover', 'destroyEvidence',
  'carryCorpse', 'putCorpse', 'interact', 'press', 'tablet', 'attack', 'useSkill', 'dropItem', 'moveTo', 'goto', 'stop', 'vote', 'wait',
];

function cleanChatText(text, max = 240) {
  // 去掉控制字符与换行，控制长度；富文本由 runtime 再脱敏。
  let s = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if ([...s].length > max) s = [...s].slice(0, max - 1).join('') + '…';
  return s;
}

function coerceId(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s.length ? s : null;
}

/**
 * 把 LLM 的结构化决定（decisions）转成经过规则校验的计划。
 * decisions 支持对象或数组：
 *   { say: '文本'|{text, channel?}, emote: 'help'|{id}, vote: {targetId}|'3'|{skip:true},
 *     proposition: {info:{playerId,time,roomId}}|{playerId,time,roomId}, photo: {...}, pick: {characterId},
 *     ready: true, moveTo: {x,y}, goto: {x,y}, interact: {targetId,kind?}, press: {key:'E'|'Q',targetId?}, report: {victimId},
 *     wait: {ms}, ... }
 * 或数组：[{t:'say', text:'...'}, ...]
 * opts: { id?, priority?, phase?, role, selfId?, clueKeys?: string[]|Set, mastermindId?, round?: 1|2,
 *         conditions?, maxSteps?, notes? }
 * 返回 { ok, plan, errors:[{index, code, message, action}], warnings }
 */
export function decisionsToPlan(decisions, opts = {}) {
  const role = normalizeRole(opts.role) || ROLES.WHITE;
  const phase = normalizePhaseLoose(opts.phase);
  const caps = roleCapabilities(role);
  const errors = [];
  const warnings = [];
  const phaseAllowed = (action) => {
    if (phase === 'trial') return TRIAL_ACTIONS.has(action);
    if (phase === 'lobby') return LOBBY_ACTIONS.has(action);
    if (phase === 'ended') return false;
    return action !== 'goto' || true;
  };

  // 归一成 [{action, data, index}]
  let rawSteps = [];
  if (Array.isArray(decisions)) {
    for (const d of decisions) {
      if (!d || typeof d !== 'object') { rawSteps.push({ action: null, data: null, raw: d }); continue; }
      const action = d.t ?? d.action ?? d.type ?? null;
      rawSteps.push({ action, data: d, raw: d });
    }
  } else if (decisions && typeof decisions === 'object') {
    // 支持 {steps:[...]} 形式
    if (Array.isArray(decisions.steps)) {
      for (const d of decisions.steps) {
        if (!d || typeof d !== 'object') { rawSteps.push({ action: null, data: null, raw: d }); continue; }
        rawSteps.push({ action: d.t ?? d.action ?? d.type ?? null, data: d, raw: d });
      }
    } else {
      for (const [k, v] of Object.entries(decisions)) {
        if (v === undefined || v === null || v === false) continue;
        if (Array.isArray(v) && k !== 'then' && k !== 'else') {
          for (const item of v) rawSteps.push({ action: k, data: item, raw: item });
        } else rawSteps.push({ action: k, data: v, raw: v });
      }
    }
  } else {
    errors.push({ index: -1, code: 'invalid_decisions', message: 'decisions 必须是对象或数组' });
  }

  const out = [];
  const push = (action, data, index, extra = {}) => {
    if (!VALID_ACTIONS.has(action)) { errors.push({ index, code: 'unknown_action', message: `未知动作 ${String(action)}`, action }); return; }
    if (!phaseAllowed(action)) { errors.push({ index, code: 'phase_forbidden', message: `阶段 ${phase} 不允许动作 ${action}`, action }); return; }
    if (!caps.black && (action === 'attack')) { errors.push({ index, code: 'role_forbidden', message: '只有黑方（持刀者）可以攻击', action }); return; }
    if (out.length >= (opts.maxSteps ?? 64)) { errors.push({ index, code: 'too_many_steps', message: '计划步骤过多', action }); return; }
    out.push({ ...extra, t: action, ...data });
  };

  rawSteps.forEach(({ action, data, raw }, index) => {
    if (typeof action !== 'string') { errors.push({ index, code: 'invalid_step', message: '步骤缺少动作字段 t/action/type' }); return; }
    switch (action) {
      case 'say': {
        const text = cleanChatText(typeof data === 'string' ? data : (data.text ?? ''), 240);
        if (!text) { errors.push({ index, code: 'empty_text', message: 'say 需要非空文本', action }); return; }
        const channel = data && typeof data === 'object' && (data.channel === 'team' || data.channel === 'public') ? data.channel : 'public';
        if (channel === 'team' && role === ROLES.WHITE) { errors.push({ index, code: 'channel_forbidden', message: '白方不能使用队伍频道', action }); return; }
        push('say', { text, channel }, index);
        return;
      }
      case 'emote': {
        const src = typeof data === 'string' || typeof data === 'number'
          ? data
          : (data.id ?? data.emoteId ?? data.emote ?? data.data?.id ?? data.data?.emoteId);
        const id = coerceId(src);
        if (!id) { errors.push({ index, code: 'missing_emote_id', message: 'emote 需要表情 id', action }); return; }
        // 用 data 包裹：compilePlan 把顶层 id 当作步骤 id（RESERVED_STEP_KEYS），不能平铺。
        push('emote', { data: { id } }, index);
        return;
      }
      case 'vote': {
        const isObj = data && typeof data === 'object';
        const skip = isObj && data.skip === true;
        if (skip) { push('vote', { skip: true }, index); return; }
        const targetId = coerceId(isObj ? (data.targetId ?? data.target) : data);
        if (!targetId) { errors.push({ index, code: 'missing_target', message: 'vote 需要 targetId 或 skip:true', action }); return; }
        if (opts.selfId != null && targetId === String(opts.selfId)) { errors.push({ index, code: 'self_vote', message: '不建议投票给自己', action }); return; }
        if (Number(opts.round ?? 1) >= 2 && opts.mastermindId != null && targetId === String(opts.mastermindId)) {
          errors.push({ index, code: 'mastermind_not_votable_round2', message: '第二轮（黑幕二次投票）黑幕不可被投', action }); return;
        }
        push('vote', { targetId }, index);
        return;
      }
      case 'proposition': {
        const infoRaw = data && typeof data === 'object' ? (data.info ?? (data.playerId != null && data.time != null && data.roomId != null ? data : null)) : null;
        if (!infoRaw || infoRaw.playerId == null || infoRaw.time == null || infoRaw.roomId == null) {
          errors.push({ index, code: 'invalid_proposition', message: 'proposition 需要 info{playerId,time,roomId}', action }); return;
        }
        const info = { playerId: Number(infoRaw.playerId), time: Number(infoRaw.time), roomId: Number(infoRaw.roomId) };
        if (![info.playerId, info.time, info.roomId].every(Number.isFinite)) { errors.push({ index, code: 'invalid_proposition', message: '命题的 playerId/time/roomId 必须是数字', action }); return; }
        // 命题是否被服务端接受（本人 / 黑方 / 服务端 ClueExists）由服务端判定；这里只做结构校验。
        // 本地线索列表查不到时最多给 warning，不硬拒绝：服务端 ClueExists 检查所有设备的真实线索，可能仍然接受。
        const legality = validatePropositionLegality({ role, submitterId: opts.selfId ?? null, info, clueKeys: opts.clueKeys || [] });
        if (legality.legal !== true) warnings.push(`命题本地未确认合法（${legality.code}）：${legality.reason}`);
        push('proposition', { info }, index);
        return;
      }
      case 'photo': {
        const obj = data && typeof data === 'object' ? data : {};
        const forged = obj.forged === true;
        if (forged) { errors.push({ index, code: 'photo_forge_unimplemented', message: '阶段1不支持伪造照片，需要独立的伪造剪影流程', action }); return; }
        const payload = obj.data && typeof obj.data === 'object' ? obj.data : (() => { const c = { ...obj }; delete c.t; delete c.action; delete c.type; return c; })();
        push('photo', { data: payload }, index);
        return;
      }
      case 'pick': {
        const cid = coerceId(data && typeof data === 'object' ? (data.characterId ?? data.id) : data);
        if (!cid) { errors.push({ index, code: 'missing_character', message: 'pick 需要 characterId', action }); return; }
        push('pick', { characterId: cid }, index);
        return;
      }
      case 'ready': {
        const flag = data && typeof data === 'object' ? data.ready !== false : data !== false;
        push('ready', { ready: flag }, index);
        return;
      }
      case 'moveTo':
      case 'goto': {
        const x = Number(data && typeof data === 'object' ? (data.x ?? data.to?.x ?? data.data?.x) : NaN);
        const y = Number(data && typeof data === 'object' ? (data.y ?? data.to?.y ?? data.data?.y) : NaN);
        if (!Number.isFinite(x) || !Number.isFinite(y)) { errors.push({ index, code: 'invalid_coords', message: `${action} 需要数值坐标 x/y`, action }); return; }
        if (action === 'goto') push('goto', { x, y }, index);
        else push('moveTo', { x, y }, index);
        return;
      }
      case 'interact': {
        const targetId = coerceId(data && typeof data === 'object' ? (data.targetId ?? data.target) : data);
        if (!targetId) { errors.push({ index, code: 'missing_target', message: 'interact 需要 targetId', action }); return; }
        const extra = {};
        if (data && typeof data === 'object' && data.kind) extra.kind = String(data.kind);
        push('interact', { targetId, ...extra }, index);
        return;
      }
      case 'press': {
        // 按键交互：key 缺省为 E（方便 LLM 只写 press: {targetId}），仅允许 E/Q（不区分大小写）
        const obj = data && typeof data === 'object' ? data : {};
        const rawKey = (typeof data === 'string' || typeof data === 'number')
          ? data
          : (obj.key ?? obj.press ?? obj.k ?? obj.data?.key ?? 'E');
        const key = String(rawKey ?? 'E').trim().toUpperCase();
        if (key !== 'E' && key !== 'Q') {
          errors.push({ index, code: 'invalid_press_key', message: 'press 的 key 只能是 E 或 Q', action });
          return;
        }
        const targetId = coerceId(typeof data === 'string' || typeof data === 'number'
          ? undefined
          : (obj.targetId ?? obj.deviceId ?? obj.target ?? obj.data?.targetId));
        const pressData = { key };
        if (targetId) pressData.targetId = targetId;
        for (const name of ['index', 'color']) {
          const raw = obj[name] ?? obj.data?.[name];
          if (raw === undefined || raw === null || raw === '') continue;
          const value = Number(raw);
          if (!Number.isInteger(value) || value < 0 || value > 31) {
            errors.push({ index, code: `invalid_press_${name}`, message: `press 的 ${name} 必须是 0-31 的整数`, action });
          } else {
            pressData[name] = value;
          }
        }
        push('press', pressData, index);
        return;
      }
      case 'attack': {
        const targetId = coerceId(data && typeof data === 'object' ? (data.targetId ?? data.target) : data);
        if (!targetId) { errors.push({ index, code: 'missing_target', message: 'attack 需要 targetId', action }); return; }
        push('attack', { targetId }, index);
        return;
      }
      case 'report':
      case 'discover': {
        const victimId = coerceId(data && typeof data === 'object' ? (data.victimId ?? data.targetId ?? data.playerId) : data);
        if (!victimId) { errors.push({ index, code: 'missing_victim', message: `${action} 需要 victimId`, action }); return; }
        push(action, { victimId }, index);
        return;
      }
      case 'carryCorpse': {
        const victimId = coerceId(data && typeof data === 'object' ? (data.victimId ?? data.targetId) : data);
        if (!victimId) { errors.push({ index, code: 'missing_victim', message: 'carryCorpse 需要 victimId', action }); return; }
        push('carryCorpse', { victimId }, index);
        return;
      }
      case 'putCorpse':
      case 'dropItem':
      case 'stop': {
        push(action, {}, index);
        return;
      }
      case 'tablet': {
        push('tablet', { data: {} }, index);
        return;
      }
      case 'destroyEvidence': {
        const extra = {};
        if (data && typeof data === 'object' && data.clueId != null) extra.clueId = coerceId(data.clueId);
        push('destroyEvidence', extra, index);
        return;
      }
      case 'useSkill': {
        const payload = data && typeof data === 'object' ? (data.data && typeof data.data === 'object' ? data.data : (() => { const c = { ...data }; delete c.t; delete c.action; delete c.type; return c; })()) : {};
        push('useSkill', { data: payload }, index);
        return;
      }
      case 'wait': {
        const ms = Number(data && typeof data === 'object' ? (data.ms ?? data.wait ?? data.time) : data);
        if (!Number.isFinite(ms) || ms < 0 || ms > 60000) { errors.push({ index, code: 'invalid_wait', message: 'wait 需要 0–60000 的毫秒数', action }); return; }
        push('wait', { ms: Math.floor(ms) }, index);
        return;
      }
      default:
        errors.push({ index, code: 'unknown_action', message: `未知动作 ${action}`, action });
    }
  });

  // 稳定排序：按动作的推荐顺序（投票靠后，wait 最后），同动作保持原顺序。
  const indexed = out.map((s, i) => ({ s, i }));
  indexed.sort((a, b) => (STEP_ORDER.indexOf(a.s.t) - STEP_ORDER.indexOf(b.s.t)) || (a.i - b.i));
  const steps = indexed.map((x) => x.s).filter((s) => !(s.t === 'vote' && s.skip === true && out.some((x) => x.t === 'vote' && x.targetId)));
  const id = opts.id || `brain.${phase}.${role}.${opts.purpose || 'plan'}`;
  const priority = Number.isFinite(Number(opts.priority)) ? Math.max(0, Math.min(1000, Math.floor(Number(opts.priority)))) : 500;
  const plan = {
    id: String(id).slice(0, 80),
    priority,
    phase: opts.phasePool || (phase === 'ended' ? 'ended' : phase),
    steps,
  };
  if (opts.conditions) plan.conditions = opts.conditions;
  return { ok: errors.length === 0 && steps.length > 0 && rawSteps.length > 0, plan, steps, errors, warnings };
}

/**
 * 把 meeting.analyzeMeeting 的报告落成一份会议计划：
 * 发言 → 命题（若建议且合法）→ 照片（若建议且非伪造/或黑方）→ 投票。
 * opts: { id?, priority?, canSay?, canProposition?, canPhoto?, canVote?, includeForged? }
 */
export function meetingReportToPlan(report, opts = {}) {
  const self = report?.self || {};
  const role = self.role || 'white';
  const phase = 'trial';
  const decisions = [];
  const notes = [];
  if (!report || !report.ok) return { ok: false, error: 'invalid_report', message: '需要 analyzeMeeting 的报告', plan: null, errors: [{ code: 'invalid_report' }], warnings: [] };

  const sayText = report.actionSuggestions?.statement?.text;
  if (sayText && opts.canSay !== false) decisions.push({ t: 'say', text: cleanChatText(sayText, 240), channel: 'public' });

  const prop = report.actionSuggestions?.proposition;
  if (prop && !prop.skip && prop.info && opts.canProposition !== false) {
    if (prop.forged && opts.includeForged === false) notes.push('已按 opts.includeForged=false 跳过伪造命题');
    else decisions.push({ t: 'proposition', info: prop.info });
  }
  const photo = report.actionSuggestions?.photo;
  if (photo && !photo.skip && photo.photo && opts.canPhoto !== false) {
    if (photo.photo.forged && opts.includeForged === false) notes.push('已按 opts.includeForged=false 跳过伪造照片');
    else decisions.push({ t: 'photo', forged: Boolean(photo.photo.forged), data: photo.photo });
  }
  const round = report.round?.index ?? 1;
  const vote = report.vote;
  if (vote && vote.targetId != null && opts.canVote !== false) {
    decisions.push({ t: 'vote', targetId: String(vote.targetId) });
  } else if (vote && vote.targetId == null && (report.voteStrategy?.blackTeam || report.voteStrategy?.blackTeam == null)) {
    notes.push('报告未给出投票目标：本轮不生成投票步骤');
  }

  // 报告建议的命题若合法且非伪造，把它的三元组作为合法线索键传入（白方/黑幕的命题据此通过规则校验）。
  const autoClueKeys = prop && prop.info && prop.legal && !prop.forged ? [clueKey(prop.info)] : [];
  const clueKeys = [...(opts.clueKeys || []), ...autoClueKeys];

  const got = decisionsToPlan(decisions, {
    id: opts.id || `meeting.${phase}.${role}.r${round}`,
    priority: opts.priority ?? 920,
    phase,
    role,
    selfId: self.playerId,
    clueKeys,
    round,
    mastermindId: report.round?.mastermindBarred ? report.roles?.inferredMastermindId : opts.mastermindId,
    maxSteps: opts.maxSteps ?? 16,
  });
  // meetingReportToPlan 的关键校验：白/黑幕命题合法性已由 decisionsToPlan 把关；
  // 若某一步（例如伪造命题）被拒，其余步骤仍应可用：逐条筛选重新生成。
  if (!got.ok) {
    const errors = got.errors || [];
    const kept = decisions.filter((d, i) => !errors.some((e) => e.index === i));
    // 按 actions 重新校验一次；保留未被拒的动作（通过简单重试）
    const retryErrors = errors.filter((e) => e.action !== 'proposition' && e.action !== 'photo');
    if (retryErrors.length === 0 && kept.length > 0) {
      const second = decisionsToPlan(kept, {
        id: opts.id || `meeting.${phase}.${role}.r${round}`, priority: opts.priority ?? 920, phase, role,
        selfId: self.playerId, clueKeys, round, mastermindId: opts.mastermindId, maxSteps: opts.maxSteps ?? 16,
      });
      if (second.ok) return { ...second, warnings: [...second.warnings, ...errors.map((e) => `已跳过不允许的动作 ${e.action}: ${e.message}`)], notes };
    }
    return { ...got, notes };
  }
  return { ...got, notes };
}

/**
 * 自动计划（纯函数）：按当前阶段/角色给出一个可提交的默认计划（LLM 不可用时的兜底，或供 LLM 参考）。
 * state 形如观察视图，也可带 extra 字段：trial:{report|meetingReport|voteTargetId|sayText}、objectives、search、corpses、help。
 * opts: { role?, selfId?, clueKeys?, id?, priority? }
 * 返回 { ok, plan, errors, warnings, notes, help }
 */
export function buildAutoPlan(state = {}, opts = {}) {
  const phase = normalizePhaseLoose(opts.phase ?? state.phase);
  const role = normalizeRole(opts.role ?? state?.self?.role ?? state?.role) || ROLES.WHITE;
  const selfId = opts.selfId ?? state?.self?.playerId ?? state?.playerId ?? null;
  const notes = [];
  const errors = [];
  let decisions = [];
  let priority = 500;
  let purpose = 'auto';

  if (phase === 'lobby') {
    priority = 700;
    if (state.lobby && state.lobby.characterId != null && state.lobby.picked !== true) decisions.push({ t: 'pick', characterId: String(state.lobby.characterId) });
    if (state.lobby && state.lobby.ready !== true) decisions.push({ t: 'ready', ready: true });
    purpose = 'lobby';
  } else if (phase === 'trial') {
    priority = 920;
    purpose = 'trial';
    if (state.trial && state.trial.report && state.trial.report.ok) {
      const got = meetingReportToPlan(state.trial.report, { id: opts.id, priority, clueKeys: opts.clueKeys, canSay: state.trial.canSay, canVote: state.trial.canVote, canProposition: state.trial.canProposition, canPhoto: state.trial.canPhoto });
      return { ...got, notes: [...(got.notes || []), '会议计划来自 meeting 报告'] };
    }
    const t = state.trial && typeof state.trial === 'object' ? state.trial : {};
    const sayText = t.sayText || (t.statement && t.statement.text);
    if (sayText) decisions.push({ t: 'say', text: cleanChatText(sayText, 240) });
    if (t.proposition && t.proposition.info) decisions.push({ t: 'proposition', info: t.proposition.info });
    const voteTarget = t.voteTargetId ?? (t.vote && t.vote.targetId) ?? null;
    if (voteTarget != null) decisions.push({ t: 'vote', targetId: String(voteTarget) });
    if (t.skipVote === true && voteTarget == null) decisions.push({ t: 'vote', skip: true });
    if (!decisions.length) notes.push('会议阶段没有可执行的决定（缺 trial.report / trial.sayText / trial.voteTargetId）');
  } else if (phase === 'survive' || phase === 'detective') {
    if (role === ROLES.WHITE) {
      const field = planWhiteField(state, { role, phase, ...opts });
      decisions = field.steps;
      notes.push(...field.notes);
      priority = field.objective?.kind === 'report' ? 950 : field.objective?.kind === 'help' ? 500 : field.objective?.kind === 'search' ? 900 : 700;
      purpose = 'field';
    } else {
      // 黑方/黑幕：只有显式给出目标时才自动行动（不在这里重复 policies.js 的击杀/破坏策略）。
      const b = state.black && typeof state.black === 'object' ? state.black : {};
      if (b.targetId != null) decisions.push({ t: 'attack', targetId: String(b.targetId) });
      if (b.sayText) decisions.push({ t: 'say', text: cleanChatText(b.sayText, 240), channel: b.channel === 'team' ? 'team' : 'public' });
      purpose = 'field';
      priority = 800;
      if (!decisions.length) notes.push('黑方/黑幕的默认现场计划由 policies.js 负责；brain 只处理显式给出的发言/攻击目标');
    }
  } else {
    notes.push('已结算阶段不生成计划');
  }

  if (!decisions.length) {
    return { ok: false, plan: null, errors: errors.length ? errors : [{ code: 'no_decisions', message: '没有可生成的计划步骤' }], warnings: [], notes };
  }
  const got = decisionsToPlan(decisions, {
    id: opts.id || `brain.auto.${phase}.${role}`, priority: opts.priority ?? priority, phase, role, selfId,
    clueKeys: opts.clueKeys || [], round: opts.round ?? state.trial?.round ?? 1,
    mastermindId: opts.mastermindId ?? state.trial?.mastermindId,
  });
  return { ...got, notes: [...notes, ...(got.warnings || [])] };
}

export default {
  PHASE_PRIORITIES,
  TALK_TEMPLATES,
  normalizePhaseLoose,
  getPhasePriorities,
  describePhasePriorities,
  blackTeamTalkPlan,
  planHelp,
  planWhiteField,
  decisionsToPlan,
  meetingReportToPlan,
  buildAutoPlan,
};
