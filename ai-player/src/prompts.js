// 作用：将个人视图与目击记录整理为有限预算的模型上下文；区分亲见与推断。
import { personalSightings, whenSeen } from './witness.js';
// 把运行时状态压成给 LLM 的分层上下文（self / team / public / recent / pending），带 token 预算、
// 去重、摘要与来源/不确定性标注；并生成阶段系统提示、角色目标与工具说明。
//
// 安全边界：
// - 只从白名单字段取值，不遍历未知对象；绝不把服务端真值（其他玩家颜色/身份、MasterMind、
//   BlackId、隐藏动作、meta/god 事件等）写进提示。
// - 其他玩家的阵营/角色不来自 state，只来自显式的"合法私有信息"（team 段，例如 S_NOTIFY_BLACK）。
// - 不确定的信息（推断、未公开的死亡时间等）明确标注"不确定"，不伪装成已知事实。

export const PHASE_LABELS = Object.freeze({
  lobby: '大厅',
  pick: '选角',
  pickcharacter: '选角',
  survive: '生存阶段',
  detective: '调查阶段',
  trial: '会议（学级裁判）',
  result: '结算',
  totalresult: '结算',
});

export const ROLE_LABELS = Object.freeze({ white: '白方', black: '黑方（杀手）', mastermind: '黑幕' });

/** 角色目标（系统提示用）。 */
export const ROLE_GOALS = Object.freeze({
  white: {
    label: '白方',
    goal: '你是白方。目标：完成任务/存活到终局，并在会议中找出黑方（投出黑方白方即胜）。',
    tips: [
      '会议里用线索、照片、命题和追问核对时间线；投出黑方直接获胜。',
      '黑方可以伪造命题与照片，黑幕不能伪造命题；白方自己也不能提交无依据的假命题。',
      '投票前复核证据与公开信息，避免分票/最高票并列（并列或无人投票等于黑方获胜）。',
      '若启用了黑幕二次投票：第一轮投出黑幕会触发第二轮（黑幕不可投），第二轮再找黑方；否则投黑幕不改变黑方胜局（除非 MastermindVoteLoss 开启使黑幕本人判负）。',
    ],
  },
  black: {
    label: '黑方（杀手）',
    goal: '你是黑方（拿到刀的人）。目标：击杀白方/阻止白方完成任务，并在会议中避免被投出。',
    tips: [
      '你可以提交任意命题（包括伪造命题）、伪造照片（服务端只对黑方的伪造记伪证）；伪造要与公开时间线自洽，否则会被矛盾拆穿。',
      '与黑幕互知（黑幕存活时）；发言与投票配合，把怀疑引向白方，不要投给队友或自己。',
      '双黑顺投：按团队约定的顺序（默认黑幕先投、黑方跟投同一目标）；不要分票。',
      '若黑幕已死或本局没有黑幕，你不会再收到队友通知，不要假设队友身份。',
    ],
  },
  mastermind: {
    label: '黑幕',
    goal: '你是黑幕（幕后黑手）。目标：阻止白方完成班级活动并协助黑方；会议中避免被投出。',
    tips: [
      '你不能伪造命题：只能提交本人或自己持有线索的命题；没有合法命题就沉默。',
      '你不能伪造照片；不要声称自己拍了不存在的证据。',
      '你不计入"所有人都已投"的完成判定；第二轮（黑幕二次投票）时你不可被投。',
      '与黑方互知（你存活时拿刀的黑方会收到你的 id，你也会收到黑方 id）；配合顺投与发言，把焦点转向白方。',
    ],
  },
});

