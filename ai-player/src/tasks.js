// 作用：读取 taskCatalog.json 的确定性任务规划器（只读公开状态，不分析像素/隐藏真值），产出安全单次 E 任务与等待建议。

import { readFileSync } from 'node:fs';
import { normalizePhase } from './protocol.js';
import { chooseApproachPoint, planStructuredMission, structuredCoverageEntry } from './mission-adapters.js';

const CATALOG_URL = new URL('./taskCatalog.json', import.meta.url);

/** 读取任务目录（缺省读同目录 taskCatalog.json；失败时返回空目录，不抛错）。 */
export function loadTaskCatalog(url = CATALOG_URL) {
  try {
    return JSON.parse(readFileSync(url, 'utf8'));
  } catch {
    return { missions: [], summary: {}, chains: [] };
  }
}

export const TASK_CATALOG = loadTaskCatalog();

/** 允许自动规划的阶段（field）：lobby/trial/ended 一律不出自动任务。 */
export const TASK_PLANNER_PHASES = Object.freeze(['survive', 'detective']);

// 任务目录里的设备是“用途名”（SurgeryMission/RuneStand/...）；视图里的设备 type 是 EDeviceType 名。
// 这里给出用途名前缀 → 视图设备 type 别名；deviceType 数字（EDeviceType）作为兜底。
const DEVICE_TYPE_ALIASES = Object.freeze({
  surgerymission: ['mission'],
  mission: ['mission'],
  runestand: ['rune'],
  rune: ['rune'],
  warpscience: ['warp'],
  warp: ['warp'],
  sample: ['sample'],
  miner: ['miner'],
  cancermission: ['cancer'],
  cancer: ['cancer'],
  alchemistmission: ['alchemist'],
  alchemist: ['alchemist'],
  cauldron: ['alchemist'],
  occult: ['occult'],
  occultfire: ['occult'],
  computer: ['computer'],
  charger: ['charger'],
  harvest: ['harvest'],
  drinktable: ['drink'],
  drinkstatue: ['drink'],
  drink: ['drink'],
  boiler: ['boiler'],
  mushroom: ['mushroom'],
  potion: ['potion'],
  potionscanner: ['potion'],
  collector: ['collector'],
  craft: ['craft'],
  nintendo: ['nintendo'],
  fishing: ['fishing'],
  storage: ['storage'],
  storagebattery: ['storage'],
  storagebook: ['storage'],
  storagemushroom: ['storage'],
  storagespray: ['storage'],
  bio: ['bio'],
});

// Protocol.EDeviceType 数值（视图 device.deviceType 若带数字时用）。
const DEVICE_TYPE_CODES = Object.freeze({
  mission: 6, storage: 5, harvest: 9, computer: 11, charger: 16, nintendo: 21, miner: 22,
  cancer: 23, mushroom: 25, alchemist: 26, occult: 27, collector: 29, sample: 30, craft: 31,
  rune: 32, warp: 33, boiler: 34, drink: 35, bio: 36, potion: 37, fishing: 42,
});

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function getPos(obj) {
  const p = obj?.pos ?? obj?.position ?? obj?.Pos;
  if (Array.isArray(p)) return { x: toNum(p[0]), y: toNum(p[1]) };
  if (p && typeof p === 'object') return { x: toNum(p.x ?? p.X), y: toNum(p.y ?? p.Y) };
  return null;
}

function deviceIdOf(d) {
  if (!d || typeof d !== 'object') return null;
  const v = d.deviceId ?? d.DeviceId ?? d.device_id ?? d.id;
  return v == null ? null : String(v);
}

function deviceTypeOf(d) {
  return String(d?.type ?? d?.Type ?? d?.deviceTypeName ?? '').trim().toLowerCase();
}

function deviceTypeCode(d) {
  return toNullableNum(d?.deviceType ?? d?.DeviceType ?? d?.device_type);
}

function deviceMissionType(d) {
  const n = toNum(d?.missionType ?? d?.MissionType ?? d?.mission_type, 0);
  return n > 0 ? Math.trunc(n) : 0;
}

function deviceStateList(d) {
  const s = d?.stateList ?? d?.StateList ?? d?.state_list;
  return Array.isArray(s) ? s.map((v) => toNum(v)) : null;
}

function toIntSet(v) {
  const raw = Array.isArray(v) ? v : (v === null || v === undefined ? [] : [v]);
  const out = new Set();
  for (const x of raw) {
    const n = Number(x);
    if (Number.isFinite(n) && n > 0) out.add(Math.trunc(n));
  }
  return out;
}

function compareOp(actual, op, expected) {
  switch (op) {
    case '==': return actual === expected;
    case '!=': return actual !== expected;
    case '>': return actual > expected;
    case '>=': return actual >= expected;
    case '<': return actual < expected;
    case '<=': return actual <= expected;
    default: return false;
  }
}

function evaluateToken(token, device) {
  let m = /^StateList\[(\d+)\]\s*(==|!=|>=|<=|>|<)\s*(-?\d+)$/.exec(token);
  if (m) {
    const list = deviceStateList(device);
    const idx = Number(m[1]);
    if (!list || list[idx] === undefined) return null; // 状态未知：不猜
    return compareOp(list[idx], m[2], Number(m[3]));
  }
  m = /^MissionType\s*(==|!=|>=|<=|>|<)\s*(-?\d+)$/.exec(token);
  if (m) {
    const mt = toNullableNum(device?.missionType ?? device?.MissionType ?? device?.mission_type);
    if (mt == null) return null;
    return compareOp(mt, m[1], Number(m[2]));
  }
  m = /^Bubble\s*(==|!=|>=|<=|>|<)\s*(-?\d+)$/.exec(token);
  if (m) {
    const b = toNullableNum(device?.bubble ?? device?.Bubble);
    if (b == null) return null;
    return compareOp(b, m[1], Number(m[2]));
  }
  m = /^State\s*(==|!=|>=|<=|>|<)\s*(-?\d+)$/.exec(token);
  if (m) {
    let actual = toNullableNum(device?.state);
    if (actual == null) {
      const list = deviceStateList(device);
      if (list && list[0] !== undefined) actual = list[0];
    }
    if (actual == null) return null;
    return compareOp(actual, m[1], Number(m[2]));
  }
  // 未识别的条件（例如涉及手持物品/随机提示）：不猜，按未知处理；调用方不会自动执行
  return null;
}

