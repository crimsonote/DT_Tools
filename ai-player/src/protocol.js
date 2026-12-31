// 作用：协议 v1 的宽松解析、低级意图白名单校验、计划脚本编译、条件求值与文本脱敏；纯逻辑，不发起网络请求。
// 协议适配与校验（ai-player，协议 v1）
// 模组 HTTP API 的宽松解析、低级意图白名单校验、计划脚本编译、条件求值与文本脱敏。
// 这里不发起任何网络请求，也不依赖游戏程序集，所有函数都是纯逻辑、可单测。

import { buildMoveIntents } from './spatial.js';

export const PROTOCOL_VERSION = 1;

export const PHASES = Object.freeze(['lobby', 'survive', 'detective', 'trial', 'ended']);

const PHASE_ALIASES = {
  lobby: 'lobby', 大厅: 'lobby', waiting: 'lobby', ready: 'lobby',
  survive: 'survive', survival: 'survive', hide: 'survive', hiding: 'survive', 生存: 'survive', 生存期: 'survive',
  detective: 'detective', investigation: 'detective', investigate: 'detective', detect: 'detective', 调查: 'detective', 调查期: 'detective',
  trial: 'trial', meeting: 'trial', meet: 'trial', court: 'trial', 会议: 'trial', 会议期: 'trial', 裁判: 'trial', 投票: 'trial',
  ended: 'ended', end: 'ended', over: 'ended', gameover: 'ended', finished: 'ended', result: 'ended', 结束: 'ended', 结算: 'ended',
};

/** 把模组/LLM 传来的阶段名归一成 lobby|survive|detective|trial|ended；无法识别返回 fallback。 */
export function normalizePhase(value, fallback = 'lobby') {
  if (value == null) return fallback;
  const key = String(value).trim().toLowerCase();
  if (!key) return fallback;
  if (PHASE_ALIASES[key]) return PHASE_ALIASES[key];
  // 兼容 camelCase / snake_case：SurvivePhase → survivephase
  const stripped = key.replace(/(phase|state|stage)$/g, '').replace(/[_\-\s]/g, '');
  for (const [alias, phase] of Object.entries(PHASE_ALIASES)) {
    if (alias.replace(/[_\-\s]/g, '') === stripped) return phase;
  }
  return fallback;
}

// ---- 基础工具 ----

export function stableStringify(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/** FNV-1a 32 位哈希（十六进制），用于计划内容指纹与长 id 压缩。 */
export function stableHash(value) {
  const s = typeof value === 'string' ? value : stableStringify(value);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function clampNumber(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function numOr(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const ID_RE = /^[A-Za-z0-9_.:\-]{1,64}$/;
const INTENT_ID_RE = /^[A-Za-z0-9_.:\-]{1,80}$/;
const PLAN_ID_RE = /^[A-Za-z0-9_.:\-]{1,80}$/;
const STEP_ID_RE = /^[A-Za-z0-9_.:\-]{1,48}$/;
const NAME_RE = /^[A-Za-z0-9_.\-]{1,48}$/;

export function isValidId(value, maxLength = 64) {
  return typeof value === 'string' && value.length <= maxLength && ID_RE.test(value);
}

/** 清洗文本：去掉控制字符、折叠空白、裁剪长度；超长时截断（仅用于脱敏展示，不用于意图校验）。 */
export function clampText(value, maxLength = 240) {
  let s = String(value ?? '');
  s = s.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s{2,}/g, ' ').trim();
  if (s.length > maxLength) s = s.slice(0, maxLength);
  return s;
}

/** 校验用文本清洗：返回清洗后的文本；不做截断，超长由调用方拒绝。 */
export function cleanText(value) {
  return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s{2,}/g, ' ').trim();
}

/**
 * 公共频道脱敏：把队伍私有事实（secrets）从公开文本中替换成 ***。
 * 这是“不把合法私有信息泄露到公开聊天”的最后一道闸门。
 */
export function sanitizePublicText(text, secrets = []) {
  let out = String(text ?? '');
  const list = [];
  for (const item of Array.isArray(secrets) ? secrets : [secrets]) {
    if (item == null) continue;
    if (typeof item === 'string') list.push(item);
    else if (typeof item === 'object') {
      for (const key of ['secret', 'text', 'claim', 'value', 'targetId', 'name']) {
        const v = item[key];
        if (typeof v === 'string' && v.length >= 2) list.push(v);
        else if (typeof v === 'number') list.push(String(v));
      }
    }
  }
  list.sort((a, b) => b.length - a.length);
  for (const secret of list) {
    const s = secret.trim();
    if (s.length < 2) continue;
    if (out.includes(s)) out = out.split(s).join('***');
  }
  return out;
}

// ---- 通用 JSON 值清洗 ----

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SAFE_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$.\-]{0,47}$/;

function sanitizeGenericInner(value, depth, state) {
  if (depth > 3) { state.error = { code: 'too_deep', message: '嵌套层级超过 3 层' }; return undefined; }
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string') {
    const s = cleanText(value);
    if (s.length > state.maxString) { state.error = { code: 'text_too_long', message: `字段文本超过 ${state.maxString} 字符` }; return undefined; }
    return s;
  }
  if (t === 'number') {
    if (!Number.isFinite(value)) { state.error = { code: 'invalid_field', message: '数值必须是有限数' }; return undefined; }
    return value;
  }
  if (t === 'boolean') return value;
  if (t === 'undefined') return undefined;
  if (Array.isArray(value)) {
    if (value.length > 32) { state.error = { code: 'invalid_field', message: '数组长度超过 32' }; return undefined; }
    const arr = [];
    for (const item of value) {
      const v = sanitizeGenericInner(item, depth + 1, state);
      if (state.error) return undefined;
      if (v !== undefined) arr.push(v);
    }
    return arr;
  }
  if (t === 'object') {
    const keys = Object.keys(value);
    if (keys.length > 24) { state.error = { code: 'invalid_field', message: '对象键数量超过 24' }; return undefined; }
    const obj = {};
    for (const k of keys) {
      if (DANGEROUS_KEYS.has(k) || !SAFE_KEY_RE.test(k)) { state.error = { code: 'invalid_field', message: `非法字段名: ${k}` }; return undefined; }
      const v = sanitizeGenericInner(value[k], depth + 1, state);
      if (state.error) return undefined;
      if (v !== undefined) obj[k] = v;
    }
    return obj;
  }
  state.error = { code: 'invalid_field', message: '不支持的字段类型' };
  return undefined;
}