const SAFE_PHASE_KEYS = ['phase', 'phaseTime', 'phaseTimer', 'time', 'roundId', 'round', 'state', 'aiId', 'name'];
const SAFE_SELF_KEYS = ['playerId', 'name', 'color', 'role', 'characterId', 'alive', 'canAttack', 'canUseSkill', 'skillState', 'speed', 'pos', 'handItemId', 'state', 'isSelf'];
const SAFE_PLAYER_KEYS = ['playerId', 'name', 'characterId', 'alive', 'isAlive', 'pos', 'state', 'handItemId', 'isGhost', 'isSelf', 'isDummy', 'isSpectator'];
const SAFE_PUBLIC_KEYS = ['phase', 'phaseTime', 'aliveCount', 'deadCount', 'roundId', 'trialState', 'votes', 'voteRecords', 'propositions', 'photos', 'facts', 'deadline'];
const SAFE_EVENT_KEYS = ['t', 'time', 'type', 'kind', 'text', 'summary', 'msg', 'actorId', 'playerId', 'targetId', 'roomId', 'visibility', 'source', 'certainty'];
const SAFE_TEAM_KEYS = ['role', 'team', 'partnerId', 'partnerName', 'partnerRole', 'mates', 'knownRoles', 'objective', 'note'];
const META_EVENT_TYPES = new Set(['meta', 'god', 'godview', 'server-truth', 'servertruth', 'debug', 'oracle', 'hidden', 'truth']);

/** 估算文本 token 数：中日韩字符按 1 token/字，其余字符按 0.3 token/字符，向上取整。 */
export function estimateTokens(text) {
  if (text == null) return 0;
  const s = String(text);
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef) || (code >= 0xac00 && code <= 0xd7af)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other * 0.3);
}