/**
 * 评估任务步骤上的 requires 表达式（只支持 StateList[i]/MissionType/Bubble/State 的简单比较）。
 * 返回 {ok, known, unknown, token?}：未知 token → unknown=true 且 ok=false（保守，不自动执行）。
 */
export function evaluateRequirement(expr, device) {
  if (expr === null || expr === undefined || String(expr).trim() === '') return { ok: true, known: true, unknown: false };
  const tokens = String(expr).split('&&').map((s) => s.trim()).filter(Boolean);
  let unknownToken = null;
  for (const token of tokens) {
    const r = evaluateToken(token, device);
    if (r === false) return { ok: false, known: true, unknown: false, token };
    if (r === null) unknownToken = token;
  }
  if (unknownToken != null) return { ok: false, known: false, unknown: true, token: unknownToken };
  return { ok: true, known: true, unknown: false };
}

/** 从任务步骤里取设备用途名前缀（SurgeryMission / Sample(...) / Mission(Morse) → 前缀）。 */
function catalogDeviceNames(mission) {
  const names = [];
  for (const step of Array.isArray(mission?.steps) ? mission.steps : []) {
    const raw = String(step?.device ?? '');
    const m = /^([A-Za-z][A-Za-z0-9_]*)/.exec(raw);
    if (m) names.push(m[1]);
  }
  return [...new Set(names)];
}

/** 从文本提取物品 id（10xx；展开 1032-1034 / 1046-1049 这类范围）。 */
function extractItemIds(text) {
  const s = String(text ?? '');
  const out = new Set();
  const rangeRe = /(10\d{2})\s*[-~]\s*(10\d{2})/g;
  let m;
  while ((m = rangeRe.exec(s))) {
    const a = Number(m[1]); const b = Number(m[2]);
    if (a <= b && b - a <= 12) for (let i = a; i <= b; i++) out.add(String(i));
  }
  const numRe = /\b(10\d{2})\b/g;
  while ((m = numRe.exec(s))) out.add(m[1]);
  return [...out];
}