/** 清洗任意嵌套 JSON 值（深度≤3、键≤24、字符串≤maxString、数组≤32）。 */
export function sanitizeGeneric(value, { maxString = 240 } = {}) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || typeof value !== 'object') {
    // 顶层必须允许标量（expect 等）
    if (typeof value === 'string') {
      const s = cleanText(value);
      if (s.length > maxString) return { ok: false, code: 'text_too_long', message: `文本超过 ${maxString} 字符` };
      return { ok: true, value: s };
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return { ok: false, code: 'invalid_field', message: '数值必须是有限数' };
      return { ok: true, value };
    }
    if (typeof value === 'boolean') return { ok: true, value };
    return { ok: false, code: 'invalid_field', message: '不支持的字段类型' };
  }
  const state = { maxString, error: null };
  const out = sanitizeGenericInner(value, 0, state);
  if (state.error) return { ok: false, ...state.error };
  return { ok: true, value: out };
}

// ---- 低级意图白名单与校验 ----

export const INTENT_ACTIONS = Object.freeze([
  'moveTo', 'stop', 'interact', 'press', 'tablet', 'attack', 'useSkill', 'carryCorpse', 'putCorpse', 'report', 'discover',
  'destroyEvidence', 'dropItem', 'say', 'emote', 'photo', 'proposition', 'vote', 'ready', 'pick', 'wait',
]);

export const INTENT_ACTION_SET = new Set(INTENT_ACTIONS);

export const MAX_CHAT_TEXT = 240;

/** 会议阶段允许的低级意图：禁止任何移动/物理动作。 */
export const TRIAL_ACTIONS = Object.freeze(['say', 'vote', 'proposition', 'photo', 'wait']);
export const LOBBY_ACTIONS = Object.freeze(['pick', 'ready', 'say', 'emote', 'wait', 'moveTo', 'stop', 'press', 'photo', 'tablet']);
/** 生存/调查阶段允许的低级意图：投票/准备/选角/命题只在会议或大厅使用。 */
export const FIELD_ACTIONS = Object.freeze(INTENT_ACTIONS.filter((t) => !['vote', 'ready', 'pick', 'proposition'].includes(t)));

export function isIntentAllowedInPhase(t, phase) {
  const p = normalizePhase(phase, 'lobby');
  if (p === 'ended') return false;
  if (p === 'trial') return TRIAL_ACTIONS.includes(t);
  if (p === 'lobby') return LOBBY_ACTIONS.includes(t);
  return FIELD_ACTIONS.includes(t);
}

export function behaviorForIntent(t) {
  switch (t) {
    case 'moveTo':
    case 'stop':
      return 'move';
    case 'say':
      return 'say';
    case 'vote':
      return 'vote';
    case 'photo':
      return 'photo';
    case 'emote':
      return 'emote';
    case 'proposition':
      return 'proposition';
    case 'wait':
      return 'wait';
    case 'interact':
    case 'press':
    case 'tablet':
    case 'attack':
    case 'useSkill':
    case 'carryCorpse':
    case 'putCorpse':
    case 'report':
    case 'discover':
    case 'destroyEvidence':
    case 'dropItem':
      return 'interact';
    default:
      return 'decision';
  }
}

const INTENT_SPECS = {
  moveTo: {
    fields: {
      x: { kind: 'number', required: true, min: -1e6, max: 1e6 },
      y: { kind: 'number', required: true, min: -1e6, max: 1e6 },
      waypoint: { kind: 'boolean' },
      final: { kind: 'boolean' },
      speed: { kind: 'number', min: 0, max: 200 },
      tolerance: { kind: 'number', min: 0, max: 0.9 },
    },
  },
  stop: { fields: {} },
  interact: {
    fields: {
      targetId: { kind: 'id', required: true },
      kind: { kind: 'id' },
    },
  },
  // 任务/设备按键交互：key 只接受 E/Q（大小写均可，归一为大写）；targetId 指向设备（可选）。
  press: {
    fields: {
      key: { kind: 'enum', values: ['E', 'Q', 'e', 'q'], required: true },
      targetId: { kind: 'id' },
      index: { kind: 'number', min: 0, max: 31 },
      color: { kind: 'number', min: 0, max: 31 },
    },
    check(data) {
      if (typeof data.key === 'string') data.key = data.key.toUpperCase();
      for (const name of ['index', 'color']) {
        if (data[name] !== undefined && !Number.isInteger(data[name])) {
          return { code: 'invalid_field', field: name, message: `press.${name} 必须是整数` };
        }
      }
      return null;
    },
  },
  tablet: { fields: { open: { kind: 'boolean' } } },
  attack: { fields: { targetId: { kind: 'id', required: true } } },
  useSkill: { generic: true },
  carryCorpse: { fields: { victimId: { kind: 'id', required: true } } },
  putCorpse: { fields: {} },
  report: { fields: { victimId: { kind: 'id', required: true } } },
  discover: { fields: { victimId: { kind: 'id', required: true } } },
  destroyEvidence: { fields: { clueId: { kind: 'id' } } },
  dropItem: { fields: {} },
  say: {
    fields: {
      text: { kind: 'text', required: true, maxLength: MAX_CHAT_TEXT },
      channel: { kind: 'enum', values: ['public', 'team'] },
    },
    defaults: { channel: 'public' },
  },
  emote: { fields: { id: { kind: 'id', required: true } } },
  photo: { generic: true },
  proposition: { generic: true },
  vote: {
    fields: {
      targetId: { kind: 'id' },
      skip: { kind: 'boolean' },
    },
    check(data) {
      if (data.skip === true && data.targetId !== undefined) {
        return { code: 'invalid_field', field: 'skip', message: 'vote 不能同时给 targetId 和 skip:true' };
      }
      if (data.skip !== true && data.targetId === undefined) {
        return { code: 'missing_field', field: 'targetId', message: 'vote 需要 targetId 或 skip:true' };
      }
      return null;
    },
  },
  ready: { fields: { ready: { kind: 'boolean', required: true } } },
  pick: { fields: { characterId: { kind: 'id', required: true } } },
  wait: { fields: { ms: { kind: 'number', required: true, min: 0, max: 60000 } } },
};