function truncateToTokens(text, maxTokens) {
  if (maxTokens <= 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  let out = '';
  let used = 0;
  for (const ch of String(text)) {
    const t = estimateTokens(ch);
    if (used + t > maxTokens) break;
    out += ch;
    used += t;
  }
  return out.length < String(text).length ? out.replace(/[，。；、\s]+$/u, '') + '…' : out;
}

function phaseKey(raw) {
  const p = String(raw ?? '').toLowerCase();
  if (!p) return null;
  if (p === 'pickcharacter' || p === 'pick_character') return 'pick';
  if (p === 'totalresult' || p === 'total_result') return 'result';
  return p;
}

function isUnsafeEvent(ev) {
  if (!ev || typeof ev !== 'object') return true;
  if (ev.meta === true || ev.outOfGame === true || ev.godView === true || ev.serverTruth === true) return true;
  const t = String(ev.type ?? ev.kind ?? '').toLowerCase();
  if (META_EVENT_TYPES.has(t)) return true;
  const src = String(ev.source ?? ev.channel ?? '').toLowerCase();
  if (['meta', 'god', 'godview', 'god-view', 'admin', 'debug', 'oracle', 'server-truth', 'servertruth'].includes(src)) return true;
  const vis = String(ev.visibility ?? '').toLowerCase();
  if (vis && !['public', 'self', 'team', 'trial', 'broadcast', 'alive', 'dead'].includes(vis)) return true;
  return false;
}

function fmtPos(pos) {
  if (!pos || typeof pos !== 'object') return null;
  const x = Number(pos.x ?? pos.X);
  const y = Number(pos.y ?? pos.Y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return `(${Math.round(x)}, ${Math.round(y)})`;
}

function nameOf(id, names, players) {
  if (id == null) return '';
  const pid = Number(id);
  if (names && names[pid] != null) return names[pid];
  if (names && names[String(pid)] != null) return names[String(pid)];
  const p = (players || []).find((x) => x && Number(x.playerId) === pid);
  return p && p.name ? p.name : `玩家${pid}`;
}

function safePosLine(self) {
  const bits = [];
  if (self.playerId != null) bits.push(`玩家id=${self.playerId}`);
  if (self.characterId != null) bits.push(`角色=${self.characterId}`);
  if (self.alive != null) bits.push(self.alive ? '存活' : '已死亡');
  const pos = fmtPos(self.pos);
  if (pos) bits.push(`位置=${pos}`);
  if (self.state) bits.push(`状态=${self.state}`);
  if (self.handItemId != null) bits.push(`手持物=${self.handItemId}`);
  if (self.canAttack != null) bits.push(self.canAttack ? '可攻击' : '不可攻击');
  if (self.canUseSkill != null) bits.push(self.canUseSkill ? '技能可用' : '技能不可用');
  return bits.join('，');
}

function roleOfSelf(state) {
  const raw = state?.self?.role ?? state?.team?.role ?? null;
  const r = String(raw ?? '').toLowerCase();
  if (['white', 'black', 'mastermind', 'dark'].includes(r)) return r === 'dark' ? 'mastermind' : r;
  return null;
}

/**
 * 把状态拆成 5 个分层的候选行（每行 {text, source, certainty, priority}）。
 * 不修改输入；不读取白名单以外的字段。
 */
export function collectContextLines(state, opts = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const names = opts.names || {};
  const lines = { self: [], team: [], public: [], recent: [], pending: [] };
  const add = (bucket, text, meta = {}) => {
    if (!text) return;
    lines[bucket].push({
      text: String(text),
      source: meta.source || bucket,
      certainty: meta.certainty || 'observed',
      priority: meta.priority ?? 50,
    });
  };

  // ---- self ----
  const self = s.self && typeof s.self === 'object' ? s.self : {};
  const safeSelf = {};
  for (const k of SAFE_SELF_KEYS) if (self[k] !== undefined && self[k] !== null) safeSelf[k] = self[k];
  if (safeSelf.playerId == null && s.playerId != null) safeSelf.playerId = s.playerId;
  if (safeSelf.name == null && (self.name || s.name)) safeSelf.name = self.name || s.name;
  if (safeSelf.role == null) {
    const r = roleOfSelf(s);
    if (r) safeSelf.role = r;
  }
  add('self', `${stateName(s)}${safeSelf.name ? ' ' + safeSelf.name : ''}｜${safePosLine(safeSelf)}`, { source: 'self', certainty: 'observed', priority: 100 });
  if (safeSelf.role) add('self', `自己的身份：${ROLE_LABELS[safeSelf.role] || safeSelf.role}`, { source: 'self', certainty: 'observed', priority: 95 });
  const sightings = [...personalSightings(s)].sort((a, b) => Number(b.trailing) - Number(a.trailing));
  for (const r of sightings.slice(0, 5)) {
    const where = r.observerRoom ? `，我当时在房间${r.observerRoom}` : '';
    const item = r.item != null ? `，${r.brief ? '疑似' : ''}手持物品${r.item}` : '';
    add('self', `[${r.id}] ${whenSeen(r)}看到玩家${r.playerId}${where}${item}${r.trailing ? '，曾在我身后同向移动' : ''}`,
      { source: 'witness', priority: r.trailing ? 89 : 66 });
    if (r.trailing) add('self', `[${r.id}] 玩家${r.playerId}可能在跟随我，也可能只是顺路，需核实目的地。`,
      { source: 'witness', certainty: 'inferred', priority: 80 });
  }
  // 自己的线索（私有）
  const clues = Array.isArray(s.clues) ? s.clues : Array.isArray(s.self?.clues) ? s.self.clues : [];
  const clueLines = [];
  for (const c of clues) {
    const info = c && (c.info || c);
    if (!info || info.playerId == null || info.time == null || info.roomId == null) continue;
    const who = roleClueLabel(info.playerId) || nameOf(info.playerId, names, s.players);
    const t = Number(info.time);
    const hh = String(Math.floor(t / 60) % 24).padStart(2, '0');
    const mm = String(Math.floor(t) % 60).padStart(2, '0');
    clueLines.push(`${who} ${hh}:${mm} 房间${info.roomId}`);
  }
  if (clueLines.length) {
    const uniq = [...new Set(clueLines)];
    add('self', `自己的线索（${uniq.length} 条，私有）：${uniq.slice(0, 8).join('；')}${uniq.length > 8 ? `；…另 ${uniq.length - 8} 条` : ''}`, { source: 'own-clue', certainty: 'observed', priority: 90 });
  }
  if (Array.isArray(s.objectives) && s.objectives.length) {
    const objs = s.objectives.filter((x) => typeof x === 'string' || (x && typeof x.text === 'string')).map((x) => (typeof x === 'string' ? x : x.text));
    if (objs.length) add('self', `当前任务/目标：${objs.slice(0, 4).join('；')}`, { source: 'self', certainty: 'observed', priority: 70 });
  }

  // ---- team（仅显式合法私有信息）----
  if (s.team && typeof s.team === 'object') {
    const t = {};
    for (const k of SAFE_TEAM_KEYS) if (s.team[k] !== undefined && s.team[k] !== null) t[k] = s.team[k];
    const bits = [];
    if (t.role) bits.push(`阵营身份=${ROLE_LABELS[t.role] || t.role}`);
    if (t.partnerId != null) bits.push(`已知队友=${t.partnerName || nameOf(t.partnerId, names, s.players)}（id ${t.partnerId}${t.partnerRole ? '，' + (ROLE_LABELS[t.partnerRole] || t.partnerRole) : ''}）`);
    if (Array.isArray(t.mates) && t.mates.length) bits.push(`队友=${t.mates.map((m) => (typeof m === 'object' ? `${m.name || nameOf(m.playerId, names, s.players)}(id ${m.playerId})` : nameOf(m, names, s.players))).join('、')}`);
    if (t.knownRoles && typeof t.knownRoles === 'object') {
      for (const [pid, info] of Object.entries(t.knownRoles)) {
        const role = typeof info === 'string' ? info : info?.role;
        if (role) bits.push(`${nameOf(pid, names, s.players)}=${ROLE_LABELS[role] || role}`);
      }
    }
    if (t.objective) bits.push(`目标=${t.objective}`);
    if (t.note) bits.push(`备注=${t.note}`);
    if (bits.length) add('team', `己方私有信息（合法渠道，仅自己/队友可见）：${bits.join('；')}`, { source: 'team', certainty: 'observed', priority: 80 });
  }

  // ---- public ----
  const pk = phaseKey(s.phase);
  const pub = s.public && typeof s.public === 'object' ? s.public : {};
  const phaseValue = pk || phaseKey(pub.phase);
  if (phaseValue) {
    const label = PHASE_LABELS[phaseValue] || phaseValue;
    const pt = s.phaseTime ?? pub.phaseTime ?? pub.time ?? null;
    add('public', `当前阶段：${label}${pt != null ? `（本阶段剩余/计时 ${pt}）` : ''}${s.roundId != null ? `，第 ${s.roundId} 局` : ''}`, { source: 'phase', certainty: 'public', priority: 100 });
  }
  const players = Array.isArray(s.players) ? s.players : Array.isArray(pub.players) ? pub.players : [];
  if (players.length) {
    const alive = [];
    const dead = [];
    for (const p of players) {
      if (!p || typeof p !== 'object') continue;
      const pid = Number(p.playerId ?? p.PlayerId);
      if (!Number.isFinite(pid)) continue;
      const nm = `${p.name || nameOf(pid, names, players)}(id${pid})`;
      const isAlive = p.alive !== undefined ? Boolean(p.alive) : p.isAlive !== undefined ? Boolean(p.isAlive) : true;
      if (isAlive) alive.push(nm + (p.characterId != null ? `[角色${p.characterId}]` : ''));
      else dead.push(nm);
    }
    if (alive.length) add('public', `存活（${alive.length}）：${alive.slice(0, 10).join('、')}${alive.length > 10 ? ` 等 ${alive.length} 人` : ''}`, { source: 'roster', certainty: 'public', priority: 90 });
    if (dead.length) add('public', `已死亡/出局（${dead.length}）：${dead.slice(0, 10).join('、')}`, { source: 'roster', certainty: 'public', priority: 85 });
  }
  // 公开的命题与照片（去重、摘要）
  const propositions = Array.isArray(s.propositions) ? s.propositions : Array.isArray(pub.propositions) ? pub.propositions : [];
  const propLines = [];
  for (const pr of propositions) {
    if (!pr || typeof pr !== 'object' || isUnsafeEvent(pr)) continue;
    const info = pr.info || pr;
    if (info.playerId == null || info.time == null || info.roomId == null) continue;
    const sub = pr.submittedBy != null ? `${nameOf(pr.submittedBy, names, players)} 提交：` : '';
    const who = roleClueLabel(info.playerId) || nameOf(info.playerId, names, players);
    const t = Number(info.time);
    propLines.push(`${sub}${who} ${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(Math.floor(t) % 60).padStart(2, '0')} 房间${info.roomId}`);
  }
  if (propLines.length) {
    const uniq = [...new Set(propLines)];
    add('public', `已公开命题（${uniq.length} 条）：${uniq.slice(0, 8).join('；')}${uniq.length > 8 ? `；…另 ${uniq.length - 8} 条` : ''}`, { source: 'proposition', certainty: 'public', priority: 80 });
  }
  const photos = Array.isArray(s.photos) ? s.photos : Array.isArray(pub.photos) ? pub.photos : [];
  if (photos.length) {
    const items = [];
    for (const ph of photos) {
      if (!ph || typeof ph !== 'object' || isUnsafeEvent(ph)) continue;
      const owner = ph.ownerId ?? ph.playerId ?? ph.submittedBy;
      const rt = ph.recordTime ?? ph.time;
      const tKnown = rt != null && Number(rt) !== 0;
      items.push(`${owner != null ? nameOf(owner, names, players) + ' 的照片' : '照片'}${ph.photoId != null ? '#' + ph.photoId : ''}：${tKnown ? String(Math.floor(Number(rt) / 60) % 24).padStart(2, '0') + ':' + String(Number(rt) % 60).padStart(2, '0') : '时间未知'}，房间${ph.roomId ?? '未知'}`);
    }
    if (items.length) add('public', `已公开照片（${items.length} 张）：${[...new Set(items)].slice(0, 6).join('；')}${items.length > 6 ? `；…另 ${items.length - 6} 张` : ''}`, { source: 'photo', certainty: 'public', priority: 75 });
  }
  // 投票记录（公开）
  const votes = Array.isArray(s.votes) ? s.votes : Array.isArray(s.voteRecords) ? s.voteRecords : Array.isArray(pub.votes) ? pub.votes : [];
  if (votes.length) {
    const bits = [];
    for (const v of votes.slice(-12)) {
      if (!v || typeof v !== 'object' || isUnsafeEvent(v)) continue;
      const r = v.round != null ? `第${v.round}轮 ` : '';
      const tgt = v.targetId ?? v.target;
      bits.push(`${r}${nameOf(v.voterId ?? v.playerId ?? v.from, names, players)}→${tgt == null || Number(tgt) < 0 ? '未投/撤票' : nameOf(tgt, names, players)}`);
    }
    if (bits.length) add('public', `公开投票记录：${bits.join('；')}`, { source: 'vote', certainty: 'public', priority: 78 });
  }
  // 审判状态 / 阶段事实（public 白名单）
  for (const k of SAFE_PUBLIC_KEYS) {
    const v = pub[k];
    if (v === undefined || v === null) continue;
    if (['votes', 'voteRecords', 'propositions', 'photos', 'phase', 'phaseTime', 'roundId'].includes(k)) continue;
    if (['facts', 'trialState', 'deadline', 'aliveCount', 'deadCount'].includes(k)) {
      add('public', `${k}：${typeof v === 'string' ? v : JSON.stringify(v).slice(0, 120)}`, { source: `public.${k}`, certainty: 'public', priority: 60 });
    }
  }

  // ---- recent（近期事件：只取安全事件，最新在前，去重）----
  const rawEvents = [
    ...(Array.isArray(s.events) ? s.events : []),
    ...(Array.isArray(s.recentEvents) ? s.recentEvents : []),
  ].filter((ev) => !isUnsafeEvent(ev));
  const seenEv = new Set();
  const evLines = [];
  for (let i = rawEvents.length - 1; i >= 0; i--) {
    const ev = rawEvents[i];
    const text = ev.text ?? ev.summary ?? ev.msg;
    if (!text) continue;
    const norm = String(text).replace(/\s+/g, ' ').trim();
    if (!norm || seenEv.has(norm)) continue;
    seenEv.add(norm);
    const t = ev.t ?? ev.time;
    const stamp = t != null && Number.isFinite(Number(t)) ? `[${String(Math.floor(Number(t) / 60) % 24).padStart(2, '0')}:${String(Number(t) % 60).padStart(2, '0')}] ` : '';
    const cert = ev.certainty === 'inferred' || ev.certainty === 'unknown' ? ev.certainty : 'public';
    evLines.push({ text: `${stamp}${norm}`, source: String(ev.source || ev.type || 'event') === 'event' ? 'event' : String(ev.source || ev.type), certainty: cert });
    if (evLines.length >= 14) break;
  }
  for (const l of evLines) add('recent', l.text, { source: l.source, certainty: l.certainty, priority: 70 });

  // ---- pending（待决策事项）----
  const pending = [];
  const trial = s.trial && typeof s.trial === 'object' ? s.trial : {};
  const trialState = String(trial.state ?? pub.trialState ?? '').toLowerCase();
  if (phaseValue === 'trial' || trialState) {
    if (trialState.includes('discuss') || !trialState) {
      pending.push('讨论阶段：可公开发言、提交 1 次命题（仅本人/持有线索；黑方可伪造）、提交照片；收集他人发言与时间线');
    }
    if (trialState.includes('discuss')) {
      pending.push('讨论结束后进入投票：投票前复核公开证据与得票，避免分票/平票；每个存活候选人可改票');
    }
    if (trialState.includes('vote')) pending.push('投票阶段：剩余时间有限，尽快确认归票目标并投票（无人投票/最高票并列都不处刑）');
    if (trialState.includes('voteresult')) pending.push('等待投票结果；若进入第二轮投票则按新名单重置已投状态并重新投票');
    if (trialState.includes('trialresult')) pending.push('审判结果已出，关注结算与下一局');
  } else if (phaseValue === 'survive') {
    pending.push('生存阶段：做任务/躲避黑方；留意附近线索与尸体，发现尸体及时报告');
  } else if (phaseValue === 'detective') {
    pending.push('调查阶段：扫描设备/尸体收集线索，必要时报告尸体进入会议');
  } else if (phaseValue === 'lobby') {
    pending.push('大厅：准备/选角；等待房主开始');
  } else if (phaseValue === 'pick') {
    pending.push('选角阶段：尽快选择角色并准备');
  }
  if (trial && trial.canVote === true) pending.push('你现在可以投票');
  if (trial && trial.canSubmitProposition === true) pending.push('你现在可以提交命题（每人一次）');
  if (trial && trial.canSpeak === true) pending.push('你现在可以发言');
  if (Array.isArray(s.pending)) {
    for (const p of s.pending) {
      if (typeof p === 'string') pending.push(p);
      else if (p && typeof p.text === 'string' && !isUnsafeEvent(p)) pending.push(p.text);
    }
  }
  for (const text of [...new Set(pending)]) add('pending', text, { source: 'derived', certainty: 'inferred', priority: 65 });

  return lines;
}

function roleClueLabel(id) {
  const n = Number(id);
  if (n === 66613) return '黑';
  if (n === 11037 || n === 11038) return '黑幕';
  return null;
}

function stateName(s) {
  return s.name || s.aiId ? `${s.name || s.aiId}` : 'AI 玩家';
}

const SECTION_TITLES = Object.freeze({
  self: '自己',
  team: '己方私有',
  public: '公开信息',
  recent: '近期事件',
  pending: '待决策事项',
});

const SECTION_SHARE = Object.freeze({ self: 0.28, team: 0.1, public: 0.27, recent: 0.2, pending: 0.15 });
const CERTAINTY_LABELS = Object.freeze({ observed: '亲见/自持', public: '公开', inferred: '推断', unknown: '不确定' });

/**
 * 生成带预算的分层上下文。
 * @param state 运行时状态（形如 AiRuntime 的 view，或任意含 self/players/clues/events 的对象）
 * @param opts { tokenBudget?: number, names?: Record<number,string>, includeSources?: boolean }
 * @returns { sections, text, tokens, budget, truncated, omitted, droppedSections }
 */
export function buildPromptContext(state, opts = {}) {
  const budget = Math.max(80, Math.floor(Number(opts.tokenBudget ?? 1200) || 1200));
  const includeSources = opts.includeSources !== false;
  const raw = collectContextLines(state, opts);
  const sections = [];
  let totalTokens = 0;
  let truncated = false;
  let omitted = 0;
  const droppedSections = [];
  const seen = new Set();

  // 每个分段按比例分预算；有空段的份额按比例回流给尚未处理的分段。
  const order = ['self', 'team', 'public', 'recent', 'pending'];
  const nonEmpty = order.filter((k) => raw[k].length > 0);
  const shareSum = nonEmpty.reduce((a, k) => a + SECTION_SHARE[k], 0) || 1;
  let remaining = budget;

  for (const k of order) {
    if (!raw[k].length) continue;
    const isLast = k === nonEmpty[nonEmpty.length - 1];
    const share = Math.floor((budget * SECTION_SHARE[k]) / shareSum);
    let sectionBudget = isLast ? remaining : Math.min(remaining, Math.max(12, share));
    const title = SECTION_TITLES[k];
    const headerCost = estimateTokens(`【${title}】`);
    if (sectionBudget < headerCost + 8) { droppedSections.push(k); omitted += raw[k].length; continue; }
    let sectionTokens = 0; // 不含标题的正文 token；合计时再加 headerCost
    const sectionLines = [];
    const sorted = [...raw[k]].sort((a, b) => b.priority - a.priority);
    for (let i = 0; i < sorted.length; i++) {
      const line = sorted[i];
      const norm = normalizeLineKey(line.text);
      if (!norm || seen.has(norm)) { omitted += 1; continue; }
      const suffix = includeSources ? `（来源:${line.source}${line.certainty !== 'observed' && line.certainty !== 'public' ? '，' + CERTAINTY_LABELS[line.certainty] : ''}）` : '';
      let rendered = `- ${line.text}${suffix}`;
      let cost = estimateTokens(rendered);
      const avail = sectionBudget - headerCost - sectionTokens;
      if (avail <= 6) { omitted += sorted.length - i; truncated = true; break; }
      if (cost > avail) {
        // 放不下完整行：尝试截断文本（保留来源后缀），截不下就放弃这一行及其后同段内容。
        const suffixCost = estimateTokens(suffix) + 2;
        const textBudgetFloat = avail - suffixCost;
        if (textBudgetFloat >= 10) {
          rendered = `- ${truncateToTokens(line.text, textBudgetFloat)}${suffix}`;
          cost = estimateTokens(rendered);
          truncated = true;
        }
        if (cost > avail) { omitted += sorted.length - i; truncated = true; break; }
      }
      seen.add(norm);
      sectionLines.push({ text: rendered, rawText: line.text, source: line.source, certainty: line.certainty, tokens: cost });
      sectionTokens += cost;
    }
    if (sectionLines.length === 0) { droppedSections.push(k); continue; }
    const totalSection = sectionTokens + headerCost;
    sections.push({ key: k, title, lines: sectionLines, tokens: totalSection });
    totalTokens += totalSection;
    remaining -= totalSection;
  }

  // 若因截断/去重还有剩余预算且存在整段被丢弃，简单尝试把被丢弃段的短行补进来不现实；保持稳定即可。
  const text = sections.map((s) => [`【${s.title}】`, ...s.lines.map((l) => l.text)].join('\n')).join('\n');
  return {
    sections,
    text,
    tokens: totalTokens,
    budget,
    truncated: truncated || omitted > 0,
    omitted,
    droppedSections,
    estimate: estimateTokens(text),
  };
}

function normalizeLineKey(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 生成阶段/角色系统提示。不包含任何隐藏真值；只包含角色目标与规则。 */
export function buildSystemPrompt({ role = 'white', phase = null, phaseTime = null, round = null, tools = [], includeTools = true, extra = '' } = {}) {
  const r = ['white', 'black', 'mastermind', 'dark'].includes(String(role).toLowerCase()) ? String(role).toLowerCase().replace('dark', 'mastermind') : 'white';
  const goal = ROLE_GOALS[r];
  const pk = phaseKey(phase);
  const label = pk ? PHASE_LABELS[pk] || pk : null;
  const lines = [];
  lines.push('你是《Deadly Trick》对局中的 AI 玩家，通过 dttool 工具观察局面、制定计划并在会议中发言/投票。');
  lines.push(`【角色目标】${goal.goal}`);
  if (label) lines.push(`【当前阶段】${label}${phaseTime != null ? `（阶段计时 ${phaseTime}）` : ''}${round != null ? `，第 ${round} 局` : ''}`);
  lines.push('【行为准则】');
  for (const tip of goal.tips) lines.push(`- ${tip}`);
  lines.push('- 只使用游戏内合法可见的信息（自己的线索、公开信息、自己的合法私有信息）。不要请求、推断或使用场外信息/服务端真值。');
  lines.push('- 不确定的事要说不确定；未公开的死亡时间/身份不能当作已知事实陈述。');
  lines.push('- 行动要符合人类节奏与规则；投票前复核证据与公开信息，避免过早锁定。');
  lines.push('- 用简短中文输出你的决定与理由；需要行动时调用工具并给出结构化参数。');
  if (includeTools && Array.isArray(tools) && tools.length) {
    lines.push('【可用工具】');
    for (const t of tools) {
      const name = t.name || t.tool || '';
      const desc = t.description || '';
      if (name) lines.push(`- ${name}：${desc}`);
    }
  }
  if (extra) lines.push(String(extra));
  return lines.join('\n');
}

/** 工具说明文本（可单独注入 system 或 user 消息）。 */
export function buildToolInstructions(tools = []) {
  const lines = ['【可用工具】'];
  for (const t of tools) {
    const name = t.name || '';
    if (!name) continue;
    lines.push(`- ${name}：${t.description || ''}`);
    const schema = t.inputSchema || t.input_schema;
    const props = schema && schema.properties ? Object.keys(schema.properties) : [];
    const req = schema && Array.isArray(schema.required) ? schema.required : [];
    if (props.length) lines.push(`  参数：${props.map((p) => (req.includes(p) ? `${p}（必填）` : p)).join('、')}`);
  }
  return lines.join('\n');
}

/**
 * 一站式构建给 LLM 的提示包：系统提示 + 分层上下文文本 + 工具说明。
 * 结果的总 token 估算不超过 tokenBudget + 系统/工具文本。
 */
export function buildPromptBundle(state, opts = {}) {
  const role = opts.role || state?.self?.role || roleOfSelf(state) || 'white';
  const phase = opts.phase ?? state?.phase ?? null;
  const context = buildPromptContext(state, { tokenBudget: opts.tokenBudget ?? 1200, names: opts.names, includeSources: opts.includeSources });
  const system = buildSystemPrompt({
    role, phase, phaseTime: opts.phaseTime ?? state?.phaseTime ?? null, round: opts.round ?? state?.roundId ?? null,
    tools: opts.tools || [], includeTools: opts.includeTools !== false, extra: opts.extra || '',
  });
  const toolsText = opts.tools && opts.tools.length ? buildToolInstructions(opts.tools) : '';
  return {
    role,
    system,
    context,
    contextText: context.text,
    toolsText,
    tokens: { system: estimateTokens(system), context: context.tokens, tools: estimateTokens(toolsText), total: estimateTokens(system) + context.tokens + estimateTokens(toolsText) },
    // 可直接作为 OpenAI 风格消息发送
    messages: [
      { role: 'system', content: system + (toolsText ? '\n' + toolsText : '') },
      { role: 'user', content: context.text || '（暂无上下文）' },
    ],
  };
}

/**
 * 把 LLM 的自由文本回复截到指定长度（供会议发言/聊天使用；保留中文，不切断代理对）。
 */
export function clipForChat(text, maxChars = 180) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if ([...s].length <= maxChars) return s;
  return [...s].slice(0, Math.max(0, maxChars - 1)).join('') + '…';
}

export default {
  PHASE_LABELS,
  ROLE_LABELS,
  ROLE_GOALS,
  estimateTokens,
  collectContextLines,
  buildPromptContext,
  buildSystemPrompt,
  buildToolInstructions,
  buildPromptBundle,
  clipForChat,
};
