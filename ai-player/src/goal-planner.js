// 作用：把高层目标展开为异步任务步骤；不执行移动、发包或读取游戏隐藏状态。

import { TaskPlanner } from './tasks.js';

const MAX_WAIT_MS = 600000;
const POINT_ID_RE = /^[A-Za-z0-9_.:\-]{1,80}$/;
const ALIBI_KINDS = new Set(['mirror', 'warp', 'chat', 'flower', 'mineral']);
const TEMPLATES = new Set([
  'singleInteract',
  'itemHandoff',
  'multiDeliver',
  'triggerWaitCollect',
  'movementAccumulate',
  'minigame',
  'chainSync',
]);

function text(value) {
  return String(value ?? '').trim();
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function goalType(goal, constraints) {
  if (goal && typeof goal === 'object' && !Array.isArray(goal)) {
    return text(goal.type ?? goal.kind ?? goal.action).toLowerCase();
  }
  const raw = text(goal);
  if (!raw) return '';
  if (/^(ready|准备)$/i.test(raw)) return 'ready';
  if (/^(stop|停止)$/i.test(raw)) return 'stop';
  if (/^(wait|等待)(?:\s*[:：]?\s*\d+)?$/i.test(raw)) return 'wait';
  if (/^(move|navigate|前往)(?:\s*[:：]?\s*[A-Za-z0-9_.:\-]+)?$/i.test(raw)) return 'move';
  if (/^(task|mission|任务)(?:\s*[:：]?\s*\d+)?$/i.test(raw)) return 'task';
  if (/^(alibi|不在场证明)(?:\s*[:：]?\s*[a-z]+)?$/i.test(raw)) return 'alibi';
  if (/^(interact|交互)(?:\s*[:：]?\s*[A-Za-z0-9_.:\-]+)?$/i.test(raw)) return 'interact';
  return '';
}

function parameters(goal, constraints = {}) {
  const obj = goal && typeof goal === 'object' && !Array.isArray(goal) ? goal : {};
  const fromString = text(goal);
  const out = { ...(constraints && typeof constraints === 'object' ? constraints : {}), ...obj };
  if (!out.pointId && obj.to && typeof obj.to === 'object') out.pointId = obj.to.id ?? obj.to.pointId;
  if (!out.ms) {
    const stringWait = fromString.match(/^(?:wait|等待)\s*[:：]?\s*(\d+)/i);
    if (stringWait) out.ms = Number(stringWait[1]);
  }
  if (!out.pointId) {
    const stringMove = fromString.match(/^(?:move|navigate|前往)\s*[:：]?\s*([A-Za-z0-9_.:\-]+)/i);
    if (stringMove) out.pointId = stringMove[1];
  }
  if (!out.missionType) {
    const stringTask = fromString.match(/^(?:task|mission|任务)\s*[:：]?\s*(\d+)/i);
    if (stringTask) out.missionType = Number(stringTask[1]);
  }
  if (!out.kind) {
    const stringAlibi = fromString.match(/^(?:alibi|不在场证明)\s*[:：]?\s*([a-z]+)/i);
    if (stringAlibi) out.kind = stringAlibi[1].toLowerCase();
  }
  if (!out.targetId) {
    const stringInteract = fromString.match(/^(?:interact|交互)\s*[:：]?\s*([A-Za-z0-9_.:\-]+)/i);
    if (stringInteract) out.targetId = stringInteract[1];
  }
  return out;
}

function resolvedTemplate(override, fallback = 'singleInteract') {
  const value = text(override);
  return TEMPLATES.has(value) ? value : fallback;
}

function label(goal, fallback) {
  if (typeof goal === 'string' && text(goal)) return text(goal);
  return fallback;
}

function reject(code, error, status = 422, extra = {}) {
  return { ok: false, code, error, httpStatus: status, ...extra };
}

async function resolvePoint(middleware, aiId, pointId, tolerance) {
  const id = text(pointId);
  if (!POINT_ID_RE.test(id)) return reject('invalid_point_id', '目标需要合法 pointId', 400);
  const spatial = middleware?.spatial;
  if (!spatial || typeof spatial.revalidate !== 'function') {
    return reject('spatial_unavailable', '中间层点位服务不可用', 503);
  }
  if (!spatial.get?.(id)) return reject('unknown_point', `点位不存在: ${id}`, 404);
  const checked = await spatial.revalidate(id, { tolerance, aiId });
  if (!checked?.ok) {
    return reject(checked?.code ?? 'point_invalid', checked?.error ?? '点位校验失败', 422, {
      validation: checked?.validation ?? null,
    });
  }
  return { ok: true, point: checked.point };
}

function taskView(runtime, aiId) {
  const agent = runtime?.getAgent?.(aiId);
  if (agent?.view) return agent.view;
  const snapshot = runtime?.getSnapshot?.();
  return snapshot?.ais?.find((a) => String(a?.aiId) === String(aiId))?.view ?? null;
}

/**
 * 将受控高层目标展开为 AsyncTaskOrchestrator 任务。
 * 支持 wait/move/task/alibi/interact/ready/stop；未知语义返回明确错误，不把原始 goal 发送给模组。
 */
export async function buildGoalTask({
  aiId,
  goal,
  constraints = {},
  template = null,
  priority = 100,
  id = null,
  middleware = null,
  runtime = null,
  now = Date.now,
} = {}) {
  const type = goalType(goal, constraints);
  const p = parameters(goal, constraints);
  const baseId = id || `goal:${aiId}:${Number(typeof now === 'function' ? now() : now) || Date.now()}`;
  const base = {
    id: baseId,
    aiId: String(aiId ?? ''),
    priority: Number.isFinite(Number(priority)) ? Number(priority) : 100,
    meta: { goal: typeof goal === 'object' ? JSON.stringify(goal) : text(goal), ...(p && Object.keys(p).length ? { constraints: { ...p } } : {}) },
  };

  if (type === 'wait') {
    const ms = finiteNumber(p.ms);
    if (ms == null || ms < 1 || ms > MAX_WAIT_MS) {
      return reject('invalid_wait', `wait 目标需要 1–${MAX_WAIT_MS} 毫秒`);
    }
    return {
      ok: true,
      goalType: type,
      task: {
        ...base,
        template: resolvedTemplate(template),
        title: label(goal, `等待 ${Math.round(ms)}ms`),
        steps: [{ t: 'wait', data: { ms: Math.round(ms) } }],
      },
    };
  }

  if (type === 'stop' || type === 'ready') {
    return {
      ok: true,
      goalType: type,
      task: {
        ...base,
        template: resolvedTemplate(template),
        title: label(goal, type === 'ready' ? '准备' : '停止'),
        steps: [{ t: type, data: {} }],
      },
    };
  }

  if (type === 'move') {
    const tolerance = finiteNumber(p.tolerance) ?? 0;
    const resolved = await resolvePoint(middleware, aiId, p.pointId ?? p.anchorId, tolerance);
    if (!resolved.ok) return resolved;
    const pos = resolved.point.pos;
    return {
      ok: true,
      goalType: type,
      task: {
        ...base,
        template: resolvedTemplate(template),
        title: label(goal, `前往 ${resolved.point.id}`),
        meta: { ...base.meta, pointId: resolved.point.id },
        steps: [{ t: 'moveTo', data: { x: pos.x, y: pos.y, waypoint: true } }],
      },
    };
  }

  if (type === 'interact') {
    const targetId = text(p.targetId);
    if (!POINT_ID_RE.test(targetId)) return reject('invalid_target', 'interact 目标需要合法 targetId', 400);
    const key = text(p.key ?? 'E').toUpperCase();
    if (!['E', 'Q'].includes(key)) return reject('invalid_key', 'interact 只支持 E 或 Q');
    const tolerance = finiteNumber(p.tolerance) ?? 0;
    const resolved = await resolvePoint(middleware, aiId, p.pointId ?? p.anchorId, tolerance);
    if (!resolved.ok) return resolved;
    const pos = resolved.point.pos;
    return {
      ok: true,
      goalType: type,
      task: {
        ...base,
        template: resolvedTemplate(template),
        title: label(goal, `交互 ${targetId}`),
        meta: { ...base.meta, pointId: resolved.point.id, targetId },
        steps: [
          { t: 'moveTo', data: { x: pos.x, y: pos.y, waypoint: true } },
          { t: 'press', data: { key, targetId } },
        ],
      },
    };
  }

  if (type === 'task') {
    const missionType = finiteNumber(p.missionType ?? p.mission ?? p.typeId);
    if (!Number.isInteger(missionType) || missionType <= 0) {
      return reject('invalid_mission', 'task 目标需要非负整数 missionType');
    }
    const view = taskView(runtime, aiId);
    if (!view) return reject('view_unavailable', '当前没有可用于任务规划的法律观察视图', 503);
    const planner = new TaskPlanner();
    const candidates = planner.plan(view, { autoOnly: false, includeWait: true })
      .filter((candidate) => Number(candidate.type) === missionType);
    const candidate = candidates[0] ?? null;
    if (!candidate) {
      return reject(
        'goal_not_actionable',
        `当前公开状态无法为任务 ${missionType} 生成可执行步骤`,
        409,
        { missionType, activeMissionTypes: planner.analyze(view).activeMissionTypes },
      );
    }
    return {
      ok: true,
      goalType: type,
      task: {
        ...base,
        template: resolvedTemplate(template, candidate.waitMs == null ? 'singleInteract' : 'triggerWaitCollect'),
        title: label(goal, candidate.name ?? `任务 ${missionType}`),
        missionType,
        key: candidate.key ?? null,
        meta: { ...base.meta, missionType, deviceId: candidate.deviceId },
        steps: candidate.steps,
      },
    };
  }

  if (type === 'alibi') {
    const kind = text(p.kind).toLowerCase();
    if (kind && !ALIBI_KINDS.has(kind)) return reject('invalid_alibi_kind', 'alibi.kind 不是受支持的证明行为');
    const proposed = middleware?.proposeAlibi?.(aiId, { idle: true, now: typeof now === 'function' ? now() : now, limit: 32 });
    if (!proposed?.ok) return reject('alibi_unavailable', proposed?.error ?? '不在场证明规划器不可用', 503);
    const task = (proposed.tasks ?? []).find((item) => !kind || item?.meta?.traceKind === kind);
    if (!task) {
      return reject('no_alibi_candidate', '当前公开状态没有可执行的不在场证明目标', 409, {
        skipped: proposed.skipped ?? null,
        proposals: proposed.proposals ?? [],
      });
    }
    return {
      ok: true,
      goalType: type,
      task: { ...task, id: baseId, aiId: String(aiId), priority: base.priority },
    };
  }

  return reject(
    'unsupported_goal',
    '目标必须使用受支持的高层类型：wait、move、task、alibi、interact、ready、stop',
    422,
    { goalType: type || null },
  );
}

export default { buildGoalTask };