function invalid(code, message, field) {
  return { ok: false, error: { code, message, ...(field ? { field } : {}) } };
}

/** 把 {t,data} / {action,...} / {type,...} 三种形状归一成 {t,data,expect,if,id}。 */
export function normalizeIntentShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const t = raw.t ?? raw.action ?? raw.type;
  let data;
  let id = raw.id ?? raw.intentId;
  if (raw.data !== undefined && raw.data !== null) {
    data = raw.data;
  } else {
    data = {};
    // 扁平形状下 emote 的 id 是表情 id，不是意图 id（意图 id 用 intentId 传）。
    const idIsData = t === 'emote';
    if (idIsData) id = raw.intentId;
    const RESERVED = new Set(['t', 'action', 'type', 'data', 'expect', 'if', 'intentId', 'seq', 'key']);
    // press 的 key 是按键（E/Q），不是幂等键
    if (t === 'press') RESERVED.delete('key');
    if (!idIsData) RESERVED.add('id');
    for (const [k, v] of Object.entries(raw)) {
      if (!RESERVED.has(k)) data[k] = v;
    }
  }
  return { t, data, expect: raw.expect, if: raw.if, id };
}

function validateField(field, value, options) {
  switch (field.kind) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return { code: 'invalid_field', message: '必须是有限数值' };
      if (field.min !== undefined && value < field.min) return { code: 'invalid_field', message: `不能小于 ${field.min}` };
      if (field.max !== undefined && value > field.max) return { code: 'invalid_field', message: `不能大于 ${field.max}` };
      return null;
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : { code: 'invalid_field', message: '必须是布尔值' };
    case 'id': {
      if (typeof value !== 'string') return { code: 'invalid_field', message: '必须是字符串 id' };
      const s = value.trim();
      if (!ID_RE.test(s)) return { code: 'invalid_field', message: 'id 只能是 1–64 位字母、数字、_.:-' };
      return null;
    }
    case 'enum':
      return field.values.includes(value) ? null : { code: 'invalid_field', message: `只能是 ${field.values.join(' / ')}` };
    case 'text': {
      if (typeof value !== 'string') return { code: 'invalid_field', message: '必须是字符串' };
      const s = cleanText(value);
      if (!s.length) return { code: 'invalid_field', message: '文本不能为空' };
      const limit = Math.min(field.maxLength ?? MAX_CHAT_TEXT, options.maxTextLength ?? MAX_CHAT_TEXT);
      if (s.length > limit) return { code: 'text_too_long', message: `文本超过 ${limit} 字符` };
      return null;
    }
    default:
      return { code: 'invalid_field', message: '未知字段类型' };
  }
}

/**
 * 校验并清洗一条低级意图。
 * 返回 {ok:true, intent:{t,data,expect?,if?,id?}, dropped:[被丢弃的未知字段]}
 * 或 {ok:false, error:{code, message, field?}}。未知动作一律拒绝。
 */
export function validateIntent(raw, options = {}) {
  const shape = normalizeIntentShape(raw);
  if (!shape) return invalid('invalid_intent', '意图必须是对象');
  const t = shape.t;
  if (typeof t !== 'string' || !INTENT_ACTION_SET.has(t)) {
    return invalid('unknown_action', `未知动作: ${String(t ?? '')}`);
  }
  const spec = INTENT_SPECS[t];
  const input = shape.data ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) return invalid('invalid_data', 'data 必须是对象');
  const data = {};
  const dropped = [];
  if (spec.generic) {
    const g = sanitizeGeneric(input, { maxString: Math.min(options.maxTextLength ?? MAX_CHAT_TEXT, 240) });
    if (!g.ok) return invalid(g.code, g.message);
    Object.assign(data, g.value ?? {});
  } else {
    for (const [k, v] of Object.entries(input)) {
      if (!(k in spec.fields)) { dropped.push(k); continue; }
      if (v === undefined) continue;
      const field = spec.fields[k];
      const err = validateField(field, v, options);
      if (err) return invalid(err.code, `${k}: ${err.message}`, k);
      if (field.kind === 'id') data[k] = v.trim();
      else if (field.kind === 'text') data[k] = cleanText(v);
      else data[k] = v;
    }
    for (const [k, field] of Object.entries(spec.fields)) {
      if (data[k] === undefined) {
        if (field.required) return invalid('missing_field', `缺少必填字段: ${k}`, k);
        if (spec.defaults && spec.defaults[k] !== undefined) data[k] = spec.defaults[k];
      }
    }
    if (spec.check) {
      const err = spec.check(data, options);
      if (err) return invalid(err.code, err.message, err.field);
    }
    // vote 规范化：skip:true 时去掉 targetId；否则去掉 skip。
    if (t === 'vote') {
      if (data.skip === true) { for (const k of Object.keys(data)) delete data[k]; data.skip = true; }
      else delete data.skip;
    }
  }
  const out = { t, data };
  if (shape.expect !== undefined) {
    const g = sanitizeGeneric(shape.expect, { maxString: 160 });
    if (!g.ok) return invalid(g.code, `expect: ${g.message}`, 'expect');
    out.expect = g.value;
  }
  if (shape.if !== undefined) {
    const vc = validateCondition(shape.if);
    if (!vc.ok) return invalid('invalid_condition', `if: ${vc.message}`, 'if');
    out.if = shape.if;
  }
  if (shape.id !== undefined && shape.id !== null) {
    if (typeof shape.id !== 'string' || !INTENT_ID_RE.test(shape.id)) {
      return invalid('invalid_id', '意图 id 只能是 1–80 位字母、数字、_.:-', 'id');
    }
    out.id = shape.id;
  }
  return { ok: true, intent: out, dropped };
}