/** 从 "from"/步骤设备文本里识别物品来源设备用途名（最长前缀优先）。 */
function sourcePrefixFromText(text) {
  const s = String(text ?? '').toLowerCase();
  const keys = Object.keys(DEVICE_TYPE_ALIASES).sort((a, b) => b.length - a.length);
  for (const k of keys) if (s.includes(k)) return k;
  const m = /^([A-Za-z][A-Za-z0-9_]*)/.exec(String(text ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

/** 等待/后置等待元数据（全部来自任务目录公开字段）。 */
function waitInfoFor(mission, fixedWaits = []) {
  const waits = Array.isArray(mission?.waits) ? mission.waits : [];
  const before = waits.filter((w) => w && w.phase === 'beforeCompletion')
    .map((w) => ({ seconds: w.seconds ?? null, effect: w.effect ?? null, note: w.note ?? null }));
  const after = waits.filter((w) => w && w.phase === 'afterClear')
    .map((w) => ({ seconds: toNum(w.seconds, 0), effect: w.effect ?? null, note: w.note ?? null }));
  const postClearWaitSeconds = toNum(mission?.postClearWaitSeconds, 0) || (after[0]?.seconds ?? 0);
  const fw = (Array.isArray(fixedWaits) ? fixedWaits : []).filter((f) => f && Number(f.mission) === Number(mission?.type));
  const produces = fw.find((f) => f.phase === 'afterClear')?.produces ?? null;
  return {
    beforeCompletion: before,
    afterClear: after,
    postClearWaitSeconds,
    serverWaitSeconds: mission?.serverWaitSeconds ?? null,
    produces,
    fixedWaits: fw.map((f) => ({ mission: f.mission, seconds: f.seconds ?? null, phase: f.phase ?? null, produces: f.produces ?? null, note: f.note ?? null })),
  };
}

/** 把 requires 拆成状态比较 / 物品要求 / 未识别三类；并抽取手持 token 内嵌的 StateList/Bubble 比较。 */
function splitRequirement(expr) {
  const raw = String(expr ?? '').split('&&').map((s) => s.trim()).filter(Boolean);
  const state = []; const item = []; const unknown = [];
  const cmpRe = /(StateList\[\d+\]|MissionType|Bubble|State)\s*(==|!=|>=|<=|>|<)\s*(-?\d+)/g;
  for (const tok of raw) {
    if (/手持|HandItemId/.test(tok)) {
      item.push(tok);
      let m; cmpRe.lastIndex = 0;
      while ((m = cmpRe.exec(tok))) state.push(`${m[1]}${m[2]}${m[3]}`);
    } else if (/^(StateList\[\d+\]|MissionType|Bubble|State)\s*(==|!=|>=|<=|>|<)\s*-?\d+$/.test(tok)) {
      state.push(tok);
    } else unknown.push(tok);
  }
  return { state, item, unknown };
}

/** 只评估状态条件（忽略手持物品 token）；返回 {ok, unknown, failed?}。 */
function evaluateStateRequirement(expr, device) {
  const parts = splitRequirement(expr);
  if (parts.unknown.length) return { ok: false, unknown: true, failed: parts.unknown[0] };
  let sawUnknown = false;
  for (const tok of parts.state) {
    const r = evaluateToken(tok, device);
    if (r === false) return { ok: false, unknown: false, failed: tok };
    if (r === null) sawUnknown = true;
  }
  return { ok: !sawUnknown, unknown: sawUnknown };
}

/** 判断手持物品是否满足 requires 中的物品条件（只读 self.handItemId 与设备公开状态）。 */
function resolveHeldItem(expr, device, self) {
  const parts = splitRequirement(expr);
  const itemText = parts.item.join(' && ');
  const handRaw = self?.handItemId ?? self?.HandItemId ?? self?.heldItemId ?? self?.heldItem ?? null;
  const hand = handRaw === null || handRaw === undefined || handRaw === '' ? null : String(handRaw);
  if (!itemText) return { ok: true, mode: 'none', required: [], hand, unknown: false };
  const ids = extractItemIds(itemText);
  if (/尚未放入|_requiredList|尚未|随机/.test(itemText) && !/StateList\[(\d+)\]/.test(itemText)) {
    return { ok: false, mode: 'sequence', required: ids, hand, unknown: true };
  }
  let m = /手持物品等于\s*StateList\[(\d+)\]/.exec(itemText);
  if (m) {
    const sl = deviceStateList(device);
    const v = sl?.[Number(m[1])];
    if (v == null) return { ok: false, mode: 'state', required: ids, hand, unknown: true };
    return { ok: hand != null && String(v) === hand, mode: 'state', required: [String(v)], hand, unknown: false };
  }
  if (/Bubble/.test(itemText)) {
    const b = toNullableNum(device?.bubble ?? device?.Bubble);
    if (b == null) return { ok: false, mode: 'bubble', required: ids, hand, unknown: true };
    return { ok: hand != null && String(b) === hand, mode: 'bubble', required: [String(b)], hand, unknown: false };
  }
  m = /StateList\[(\d+)\]/.exec(itemText);
  if (m && /_requiredItem|随机|等于/.test(itemText)) {
    const sl = deviceStateList(device);
    const v = sl?.[Number(m[1])];
    if (v == null) return { ok: false, mode: 'state', required: ids, hand, unknown: true };
    return { ok: hand != null && String(v) === hand, mode: 'state', required: [String(v)], hand, unknown: false };
  }
  if (!ids.length) return { ok: false, mode: 'unknown', required: [], hand, unknown: true };
  return { ok: hand != null && ids.includes(hand), mode: 'static', required: ids, hand, unknown: false };
}

/** 构造任务模板（前置物品/多步/等待/驱动能力需求），不读取任何隐藏状态。 */
function buildTemplate(mission, fixedWaits = TASK_CATALOG.summary?.fixedWaits ?? []) {
  const m = mission && typeof mission === 'object' ? mission : {};
  const steps = Array.isArray(m.steps) ? m.steps : [];
  const kinds = steps.map((s) => String(s?.kind ?? ''));
  const requiresText = steps.filter((s) => s && s.requires).map((s) => String(s.requires)).join(' && ');
  const category = String(m.category ?? 'unknown');
  const note = String(m.note ?? '');
  const acquireSteps = steps.filter((s) => s && s.kind === 'acquire');
  const itemText = steps.filter((s) => s && /手持|HandItemId/.test(String(s.requires ?? ''))).map((s) => String(s.requires)).join(' && ');
  const ids = new Set();
  for (const s of steps) {
    for (const id of extractItemIds(s?.item)) ids.add(id);
    for (const id of extractItemIds(s?.requires)) ids.add(id);
  }
  const blockers = [];
  let reason = null;
  let template = 'single_e';
  if (Number(m.type) === 1) {
    reason = 'minigame';
    template = 'minigame_driver';
    blockers.push('requires_surgery_stitch_popup');
  } else if (category === 'unimplemented') { reason = 'unimplemented'; template = 'unimplemented'; }
  else if (category === 'minigame' || kinds.includes('minigame') || kinds.includes('input')) {
    reason = 'minigame'; template = 'minigame_driver';
    blockers.push('requires_minigame_input');
  } else if (category === 'movement' || kinds.includes('move')) {
    reason = 'movement'; template = 'movement_driver';
    blockers.push('requires_movement_driver');
  } else if (category === 'waitThenInteract' || kinds.includes('wait')) {
    reason = 'wait_type'; template = 'wait_then_interact';
  } else if (category === 'multiInteract' || steps.some((s) => s && (s.count !== undefined || s.field !== undefined))) {
    reason = 'multi_interact'; template = 'multi_interact';
    blockers.push('multiple_interactions');
    for (const s of steps) {
      if (s && s.field) blockers.push(`field:${String(s.field)}`);
      if (s && s.count !== undefined) blockers.push(`count:${String(s.count)}`);
    }
    if (/Color/.test(requiresText + note)) blockers.push('requires_color');
    if (/OccultBookHintList|提示序列|随机/.test(note)) blockers.push('random_hint');
    if (/Index/.test(requiresText + JSON.stringify(steps))) blockers.push('requires_slot_index');
    if (itemText) blockers.push(`needs_items:${[...ids].join(',') || 'unknown'}`);
  } else if (acquireSteps.length > 0 || (itemText && steps.length > 1)) {
    reason = 'needs_item_acquire'; template = 'acquire_then_press';
    blockers.push('requires_item_acquisition');
  } else if (itemText || /HandItemId/.test(requiresText)) {
    reason = 'needs_held_item'; template = 'held_item_press';
    blockers.push('requires_held_item');
  } else if (category === 'singleE' && steps.length === 1 && kinds[0] === 'interact') {
    reason = null; template = 'single_e';
  } else { reason = 'unsupported'; template = 'unsupported'; }

  // 前置物品来源（acquire 步骤或“先按一次拾取设备、再用手持物品按目标设备”的两步任务）
  const acquireSources = [];
  let targetStepNames = catalogDeviceNames(m);
  if (reason === 'needs_item_acquire') {
    if (acquireSteps.length > 0) {
      for (const s of acquireSteps) {
        acquireSources.push({
          prefix: sourcePrefixFromText(s.from ?? s.device ?? ''),
          itemIds: extractItemIds(s.item),
          from: s.from ?? null,
          device: s.device ?? null,
        });
      }
      targetStepNames = catalogDeviceNames({ steps: steps.filter((s) => s && s.kind !== 'acquire') });
    } else if (steps.length > 1) {
      // 第一步交互拾取物品（如 Harvest 人体模型），第二步要求手持该物品
      const first = steps[0];
      acquireSources.push({
        prefix: catalogDeviceNames({ steps: [first] })[0] ?? null,
        itemIds: [...ids],
        from: first?.device ?? null,
        device: first?.device ?? null,
        viaStep: 0,
      });
      targetStepNames = catalogDeviceNames({ steps: steps.slice(1) });
    }
  }
  return {
    type: Number(m.type), enum: m.enum ?? null, name: m.name ?? null, point: Number(m.point) || 0, category,
    reason, template, autoEligible: reason === null, blockers,
    itemIds: [...ids], itemText, requiresText,
    acquireSources, targetStepNames,
    waits: waitInfoFor(m, fixedWaits),
    rawRequires: steps.map((s) => String(s?.requires ?? '')).filter(Boolean),
  };
}

/**
 * 分析一条任务目录条目（兼容旧返回字段，新增 template/itemIds/blockers/waits）。
 * reason: unimplemented | minigame | movement | wait_type | multi_interact | needs_item_acquire | needs_held_item | unsupported
 */
export function analyzeMission(mission, options = {}) {
  const tpl = buildTemplate(mission, options.fixedWaits ?? (TASK_CATALOG.summary?.fixedWaits ?? []));
  return {
    type: tpl.type,
    enum: tpl.enum,
    name: tpl.name,
    point: tpl.point,
    category: tpl.category,
    autoEligible: tpl.autoEligible,
    reason: tpl.reason,
    template: tpl.template,
    blockers: tpl.blockers,
    itemIds: tpl.itemIds,
    waits: tpl.waits,
    deviceNames: catalogDeviceNames(mission),
    requires: (Array.isArray(mission?.steps) ? mission.steps : []).filter((s) => s && s.requires).map((s) => String(s.requires)).join(' && '),
  };
}

function normalizePlannerView(view) {
  const v = view && typeof view === 'object' ? view : {};
  const mission = v.mission && typeof v.mission === 'object' ? v.mission
    : (v.missionInfo && typeof v.missionInfo === 'object' ? v.missionInfo : null);
  const progressRaw = mission
    ? (mission.progressMissionTypes ?? mission.progressTypes ?? mission.ProgressMissionTypes)
    : (v.progressMissionTypes ?? v.progressTypes);
  const waitRaw = mission
    ? (mission.waitMissionTypes ?? mission.waitTypes ?? mission.WaitMissionTypes)
    : (v.waitMissionTypes ?? v.waitTypes);
  return {
    phase: normalizePhase(v.phase ?? v.phaseName ?? 'lobby', 'lobby'),
    progress: toIntSet(progressRaw),
    wait: toIntSet(waitRaw),
    missionKnown: progressRaw !== undefined && progressRaw !== null,
    devices: (Array.isArray(v.devices) ? v.devices : []).filter((d) => d && typeof d === 'object'),
    self: v.self && typeof v.self === 'object' ? v.self : {},
    players: Array.isArray(v.players) ? v.players : [],
    gates: v.gates && typeof v.gates === 'object' ? v.gates : null,
    mission,
    phaseTime: toNullableNum(v.phaseTime ?? v.PhaseTime),
    surviveTime: toNullableNum(v.surviveTime ?? v.survivalTime ?? v.SurviveTime),
  };
}

function expectedDeviceAliases(name) {
  const key = String(name ?? '').toLowerCase();
  return DEVICE_TYPE_ALIASES[key] ?? [key];
}

function distanceOf(self, pos) {
  const sp = getPos(self);
  if (!sp || !pos) return Infinity;
  return Math.hypot(sp.x - pos.x, sp.y - pos.y);
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/**
 * 确定性任务规划器。
 * - analyze(view) → {phase, activeMissionTypes, waitingMissionTypes, candidates, auto, excluded}
 * - plan(view, {autoOnly=true}) → 有行动步骤的候选（autoOnly 时只要 auto===true 的安全子集）
 * - select(view, opts) → 最佳候选或 null
 * - coverage() → 目录级自动覆盖与未覆盖原因（报告/LLM 用）
 */
export class TaskPlanner {
  constructor({ catalog = TASK_CATALOG, phases = TASK_PLANNER_PHASES, maxCandidates = 8 } = {}) {
    this.catalog = catalog && typeof catalog === 'object' ? catalog : { missions: [] };
    this.missions = Array.isArray(this.catalog.missions) ? this.catalog.missions : [];
    this.byType = new Map();
    this.analysis = new Map();
    this.templates = new Map();
    this.fixedWaits = Array.isArray(this.catalog.summary?.fixedWaits) ? this.catalog.summary.fixedWaits : [];
    for (const m of this.missions) {
      const type = Number(m?.type);
      if (!Number.isFinite(type)) continue;
      this.byType.set(type, m);
      const tpl = buildTemplate(m, this.fixedWaits);
      this.templates.set(type, tpl);
      this.analysis.set(type, analyzeMission(m, { fixedWaits: this.fixedWaits }));
    }
    const list = Array.isArray(phases) && phases.length ? phases : TASK_PLANNER_PHASES;
    this.phases = [...new Set(list.map((p) => normalizePhase(p, 'survive')).filter(Boolean))];
    this.maxCandidates = Math.max(1, toNum(maxCandidates, 8));
  }

  mission(type) {
    return this.byType.get(Number(type)) ?? null;
  }

  analysisOf(type) {
    return this.analysis.get(Number(type)) ?? null;
  }

  /** 目录级覆盖报告：可自动、仅条件建议（等待型）、未覆盖及原因。 */
  coverage() {
    const auto = [];
    const conditional = [];
    const structured = [];
    const driverRequired = [];
    const uncovered = [];
    for (const m of this.missions) {
      const a = this.analysis.get(Number(m.type));
      if (!a) continue;
      const base = { type: a.type, enum: a.enum, name: a.name, point: a.point, category: a.category };
      const waits = a.waits && (a.waits.postClearWaitSeconds > 0 || a.waits.beforeCompletion.length || a.waits.serverWaitSeconds != null)
        ? { beforeCompletion: a.waits.beforeCompletion, postClearWaitSeconds: a.waits.postClearWaitSeconds, produces: a.waits.produces, serverWaitSeconds: a.waits.serverWaitSeconds }
        : null;
      const adapter = structuredCoverageEntry(a);
      if (adapter) {
        auto.push({ ...base, ...adapter, ...(waits ? { waits } : {}) });
      } else if (a.autoEligible) {
        auto.push({ ...base, template: a.template, auto: true, deviceNames: a.deviceNames, ...(waits ? { waits } : {}) });
      } else if (a.reason === 'wait_type') {
        conditional.push({
          ...base, reason: 'wait_type', template: a.template, auto: false,
          ...(waits ? { waits } : {}),
          note: '仅在设备状态确认可交互或已知等待时给出 wait 建议，不自动执行',
        });
      } else {
        const entry = {
          ...base, reason: a.reason, template: a.template, auto: false,
          ...(a.itemIds?.length ? { itemIds: a.itemIds } : {}),
          ...(a.blockers?.length ? { blockers: a.blockers } : {}),
          ...(waits ? { waits } : {}),
        };
        uncovered.push(entry);
        if (entry.template === 'movement_driver' || entry.template === 'minigame_driver') {
          driverRequired.push({ ...entry, driver: entry.template === 'movement_driver' ? 'movement' : 'minigame' });
        } else if (entry.template === 'acquire_then_press' || entry.template === 'held_item_press' || entry.template === 'multi_interact') {
          structured.push(entry);
        }
      }
    }
    auto.sort((x, y) => x.type - y.type);
    conditional.sort((x, y) => x.type - y.type);
    structured.sort((x, y) => x.type - y.type);
    driverRequired.sort((x, y) => x.type - y.type);
    uncovered.sort((x, y) => x.type - y.type);
    return { total: this.missions.length, auto, conditional, structured, driverRequired, uncovered };
  }

  _templateOf(mission) {
    return this.templates.get(Number(mission?.type)) ?? buildTemplate(mission, this.fixedWaits);
  }

  _postWaitMeta(mission) {
    const tpl = this._templateOf(mission);
    const w = tpl.waits || {};
    if (!(w.postClearWaitSeconds > 0)) return null;
    // 阶段倒计时和上一项任务的加时均不能证明设备已获得多少供电刻度。
    return {
      seconds: w.postClearWaitSeconds,
      produces: w.produces ?? null,
      remainingMs: null,
      remainingKnown: false,
      source: null,
      note: '清除后的产物等待；仅暴露公开计时，不推断隐藏真值',
    };
  }

  _waitMeta(mission) {
    const w = this._templateOf(mission).waits || {};
    if (!(w.postClearWaitSeconds > 0 || (w.beforeCompletion?.length) || w.serverWaitSeconds != null)) return null;
    return {
      beforeCompletion: w.beforeCompletion ?? [],
      postClearWaitSeconds: w.postClearWaitSeconds ?? 0,
      produces: w.produces ?? null,
      serverWaitSeconds: w.serverWaitSeconds ?? null,
    };
  }

  _matchDevices(info, mission, analysis) {
    const want = Number(mission.type);
    const names = analysis?.deviceNames ?? [];
    const out = [];
    const seen = new Set();
    for (const d of info.devices) {
      const mt = deviceMissionType(d);
      let hit = false;
      if (mt > 0) {
        // 设备上标注的任务类型最可靠：必须等于目标任务类型
        hit = mt === want;
      } else {
        const type = deviceTypeOf(d);
        const code = deviceTypeCode(d);
        if (!type && code == null) continue;
        for (const name of names) {
          for (const alias of expectedDeviceAliases(name)) {
            if (type && type === alias) { hit = true; break; }
            if (code != null && DEVICE_TYPE_CODES[alias] === code) { hit = true; break; }
          }
          if (hit) break;
        }
      }
      if (!hit) continue;
      const id = deviceIdOf(d);
      if (id == null || seen.has(id)) continue;
      seen.add(id);
      out.push(d);
    }
    // 同类设备中若有明确标注当前任务类型的实例，只使用这些实例，避免未激活的同类型设备被误选。
    const exact = out.filter((d) => deviceMissionType(d) === want);
    return exact.length ? exact : out;
  }

  _makeCandidate(info, mission, analysis, device, best, { auto = true, reason = null, waitMs = null, template = 'single_e' } = {}) {
    const selfPos = getPos(info.self);
    const steps = [];
    if (!selfPos || best.dist > 0.5) {
      steps.push({ t: 'moveTo', data: { x: round3(best.pos.x), y: round3(best.pos.y) } });
    }
    if (waitMs != null) steps.push({ t: 'wait', data: { ms: Math.max(0, Math.min(60000, Math.round(waitMs))) } });
    steps.push({ t: 'press', data: { key: 'E', targetId: String(best.deviceId) } });
    return {
      type: Number(mission.type),
      enum: analysis.enum,
      name: analysis.name,
      point: analysis.point,
      category: analysis.category,
      deviceId: String(best.deviceId),
      deviceType: best.deviceType ?? null,
      devicePos: { x: round3(best.pos.x), y: round3(best.pos.y) },
      distance: round2(best.dist),
      key: 'E',
      auto,
      ready: true,
      reason,
      template,
      waitMs: waitMs == null ? null : Math.round(waitMs),
      steps,
      waits: this._waitMeta(mission),
      postWait: this._postWaitMeta(mission),
      priority: analysis.point,
      tags: ['task', 'mission'],
    };
  }

  /** 追加“接近设备 + press E targetId”两步（已在设备旁且是首步时省略 moveTo）。 */
  _appendPress(steps, info, pos, deviceId) {
    const selfPos = getPos(info.self);
    if (steps.length > 0 || !selfPos || distanceOf(info.self, pos) > 0.5) {
      steps.push({ t: 'moveTo', data: { x: round3(pos.x), y: round3(pos.y) } });
    }
    steps.push({ t: 'press', data: { key: 'E', targetId: String(deviceId) } });
  }

  /** 结构化 advisory 候选的统一字段（auto 恒 false；只用已有 moveTo/press/wait 意图）。 */
  _structuredCandidate(info, mission, analysis, { template, reason, steps, deviceId = null, device = null, extra = {} }) {
    const pos = device ? bestApproachPos(device, info.self) : null;
    return {
      type: Number(mission.type), enum: analysis.enum, name: analysis.name, point: analysis.point, category: analysis.category,
      template, auto: false, ready: true, reason,
      deviceId: deviceId ?? (device ? deviceIdOf(device) : null),
      deviceType: device ? (deviceTypeOf(device) || null) : null,
      devicePos: pos ? { x: round3(pos.x), y: round3(pos.y) } : null,
      distance: pos ? round2(distanceOf(info.self, pos)) : null,
      key: 'E',
      steps,
      requires: { items: analysis.itemIds ?? [], ...(extra.requires ?? {}) },
      ...extra,
      waits: this._waitMeta(mission),
      postWait: this._postWaitMeta(mission),
      blockers: analysis.blockers ?? [],
      priority: analysis.point,
      tags: ['task', 'mission', `template:${template}`],
    };
  }

  /** 解析物品来源设备：用途名前缀 → 设备 type 别名/数字；多台时优先 missionType 匹配，否则视为歧义。 */
  _resolveSourceDevices(info, prefix, mission) {
    const aliases = expectedDeviceAliases(prefix);
    const all = info.devices.filter((d) => {
      const type = deviceTypeOf(d);
      const code = deviceTypeCode(d);
      return aliases.some((a) => (type && type === a) || (code != null && DEVICE_TYPE_CODES[a] === code));
    });
    if (!all.length) return [];
    const mt = all.filter((d) => deviceMissionType(d) === Number(mission?.type));
    if (mt.length) return mt;
    const zero = all.filter((d) => deviceMissionType(d) === 0);
    return zero.length ? zero : all;
  }

  _baseExcluded(analysis, extra = {}) {
    return {
      type: analysis.type, enum: analysis.enum, name: analysis.name, point: analysis.point, category: analysis.category,
      template: analysis.template, ...extra,
    };
  }

  /** 需前置物品（acquire/拾取）任务：能唯一映射来源+目标设备时给 advisory 步骤（auto=false）。 */
  _acquireCandidate(info, mission, analysis, excluded) {
    const tpl = this._templateOf(mission);
    const base = this._baseExcluded(analysis, { blockers: analysis.blockers });
    let targetDevices = this._matchDevices(info, mission, analysis);
    const targetExact = targetDevices.filter((d) => deviceMissionType(d) === Number(mission.type));
    if (targetExact.length) targetDevices = targetExact;
    if (!targetDevices.length) {
      excluded.push({ ...base, reason: 'no_device' });
      return null;
    }
    let targetBest = null; let sawUnknown = false; let sawNotReady = false; let failedToken = null;
    for (const d of targetDevices) {
      const st = evaluateStateRequirement(analysis.requires, d);
      if (st.unknown) { sawUnknown = true; continue; }
      if (!st.ok) { sawNotReady = true; if (st.failed) failedToken = st.failed; continue; }
      const id = deviceIdOf(d); const pos = bestApproachPos(d, info.self);
      if (id == null || !pos) { sawUnknown = true; continue; }
      const dist = distanceOf(info.self, pos);
      if (!targetBest || dist < targetBest.dist) targetBest = { id, pos, dist, device: d };
    }
    if (!targetBest) {
      excluded.push({
        ...base,
        reason: sawNotReady ? 'device_not_ready' : (sawUnknown ? 'device_state_unknown' : 'no_device'),
        ...(failedToken ? { token: failedToken } : {}),
        matchedDevices: targetDevices.map((d) => deviceIdOf(d)),
      });
      return null;
    }
    // 已手持目标物品：只按目标设备（仍是 advisory，不自动）
    const handRaw = info.self?.handItemId ?? info.self?.HandItemId ?? info.self?.heldItemId ?? info.self?.heldItem ?? null;
    const hand = handRaw == null || handRaw === '' ? null : String(handRaw);
    const targetItem = resolveHeldItem(analysis.requires, targetBest.device, info.self);
    if (targetItem.unknown) {
      // 目标设备要求的手持物品无法从公开状态确定（如 Bubble/StateList 缺失）
      excluded.push({ ...base, reason: 'device_state_unknown', itemIds: tpl.itemIds });
      return null;
    }
    if (hand && (tpl.itemIds ?? []).includes(hand) && targetItem.ok) {
      const steps = []; this._appendPress(steps, info, targetBest.pos, targetBest.id);
      return this._structuredCandidate(info, mission, analysis, {
        template: 'held_item_press', reason: 'advisory_held_item_ready', steps,
        deviceId: targetBest.id, device: targetBest.device,
        extra: {
          heldItem: hand, itemMode: targetItem.mode, sourceSkipped: true,
          requires: { items: targetItem.required, targetDeviceId: targetBest.id },
        },
      });
    }
    const src = tpl.acquireSources?.[0];
    if (!src || !src.prefix) {
      excluded.push({ ...base, reason: 'source_device_missing', itemIds: tpl.itemIds });
      return null;
    }
    const sources = this._resolveSourceDevices(info, src.prefix, mission);
    if (!sources.length) { excluded.push({ ...base, reason: 'source_device_missing', source: src.prefix, itemIds: tpl.itemIds }); return null; }
    if (sources.length > 1) {
      excluded.push({ ...base, reason: 'source_device_ambiguous', source: src.prefix, itemIds: tpl.itemIds, matchedDevices: sources.map((d) => deviceIdOf(d)) });
      return null;
    }
    const s = sources[0]; const sid = deviceIdOf(s); const spos = bestApproachPos(s, info.self);
    if (sid == null || !spos) { excluded.push({ ...base, reason: 'source_device_missing', source: src.prefix, itemIds: tpl.itemIds }); return null; }
    const steps = [];
    this._appendPress(steps, info, spos, sid);
    this._appendPress(steps, info, targetBest.pos, targetBest.id);
    const itemIds = tpl.itemIds.length ? tpl.itemIds : (src.itemIds ?? []);
    return this._structuredCandidate(info, mission, analysis, {
      template: 'acquire_then_press', reason: 'advisory_item_sequence', steps,
      deviceId: targetBest.id, device: targetBest.device,
      extra: {
        sourceDevice: { deviceId: sid, type: deviceTypeOf(s) || null, pos: { x: round3(spos.x), y: round3(spos.y) } },
        requires: { items: itemIds, source: src.prefix, sourceDeviceId: sid, targetDeviceId: targetBest.id },
      },
    });
  }

  /** 需手持物品的单步任务：只有手持满足且设备状态可验证时给 advisory press；否则给明确 excluded。 */
  _heldCandidate(info, mission, analysis, excluded) {
    const tpl = this._templateOf(mission);
    const base = this._baseExcluded(analysis, { blockers: analysis.blockers });
    let matched = this._matchDevices(info, mission, analysis);
    const exact = matched.filter((d) => deviceMissionType(d) === Number(mission.type));
    if (exact.length) matched = exact;
    if (!matched.length) { excluded.push({ ...base, reason: 'no_device' }); return null; }
    let best = null; let sawUnknown = false; let sawNotReady = false; let sawItemMissing = false;
    let failedToken = null; let lastRequired = analysis.itemIds ?? []; let lastMode = null;
    for (const d of matched) {
      const st = evaluateStateRequirement(analysis.requires, d);
      const item = resolveHeldItem(analysis.requires, d, info.self);
      if (item.required?.length) lastRequired = item.required;
      lastMode = item.mode;
      if (st.unknown || item.unknown) sawUnknown = true;
      if (!st.ok) { if (!st.unknown) { sawNotReady = true; if (st.failed) failedToken = st.failed; } continue; }
      if (!item.ok) { if (!item.unknown) sawItemMissing = true; continue; }
      const id = deviceIdOf(d); const pos = bestApproachPos(d, info.self);
      if (id == null || !pos) { sawUnknown = true; continue; }
      const dist = distanceOf(info.self, pos);
      if (!best || dist < best.dist) best = { id, pos, dist, device: d, item };
    }
    if (best) {
      const steps = []; this._appendPress(steps, info, best.pos, best.id);
      return this._structuredCandidate(info, mission, analysis, {
        template: 'held_item_press', reason: 'advisory_held_item_ready', steps,
        deviceId: best.id, device: best.device,
        extra: {
          heldItem: best.item.hand,
          itemMode: best.item.mode,
          requires: { items: best.item.required, targetDeviceId: best.id },
        },
      });
    }
    let reason = 'needs_held_item';
    if (sawItemMissing) reason = 'needs_held_item';
    else if (sawUnknown) reason = 'device_state_unknown';
    else if (sawNotReady) reason = 'device_not_ready';
    excluded.push({
      ...base, reason,
      ...(reason === 'needs_held_item' ? { required: lastRequired, itemMode: lastMode } : {}),
      ...(failedToken ? { token: failedToken } : {}),
      matchedDevices: matched.map((d) => deviceIdOf(d)),
    });
    return null;
  }

  _templateExcluded(info, mission, analysis) {
    const tpl = this._templateOf(mission);
    const waits = this._waitMeta(mission);
    const postWait = this._postWaitMeta(mission);
    return {
      ...this._baseExcluded(analysis, {}),
      reason: analysis.reason,
      auto: false,
      blockers: analysis.blockers ?? [],
      ...(analysis.itemIds?.length ? { itemIds: analysis.itemIds } : {}),
      ...(tpl.acquireSources?.length ? { acquireSources: tpl.acquireSources.map((s) => ({ prefix: s.prefix, itemIds: s.itemIds ?? [] })) } : {}),
      ...(analysis.template === 'movement_driver' ? { driver: 'movement', capability: 'movement_driver' } : {}),
      ...(analysis.template === 'minigame_driver' ? { driver: 'minigame', capability: 'minigame_input' } : {}),
      ...(waits ? { waits } : {}),
      ...(postWait ? { postWait } : {}),
    };
  }

  _bestDevice(info, devices, evaluate) {
    let best = null;
    for (const d of devices) {
      const res = evaluate(d);
      if (!res || !res.ready) continue;
      const id = deviceIdOf(d);
      const pos = bestApproachPos(d, info.self);
      if (id == null || !pos) continue;
      const dist = distanceOf(info.self, pos);
      if (!best || dist < best.dist || (dist === best.dist && id.localeCompare(best.deviceId) < 0)) {
        best = { deviceId: id, pos, dist, deviceType: deviceTypeOf(d) || null, extra: res };
      }
    }
    return best;
  }

  _autoCandidate(info, mission, analysis, excluded) {
    const matched = this._matchDevices(info, mission, analysis);
    const base = { type: analysis.type, enum: analysis.enum, name: analysis.name, point: analysis.point, category: analysis.category };
    if (!matched.length) {
      excluded.push({ ...base, reason: 'no_device' });
      return null;
    }
    let sawUnknown = false;
    let sawNotReady = false;
    let lastToken = null;
    const ready = [];
    for (const d of matched) {
      const req = evaluateRequirement(analysis.requires, d);
      if (req.unknown) { sawUnknown = true; lastToken = req.token ?? null; continue; }
      if (!req.ok) { sawNotReady = true; lastToken = req.token ?? null; continue; }
      const id = deviceIdOf(d);
      const pos = bestApproachPos(d, info.self);
      if (id == null || !pos) continue;
      ready.push({
        deviceId: id,
        pos,
        dist: distanceOf(info.self, pos),
        deviceType: deviceTypeOf(d) || null,
      });
    }
    if (!ready.length) {
      excluded.push({
        ...base,
        reason: sawNotReady ? 'device_not_ready' : (sawUnknown ? 'device_state_unknown' : 'no_device'),
        ...(lastToken ? { token: lastToken } : {}),
        matchedDevices: matched.map((d) => deviceIdOf(d)),
      });
      return null;
    }
    ready.sort((a, b) => (a.dist - b.dist) || String(a.deviceId).localeCompare(String(b.deviceId)));
    const best = ready[0];
    const candidate = this._makeCandidate(info, mission, analysis, best.deviceId, best, { auto: true });
    if (ready.length > 1) {
      candidate.alternates = ready.slice(1, this.maxCandidates).map((x) => ({
        deviceId: String(x.deviceId),
        devicePos: { x: round3(x.pos.x), y: round3(x.pos.y) },
        distance: round2(x.dist),
        deviceType: x.deviceType,
      }));
    }
    return candidate;
  }

  /** 等待型（如 14 调节室内温度）：只在设备状态可交互或已确认等待时给出建议；auto 恒为 false。 */
  _waitCandidate(info, mission, analysis, excluded) {
    const matched = this._matchDevices(info, mission, analysis);
    const base = { type: analysis.type, enum: analysis.enum, name: analysis.name, point: analysis.point, category: analysis.category };
    if (!matched.length) {
      excluded.push({ ...base, reason: 'no_device' });
      return null;
    }
    let sawUnknown = false;
    let sawNotReady = false;
    for (const d of matched) {
      const list = deviceStateList(d);
      const id = deviceIdOf(d);
      const pos = bestApproachPos(d, info.self);
      if (!list || list.length === 0 || id == null || !pos) { sawUnknown = true; continue; }
      const s0 = list[0];
      const s1 = toNullableNum(list[1]);
      const s2 = toNullableNum(list[2]);
      const dist = distanceOf(info.self, pos);
      let kind = null;
      let waitMs = null;
      if (s0 === 3) {
        kind = 'ready';
      } else if (s0 === 2) {
        if (s2 == null) { sawUnknown = true; continue; }
        const total = s1 != null && s1 > 0 ? s1 : 20;
        const remaining = Math.max(0, total - s2) * 1000;
        kind = 'wait';
        waitMs = Math.max(1000, Math.min(60000, remaining));
      } else {
        sawNotReady = true;
        continue;
      }
      const candidate = this._makeCandidate(info, mission, analysis, id, { deviceId: id, pos, dist, deviceType: deviceTypeOf(d) || null }, {
        auto: false,
        reason: kind === 'wait' ? 'wait_in_progress' : 'wait_ready',
        waitMs,
        template: 'wait_then_interact',
      });
      candidate.waitSource = kind === 'wait' ? 'StateList[1]/StateList[2]' : null;
      candidate._dist = dist;
      candidate._kindRank = kind === 'ready' ? 0 : 1;
      // 暂存，循环后取最优
      matched._pick = matched._pick || [];
      matched._pick.push(candidate);
    }
    const picks = matched._pick || [];
    if (!picks.length) {
      excluded.push({ ...base, reason: sawNotReady ? 'device_not_ready' : (sawUnknown ? 'device_state_unknown' : 'no_device'), matchedDevices: matched.map((d) => deviceIdOf(d)) });
      return null;
    }
    picks.sort((a, b) => (a._kindRank - b._kindRank) || (a._dist - b._dist) || a.deviceId.localeCompare(b.deviceId));
    const chosen = picks[0];
    delete chosen._dist;
    delete chosen._kindRank;
    return chosen;
  }

  /**
   * 分析当前视图：活跃任务（progressMissionTypes）里哪些可规划、哪些被排除及原因。
   * 不读取像素；只使用 mission/devices/self/players/gates/phase。
   */
  analyze(view) {
    const info = normalizePlannerView(view);
    const excluded = [];
    let active = [];
    if (info.missionKnown) active = [...info.progress].sort((a, b) => a - b);
    else {
      active = [...new Set(info.devices.map(deviceMissionType).filter((t) => t > 0))].sort((a, b) => a - b);
    }
    // 排队中的任务（waitMissionTypes）尚未开始，不能交互
    for (const type of [...info.wait].filter((t) => !active.includes(t)).sort((a, b) => a - b)) {
      const m = this.byType.get(type);
      excluded.push({ type, enum: m?.enum ?? null, name: m?.name ?? null, point: m?.point ?? null, reason: 'queued_wait' });
    }
    const candidates = [];
    if (!this.phases.includes(info.phase)) {
      for (const type of active) {
        const m = this.byType.get(type);
        excluded.push({ type, enum: m?.enum ?? null, name: m?.name ?? null, point: m?.point ?? null, reason: 'phase_not_field' });
      }
      return { ok: true, phase: info.phase, activeMissionTypes: active, waitingMissionTypes: [...info.wait].sort((a, b) => a - b), candidates: [], auto: [], excluded };
    }
    for (const type of active) {
      const mission = this.byType.get(type);
      const analysis = this.analysis.get(type);
      if (!mission || !analysis) {
        excluded.push({ type, name: null, reason: 'unknown_mission' });
        continue;
      }
      const structured = planStructuredMission(info, mission, analysis);
      if (structured.supported) {
        if (structured.candidate) {
          structured.candidate.waits = this._waitMeta(mission);
          structured.candidate.postWait = this._postWaitMeta(mission);
          candidates.push(structured.candidate);
        }
        else if (structured.excluded) excluded.push(structured.excluded);
        continue;
      }
      if (analysis.reason === 'wait_type') {
        const c = this._waitCandidate(info, mission, analysis, excluded);
        if (c) candidates.push(c);
        continue;
      }
      if (analysis.autoEligible) {
        const c = this._autoCandidate(info, mission, analysis, excluded);
        if (c) candidates.push(c);
        continue;
      }
      if (analysis.reason === 'needs_item_acquire') {
        const c = this._acquireCandidate(info, mission, analysis, excluded);
        if (c) candidates.push(c);
        continue;
      }
      if (analysis.reason === 'needs_held_item') {
        const c = this._heldCandidate(info, mission, analysis, excluded);
        if (c) candidates.push(c);
        continue;
      }
      excluded.push(this._templateExcluded(info, mission, analysis));
    }
    for (const c of candidates) {
      const mission = this.mission(c.type);
      // 摩斯机由模组 AiInteractionTiming 延迟提交，服务端固定等待为零。
      const occupied = c.type === 37 ? 10 : 0;
      const wait = (c.steps ?? []).reduce((sum, s) => sum + (s.t === 'wait' ? Number(s.data?.ms ?? 0) / 1000 : 0), 0);
      const before = c.template === 'wait_then_interact' ? wait : Math.max(wait, mission.serverWaitSeconds ?? 0);
      let pos = getPos(info.self);
      let travel = 0;
      for (const step of c.steps ?? []) {
        if (step.t !== 'moveTo') continue;
        if (!pos || !(info.self.speed > 0)) { travel = null; break; }
        travel += Math.hypot(step.data.x - pos.x, step.data.y - pos.y) / info.self.speed;
        pos = step.data;
      }
      c.timing = {
        travelSeconds: travel, occupiedSeconds: occupied, beforeClearSeconds: before,
        afterClearSeconds: mission.postClearWaitSeconds ?? 0,
        estimatedClearSeconds: travel == null || mission.serverWaitSeconds == null || !c.auto ? null : travel + occupied + before,
        traceOnCompletion: mission.traceOnCompletion ?? null,
      };
    }
    candidates.sort((a, b) => (Number(b.auto) - Number(a.auto))
      || (b.point - a.point)
      || ((a.timing.estimatedClearSeconds ?? Infinity) - (b.timing.estimatedClearSeconds ?? Infinity))
      || ((a.distance ?? Infinity) - (b.distance ?? Infinity))
      || (a.type - b.type)
      || String(a.deviceId).localeCompare(String(b.deviceId)));
    return {
      ok: true,
      phase: info.phase,
      activeMissionTypes: active,
      waitingMissionTypes: [...info.wait].sort((a, b) => a - b),
      candidates: candidates.slice(0, this.maxCandidates),
      auto: candidates.filter((c) => c.auto === true).slice(0, this.maxCandidates),
      excluded,
    };
  }

  /**
   * 返回行动候选（带 steps）；默认 autoOnly=true 只返回可自动执行的安全子集。
   * includeWait=false 时排除等待型建议。
   */
  plan(view, { autoOnly = true, includeWait = true } = {}) {
    const out = this.analyze(view);
    return out.candidates
      .filter((c) => Array.isArray(c.steps) && c.steps.length > 0)
      .filter((c) => (autoOnly ? c.auto === true : (includeWait || c.auto === true)))
      .map((c) => ({ ...c, steps: c.steps.map((s) => ({ t: s.t, data: { ...s.data } })) }));
  }

  select(view, opts = {}) {
    return this.plan(view, opts)[0] ?? null;
  }

  advisory(view) {
    return this.analyze(view);
  }
}

function bestApproachPos(d, self) {
  return chooseApproachPoint(d, getPos(self));
}

let defaultPlanner = null;

export function getDefaultTaskPlanner() {
  if (!defaultPlanner) defaultPlanner = new TaskPlanner({ catalog: TASK_CATALOG });
  return defaultPlanner;
}

export function createTaskPlanner(options = {}) {
  return new TaskPlanner(options);
}

/** 便捷函数：用默认目录规划安全任务。 */
export function planTasks(view, options = {}) {
  const planner = options.planner instanceof TaskPlanner ? options.planner : getDefaultTaskPlanner();
  return planner.plan(view, options);
}

export function selectTask(view, options = {}) {
  return planTasks(view, options)[0] ?? null;
}

/** 目录级覆盖：可直接用于 README/报告的“自动覆盖任务与未覆盖原因”。 */
export function taskCoverage(catalog = TASK_CATALOG) {
  return new TaskPlanner({ catalog }).coverage();
}

export default { TaskPlanner, TASK_CATALOG, loadTaskCatalog, analyzeMission, evaluateRequirement, taskCoverage, planTasks, selectTask };