// ---- 控制指令 ----

export const CONTROL_ACTIONS = Object.freeze(['add', 'remove', 'removeAll', 'pause', 'resume']);

export function validateControl(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid('invalid_control', '控制指令必须是对象');
  const action = raw.action ?? raw.type;
  if (!CONTROL_ACTIONS.includes(action)) return invalid('unknown_control', `未知控制动作: ${String(action ?? '')}`);
  const out = { action };
  const takeId = (key, required) => {
    const v = raw[key];
    if (v === undefined || v === null) {
      if (required) return invalid('missing_field', `缺少 ${key}`, key);
      return null;
    }
    if (typeof v !== 'string' || !ID_RE.test(v.trim())) return invalid('invalid_field', `${key} 必须是合法 id`, key);
    out[key] = v.trim();
    return null;
  };
  if (action === 'remove') {
    const e = takeId('aiId', true);
    if (e) return e;
  } else if (action === 'add') {
    const e = takeId('aiId', false);
    if (e) return e;
    if (raw.name !== undefined && raw.name !== null) {
      if (typeof raw.name !== 'string') return invalid('invalid_field', 'name 必须是字符串', 'name');
      const s = clampText(raw.name, 48);
      if (!s) return invalid('invalid_field', 'name 不能为空', 'name');
      out.name = s;
    }
    if (raw.characterId !== undefined && raw.characterId !== null) {
      if (!isValidId(raw.characterId)) return invalid('invalid_field', 'characterId 必须是合法 id', 'characterId');
      out.characterId = raw.characterId;
    }
    if (raw.policy !== undefined && raw.policy !== null) {
      if (typeof raw.policy !== 'string' || raw.policy.length > 64) return invalid('invalid_field', 'policy 必须是短字符串', 'policy');
      out.policy = raw.policy;
    }
    if (raw.team !== undefined) {
      if (raw.team === null) out.team = null;
      else if (typeof raw.team === 'string' && raw.team.length <= 32) out.team = raw.team;
      else return invalid('invalid_field', 'team 必须是短字符串或 null', 'team');
    }
  } else if (action === 'pause' || action === 'resume') {
    const e = takeId('aiId', false);
    if (e) return e;
  }
  return { ok: true, control: out };
}

// ---- 条件表达式 ----

const CONDITION_SUBJECTS = [
  'phase', 'alive', 'dead', 'canAttack', 'canUseSkill', 'role', 'team', 'hasItem', 'handItemId',
  'selfState', 'flag', 'var', 'clueCount', 'playerCount', 'event', 'not', 'all', 'any',
];
const COMPARATOR_KEYS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in'];

function validateComparatorObject(obj) {
  const keys = Object.keys(obj);
  if (!keys.length) return { ok: false, message: '比较对象不能为空' };
  for (const k of keys) {
    if (!COMPARATOR_KEYS.includes(k)) return { ok: false, message: `未知比较键: ${k}` };
    if (k === 'in' && !Array.isArray(obj[k])) return { ok: false, message: 'in 需要数组' };
    if (['gt', 'gte', 'lt', 'lte'].includes(k) && typeof obj[k] !== 'number') return { ok: false, message: `${k} 需要数字` };
  }
  return { ok: true };
}

/** 校验条件表达式；合法返回 {ok:true}，否则 {ok:false, message}。 */
export function validateCondition(cond, depth = 0) {
  if (depth > 8) return { ok: false, message: '条件嵌套过深' };
  if (typeof cond === 'boolean') return { ok: true };
  if (Array.isArray(cond)) {
    for (const c of cond) {
      const r = validateCondition(c, depth + 1);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  if (!cond || typeof cond !== 'object') return { ok: false, message: '条件必须是对象或布尔值' };
  const keys = Object.keys(cond);
  if (!keys.length) return { ok: false, message: '条件不能为空对象' };
  const subjects = keys.filter((k) => CONDITION_SUBJECTS.includes(k));
  const unknown = keys.filter((k) => !CONDITION_SUBJECTS.includes(k) && !COMPARATOR_KEYS.includes(k));
  if (unknown.length) return { ok: false, message: `条件包含未知键: ${unknown.join(', ')}` };
  if (subjects.length !== 1) return { ok: false, message: '条件对象必须恰好包含一个判定主题' };
  const subject = subjects[0];
  const value = cond[subject];
  const compKeys = keys.filter((k) => COMPARATOR_KEYS.includes(k));
  if (subject === 'not') {
    if (compKeys.length) return { ok: false, message: 'not 不接受比较键' };
    return validateCondition(value, depth + 1);
  }
  if (subject === 'all' || subject === 'any') {
    if (!Array.isArray(value)) return { ok: false, message: `${subject} 需要条件数组` };
    for (const c of value) {
      const r = validateCondition(c, depth + 1);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  if (subject === 'flag' || subject === 'var') {
    if (typeof value !== 'string' || !NAME_RE.test(value)) return { ok: false, message: `${subject} 需要合法的名字字符串` };
    return { ok: true };
  }
  if (subject === 'phase') {
    if (value && typeof value === 'object' && !Array.isArray(value)) return validateComparatorObject(value);
    const list = Array.isArray(value) ? value : [value];
    for (const p of list) {
      if (typeof p !== 'string' || normalizePhase(p, null) == null) return { ok: false, message: `未知阶段条件: ${String(p)}` };
    }
    return { ok: true };
  }
  if (subject === 'event') {
    const list = Array.isArray(value) ? value : [value];
    if (!list.length) return { ok: false, message: 'event 条件不能为空' };
    for (const e of list) if (typeof e !== 'string' || e.length > 48) return { ok: false, message: 'event 需要事件类型字符串' };
    return { ok: true };
  }
  if (subject === 'hasItem') {
    if (typeof value === 'boolean' || typeof value === 'string') return { ok: true };
    if (Array.isArray(value)) return { ok: true };
    if (typeof value === 'object') return validateComparatorObject(value);
    return { ok: false, message: 'hasItem 需要字符串、布尔值或数组' };
  }
  if (subject === 'alive' || subject === 'dead' || subject === 'canAttack' || subject === 'canUseSkill') {
    if (typeof value === 'boolean') return { ok: true };
    if (value && typeof value === 'object') return validateComparatorObject(value);
    return { ok: false, message: `${subject} 需要布尔值` };
  }
  if (subject === 'clueCount' || subject === 'playerCount') {
    if (typeof value === 'number' && Number.isFinite(value)) return { ok: true };
    if (value && typeof value === 'object') return validateComparatorObject(value);
    return { ok: false, message: `${subject} 需要数字或比较对象` };
  }
  // role / team / handItemId / selfState：字符串或数组
  if (typeof value === 'string' || Array.isArray(value)) return { ok: true };
  if (value && typeof value === 'object') return validateComparatorObject(value);
  return { ok: false, message: `${subject} 条件值类型不合法` };
}

function evalCompare(actual, expected) {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if ('eq' in expected && !(actual === expected.eq)) return false;
    if ('neq' in expected && !(actual !== expected.neq)) return false;
    if ('gt' in expected && !(Number(actual) > expected.gt)) return false;
    if ('gte' in expected && !(Number(actual) >= expected.gte)) return false;
    if ('lt' in expected && !(Number(actual) < expected.lt)) return false;
    if ('lte' in expected && !(Number(actual) <= expected.lte)) return false;
    if ('in' in expected && !(Array.isArray(expected.in) && expected.in.includes(actual))) return false;
    return true;
  }
  if (Array.isArray(expected)) return expected.includes(actual);
  return actual === expected;
}

/**
 * 在运行时上下文里求值条件。
 * ctx: {phase, self, players, clues, flags, vars, role, team, events, view}
 */
export function evaluateCondition(cond, ctx = {}) {
  if (cond == null) return true;
  if (typeof cond === 'boolean') return cond;
  if (Array.isArray(cond)) return cond.every((c) => evaluateCondition(c, ctx));
  if (typeof cond !== 'object') return false;
  if ('not' in cond) return !evaluateCondition(cond.not, ctx);
  if ('all' in cond) return (Array.isArray(cond.all) ? cond.all : []).every((c) => evaluateCondition(c, ctx));
  if ('any' in cond) return (Array.isArray(cond.any) ? cond.any : []).some((c) => evaluateCondition(c, ctx));
  const self = ctx.self || ctx.view?.self || {};
  const phase = normalizePhase(ctx.phase ?? ctx.view?.phase, 'lobby');
  const players = ctx.players ?? ctx.view?.players ?? [];
  const clues = ctx.clues ?? ctx.view?.clues ?? [];
  let ok = true;
  if ('phase' in cond) {
    const exp = cond.phase;
    if (Array.isArray(exp)) ok = ok && exp.some((p) => normalizePhase(p) === phase);
    else if (exp && typeof exp === 'object') ok = ok && evalCompare(phase, exp);
    else ok = ok && normalizePhase(exp) === phase;
  }
  if ('alive' in cond) ok = ok && evalCompare(self.alive !== false, cond.alive);
  if ('dead' in cond) ok = ok && evalCompare(self.alive === false, cond.dead);
  if ('canAttack' in cond) ok = ok && evalCompare(!!self.canAttack, cond.canAttack);
  if ('canUseSkill' in cond) ok = ok && evalCompare(!!self.canUseSkill, cond.canUseSkill);
  if ('role' in cond) ok = ok && evalCompare(ctx.role, cond.role);
  if ('team' in cond) ok = ok && evalCompare(ctx.team, cond.team);
  if ('hasItem' in cond) {
    const v = cond.hasItem;
    const held = self.handItemId ?? null;
    if (typeof v === 'boolean') ok = ok && ((held != null) === v);
    else if (Array.isArray(v)) ok = ok && v.includes(held);
    else if (v && typeof v === 'object') ok = ok && evalCompare(held, v);
    else ok = ok && held === v;
  }
  if ('handItemId' in cond) ok = ok && evalCompare(self.handItemId ?? null, cond.handItemId);
  if ('selfState' in cond) ok = ok && evalCompare(self.state ?? null, cond.selfState);
  const cmpKeys = Object.keys(cond).filter((k) => COMPARATOR_KEYS.includes(k));
  if ('flag' in cond) ok = ok && (cmpKeys.length ? evalCompare(ctx.flags?.[cond.flag], cond) : !!ctx.flags?.[cond.flag]);
  if ('var' in cond) ok = ok && (cmpKeys.length ? evalCompare(ctx.vars?.[cond.var], cond) : !!ctx.vars?.[cond.var]);
  if ('clueCount' in cond) ok = ok && evalCompare(clues.length, cond.clueCount);
  if ('playerCount' in cond) {
    const alive = players.filter((p) => p && p.alive !== false && !p.ghost).length;
    ok = ok && evalCompare(alive, cond.playerCount);
  }
  if ('event' in cond) {
    const list = Array.isArray(ctx.events) ? ctx.events : [];
    const types = list.map((e) => (typeof e === 'string' ? e : (e?.type ?? e?.data?.type ?? e?.data?.kind ?? null))).filter(Boolean);
    const exp = cond.event;
    const wanted = Array.isArray(exp) ? exp : [exp];
    ok = ok && wanted.some((t) => types.includes(t));
  }
  return ok;
}

// ---- 状态快照宽松解析 ----

function parsePos(v) {
  if (Array.isArray(v)) return { x: numOr(v[0], 0), y: numOr(v[1], 0) };
  if (v && typeof v === 'object') return { x: numOr(v.x, 0), y: numOr(v.y, 0) };
  return { x: 0, y: 0 };
}

function parseSelf(raw, fallbackPlayerId) {
  const s = raw?.self && typeof raw.self === 'object' ? raw.self : {};
  return {
    playerId: s.playerId ?? s.id ?? raw?.playerId ?? fallbackPlayerId ?? null,
    color: s.color ?? null,
    characterId: s.characterId ?? s.character ?? null,
    alive: s.alive !== false,
    ghost: s.ghost === true || s.isGhost === true,
    isSpectator: s.isSpectator === true,
    ready: s.ready === true || s.isReady === true,
    canAttack: !!s.canAttack,
    canUseSkill: !!s.canUseSkill,
    skillState: s.skillState ?? null,
    speed: numOr(s.speed, 0),
    pos: parsePos(s.pos ?? s.position),
    handItemId: s.handItemId ?? null,
    state: s.state ?? null,
    ...(s.teamId !== undefined ? { teamId: s.teamId } : {}),
  };
}

function parsePlayer(p) {
  const raw = p.pos ?? p.position;
  const coords = Array.isArray(raw) ? raw : [raw?.x, raw?.y];
  const located = Number.isFinite(coords[0]) && Number.isFinite(coords[1]);
  return {
    ...p,
    playerId: p.playerId ?? p.id ?? null,
    characterId: p.characterId ?? p.character ?? null,
    alive: p.alive !== false,
    ghost: p.ghost === true,
    pos: located && p.visible !== false ? parsePos(raw) : null,
    state: p.state ?? null,
    handItemId: p.handItemId ?? null,
  };
}

function parseClue(c) {
  const rawPos = c.pos ?? c.position;
  return {
    ...c,
    clueId: c.clueId ?? c.id ?? null,
    kind: c.kind ?? c.type ?? null,
    pos: rawPos != null ? parsePos(rawPos) : null,
    destroyed: c.destroyed === true,
  };
}

/** 宽松解析事件数组；缺 seq 的事件保留为 seq:null（由 EventLog 用内容指纹去重）。 */
export function parseEvents(list, defaultAiId = null) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const seqRaw = e.seq ?? e.eventSeq ?? e.id;
    const seqNum = Number(seqRaw);
    const seq = seqRaw != null && Number.isFinite(seqNum) ? seqNum : null;
    const data = e.data !== undefined ? e.data : (e.payload ?? e.value ?? {});
    // 模组 AiEvent 把事件类型序列化到 t 字段；兼容旧输入的数值时间 t。
    const rawT = e.t;
    const tIsEventType = typeof rawT === 'string' && rawT.trim() !== '' && !/^-?\d+(?:\.\d+)?$/.test(rawT.trim());
    const type = e.type ?? e.kind ?? e.event ?? (tIsEventType ? rawT : null) ?? data?.type ?? data?.kind ?? null;
    const timeRaw = tIsEventType ? (e.time ?? e.ts ?? 0) : (rawT ?? e.time ?? e.ts);
    out.push({
      ...e,
      seq,
      aiId: e.aiId ?? e.ai_id ?? defaultAiId ?? null,
      t: numOr(timeRaw, 0),
      type: typeof type === 'string' ? type : null,
      data: data && typeof data === 'object' ? data : { value: data },
      scope: e.scope ?? e.visibility ?? (e.team != null ? 'team' : 'public'),
    });
  }
  return out;
}

/** 解析 /api/ai/events 的返回。 */
export function parseEventsPayload(payload, aiId = null) {
  if (!payload || typeof payload !== 'object') return { ok: false, seq: 0, events: [] };
  return {
    ok: payload.ok !== false,
    seq: numOr(payload.seq, 0),
    aiId: payload.aiId ?? aiId,
    events: parseEvents(payload.events, payload.aiId ?? aiId),
  };
}

export function parseAiEntry(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const aiId = String(a.aiId ?? a.ai_id ?? a.id ?? '');
  const self = parseSelf(a, a.playerId);
  const players = (Array.isArray(a.players) ? a.players : []).filter((p) => p && typeof p === 'object').map(parsePlayer);
  const clues = (Array.isArray(a.clues) ? a.clues : []).filter((c) => c && typeof c === 'object').map(parseClue);
  let team = a.team ?? null;
  if (typeof team === 'string') team = { id: team };
  if (team && typeof team === 'object') {
    team = { ...team, id: team.id ?? team.teamId ?? team.name ?? null };
    if (team.members == null && Array.isArray(team.playerIds)) team.members = team.playerIds;
  } else {
    team = null;
  }
  const events = parseEvents(a.events, aiId || null);
  return {
    ...a,
    aiId,
    name: a.name ?? aiId,
    playerId: a.playerId ?? self.playerId ?? null,
    self,
    players,
    clues,
    team,
    events,
  };
}

/**
 * 宽松解析 GET /api/ai/state 的返回。缺字段一律按可选处理：
 * 未知字段保留在 AI 条目上（policies 会读取 objectives/devices/corpses/trial 等扩展）。
 */
export function parseStatePayload(payload) {
  let src = payload;
  const empty = (error) => ({
    ok: false, error, version: PROTOCOL_VERSION, seq: 0, phase: 'lobby', phaseTime: 0, roundId: null,
    map: null, ais: [], events: [],
  });
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch { return empty('invalid_json'); }
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) return empty('invalid_state');
  const ais = [];
  for (const a of Array.isArray(src.ais) ? src.ais : []) {
    if (!a || typeof a !== 'object') continue;
    const entry = parseAiEntry(a);
    if (entry.aiId) ais.push(entry);
  }
  return {
    ok: src.ok !== false,
    error: src.error ?? null,
    version: numOr(src.version ?? src.protocolVersion, PROTOCOL_VERSION),
    seq: numOr(src.seq, 0),
    phase: normalizePhase(src.phase, 'lobby'),
    phaseTime: numOr(src.phaseTime ?? src.phaseElapsed, 0),
    roundId: src.roundId ?? src.round ?? null,
    map: src.map ?? null,
    ais,
    events: parseEvents(src.events, null),
  };
}

// ---- 计划脚本编译 ----

const RESERVED_STEP_KEYS = new Set([
  't', 'action', 'type', 'data', 'expect', 'if', 'when', 'condition', 'id', 'cond', 'then', 'else',
  'do', 'steps', 'count', 'times', 'max', 'repeat', 'until', 'while', 'body', 'otherwise', 'priority',
  'phase', 'conditions', 'to',
]);

/**
 * 把 LLM 计划脚本编译成带前置条件的低级意图序列。
 * plan: {id, priority?, phase?, conditions?, steps:[...]}
 * 步骤形式：低级意图 {t:'moveTo', data:{x,y}} 或 {t:'say', text:'...'}；
 * 控制形式：{t:'goto', x, y}、{t:'wait', ms}、{t:'if', cond, then:[...], else?:[...]}、
 *          {t:'repeat', count, steps:[...], until?}。
 * 返回 {ok, id, priority, phase, conditions, steps:[{t,data,if?,expect?,id?}], errors:[{index,code,message}]}。
 */
export function compilePlan(plan, options = {}) {
  const errors = [];
  const fail = (index, code, message) => { errors.push({ index, code, message }); };
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    fail(-1, 'invalid_plan', '计划必须是对象');
    return { ok: false, id: null, priority: 50, phase: null, conditions: null, steps: [], errors };
  }
  let id = plan.id ?? plan.planId;
  if (typeof id !== 'string' || !PLAN_ID_RE.test(id)) {
    fail(-1, 'invalid_id', '计划需要 1–80 位合法 id（字母、数字、_.:-）');
    id = null;
  }
  let priority = plan.priority === undefined ? 50 : Number(plan.priority);
  if (!Number.isFinite(priority)) {
    fail(-1, 'invalid_priority', 'priority 必须是数字');
    priority = 50;
  }
  priority = clampNumber(priority, 0, 1000);

  let phases = null;
  if (plan.phase !== undefined && plan.phase !== null) {
    const rawList = Array.isArray(plan.phase) ? plan.phase : [plan.phase];
    phases = [];
    for (const p of rawList) {
      if (typeof p !== 'string') { fail(-1, 'invalid_phase', 'phase 必须是字符串或字符串数组'); continue; }
      const n = normalizePhase(p, null);
      if (!n) { fail(-1, 'invalid_phase', `未知阶段: ${p}`); continue; }
      if (!phases.includes(n)) phases.push(n);
    }
    if (!phases.length) phases = null;
  }

  let baseCond = null;
  if (plan.conditions !== undefined && plan.conditions !== null) {
    const vc = validateCondition(plan.conditions);
    if (!vc.ok) fail(-1, 'invalid_condition', vc.message);
    else baseCond = plan.conditions;
  }

  const maxSteps = Math.max(1, Math.floor(Number(options.maxSteps) || 128));
  const maxRepeat = 32;
  const out = [];
  const explicitIds = new Set();
  const ctx = {
    from: options.from ?? null,
    map: options.map ?? null,
    maxSegment: options.maxSegment ?? 6,
    speed: options.speed ?? 4,
    tolerance: options.tolerance ?? 0,
    tickMs: options.tickMs ?? 100,
  };
  const combine = (conds) => {
    const list = conds.filter((c) => c != null);
    if (!list.length) return undefined;
    if (list.length === 1) return list[0];
    return { all: list };
  };

  const pushIntent = (t, data, step, conds, index) => {
    const v = validateIntent({ t, data });
    if (!v.ok) { fail(index, v.error.code, v.error.message); return; }
    if (out.length >= maxSteps) { fail(index, 'too_many_steps', `计划编译后步骤超过上限 ${maxSteps}`); return; }
    const compiled = { t: v.intent.t, data: v.intent.data };
    if (step && step.id !== undefined) {
      if (typeof step.id !== 'string' || !STEP_ID_RE.test(step.id)) {
        fail(index, 'invalid_step_id', 'step.id 需为 1–48 位合法标识');
      } else if (explicitIds.has(step.id)) {
        fail(index, 'duplicate_step_id', `step.id 重复: ${step.id}`);
      } else {
        explicitIds.add(step.id);
        compiled.id = step.id;
      }
    }
    const cond = combine(conds);
    if (cond !== undefined) compiled.if = cond;
    if (step && step.expect !== undefined) {
      const g = sanitizeGeneric(step.expect, { maxString: 160 });
      if (!g.ok) fail(index, g.code, `expect 非法: ${g.message}`);
      else compiled.expect = g.value;
    }
    out.push(compiled);
  };

  const compileStep = (step, conds, index, repeatDepth = 0) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) { fail(index, 'invalid_step', '步骤必须是对象'); return; }
    let action = step.t ?? step.action ?? step.type;
    if (action === undefined) {
      if ('if' in step && (Array.isArray(step.then) || Array.isArray(step.do))) action = 'if';
      else if ('repeat' in step && (Array.isArray(step.steps) || Array.isArray(step.do))) action = 'repeat';
      else { fail(index, 'invalid_step', '步骤缺少动作字段 t/action/type'); return; }
    }
    if (typeof action !== 'string') { fail(index, 'invalid_step', '步骤动作必须是字符串'); return; }

    if (action === 'if') {
      const cond = step.cond ?? step.condition ?? step.if ?? step.when;
      if (cond === undefined) { fail(index, 'missing_condition', 'if 步骤缺少条件 cond/if'); return; }
      const vc = validateCondition(cond);
      if (!vc.ok) { fail(index, 'invalid_condition', vc.message); return; }
      const thenSteps = step.then ?? step.do ?? step.steps;
      const elseSteps = step.else ?? step.otherwise ?? [];
      if (!Array.isArray(thenSteps)) { fail(index, 'invalid_if', 'if 步骤的 then 必须是步骤数组'); return; }
      if (elseSteps != null && !Array.isArray(elseSteps)) { fail(index, 'invalid_if', 'if 步骤的 else 必须是步骤数组'); return; }
      for (const s of thenSteps) compileStep(s, [...conds, cond], index, repeatDepth);
      for (const s of elseSteps || []) compileStep(s, [...conds, { not: cond }], index, repeatDepth);
      return;
    }

    if (action === 'repeat') {
      const rawCount = step.count ?? step.times ?? step.max ?? step.repeat;
      const count = Number(rawCount);
      if (!Number.isInteger(count) || count < 1 || count > maxRepeat) {
        fail(index, 'invalid_repeat', `repeat 次数需为 1–${maxRepeat} 的整数`);
        return;
      }
      const body = step.steps ?? step.do ?? step.body;
      if (!Array.isArray(body) || body.length === 0) { fail(index, 'invalid_repeat', 'repeat 需要非空 steps 数组'); return; }
      let loopCond = null;
      if (step.until !== undefined) {
        const vu = validateCondition(step.until);
        if (!vu.ok) { fail(index, 'invalid_condition', vu.message); return; }
        loopCond = { not: step.until };
      }
      if (repeatDepth >= 4) { fail(index, 'invalid_repeat', 'repeat 嵌套过深'); return; }
      for (let i = 0; i < count; i++) {
        const loopConds = loopCond ? [...conds, loopCond] : conds;
        for (const s of body) compileStep(s, loopConds, index, repeatDepth + 1);
      }
      return;
    }

    if (action === 'goto') {
      const x = step.x ?? step.to?.x ?? step.data?.x;
      const y = step.y ?? step.to?.y ?? step.data?.y;
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
        fail(index, 'invalid_field', 'goto 需要数值坐标 x/y');
        return;
      }
      const target = { x, y };
      let moveSteps;
      if (ctx.map && ctx.from) {
        const res = buildMoveIntents(ctx.map, ctx.from, target, {
          maxSegment: ctx.maxSegment,
          speed: ctx.speed,
          tolerance: ctx.tolerance,
          tickMs: ctx.tickMs,
        });
        if (!res.ok) { fail(index, 'no_path', `goto 目标不可达: (${x}, ${y})`); return; }
        moveSteps = res.intents.map((it) => it.data);
      } else {
        moveSteps = [{ x, y }];
      }
      ctx.from = target;
      moveSteps.forEach((data, i) => {
        const stepForIntent = i === 0 && step.id !== undefined ? { id: step.id } : {};
        if (step.expect !== undefined && i === moveSteps.length - 1) stepForIntent.expect = step.expect;
        pushIntent('moveTo', data, stepForIntent, conds, index);
      });
      return;
    }

    if (!INTENT_ACTION_SET.has(action)) { fail(index, 'unknown_action', `未知动作: ${action}`); return; }

    let data;
    if (step.data !== undefined && step.data !== null) {
      data = step.data;
    } else {
      data = {};
      for (const [k, v] of Object.entries(step)) {
        if (!RESERVED_STEP_KEYS.has(k)) data[k] = v;
      }
      // 扁平写法 {t:'emote', id:'smile'}：id 是表情 id；步骤 id 用 stepId
      if (action === 'emote' && data.id === undefined && step.id !== undefined) data.id = step.id;
    }
    let nextConds = conds;
    const extra = step.when ?? step.condition ?? (action !== 'if' ? step.if : undefined);
    if (extra !== undefined) {
      const vc = validateCondition(extra);
      if (!vc.ok) { fail(index, 'invalid_condition', vc.message); return; }
      nextConds = [...nextConds, extra];
    }
    const stepForPush = (action === 'emote' && (step.data === undefined || step.data === null) && step.id !== undefined)
      ? { ...step, id: step.stepId }
      : step;
    pushIntent(action, data, stepForPush, nextConds, index);
  };

  const steps = plan.steps ?? plan.actions;
  if (!Array.isArray(steps)) {
    fail(-1, 'invalid_steps', '计划需要 steps 数组');
  } else {
    steps.forEach((s, i) => compileStep(s, baseCond ? [baseCond] : [], i, 0));
  }

  return {
    ok: errors.length === 0,
    id,
    priority,
    phase: phases,
    conditions: baseCond,
    steps: out,
    errors,
  };
}

export default {
  PROTOCOL_VERSION,
  PHASES,
  INTENT_ACTIONS,
  normalizePhase,
  validateIntent,
  validateControl,
  validateCondition,
  evaluateCondition,
  parseStatePayload,
  parseEvents,
  parseEventsPayload,
  compilePlan,
  sanitizePublicText,
  isIntentAllowedInPhase,
};
