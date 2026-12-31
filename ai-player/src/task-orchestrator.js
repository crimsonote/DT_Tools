// 作用：管理异步任务、后台等待、动作串行与软资源租约；不直接向游戏发包。

export const TASK_TEMPLATES = Object.freeze([
  'singleInteract',
  'itemHandoff',
  'multiDeliver',
  'triggerWaitCollect',
  'movementAccumulate',
  'minigame',
  'chainSync',
]);

export const TASK_STATES = Object.freeze([
  'pending',
  'blocked',
  'active',
  'waiting',
  'ready',
  'completed',
  'failed',
  'cancelled',
]);

const ID_RE = /^[A-Za-z0-9_.:\-]{1,80}$/;

function currentMs(now) {
  return typeof now === 'function' ? Number(now()) || 0 : Number(now) || 0;
}

/** 事件是否满足等待条件；不认识的条件一律不匹配。 */
export function conditionMatches(condition, event, now = Date.now()) {
  if (!condition || typeof condition !== 'object') return false;
  const at = typeof now === 'function' ? Number(now()) || 0 : Number(now) || 0;
  const type = String(condition.type ?? '').toLowerCase();
  if (type === 'tick') return at >= Number(condition.at ?? Infinity);
  if (!event || typeof event !== 'object') return false;
  const eventType = String(event.type ?? event.t ?? '').toLowerCase();
  if (type === 'missionclear') {
    return eventType === 'missionclear' && Number(event.missionType) === Number(condition.missionType);
  }
  if (type === 'devicestate') {
    if (eventType !== 'devicestate') return false;
    if (condition.deviceId != null && Number(event.deviceId) !== Number(condition.deviceId)) return false;
    if (condition.index != null) {
      const actual = Array.isArray(event.stateList) ? event.stateList[Number(condition.index)] : undefined;
      if (condition.equals !== undefined && Number(actual) !== Number(condition.equals)) return false;
      if (condition.gte !== undefined && !(Number(actual) >= Number(condition.gte))) return false;
      if (condition.lte !== undefined && !(Number(actual) <= Number(condition.lte))) return false;
    }
    return true;
  }
  if (type === 'item') {
    return eventType === 'item' && (condition.itemId == null || Number(event.itemId) === Number(condition.itemId));
  }
  if (type === 'phase') {
    return eventType === 'phase' && String(event.phase ?? '').toLowerCase() === String(condition.phase ?? '').toLowerCase();
  }
  if (type === 'clue') {
    return eventType === 'clue' && (condition.deviceId == null || Number(event.deviceId) === Number(condition.deviceId));
  }
  return false;
}

function normalizeStep(step, index) {
  if (!step || typeof step !== 'object') return null;
  const action = String(step.t ?? step.action ?? '').trim();
  if (!action) return null;
  const resource = step.resource && typeof step.resource === 'object' ? { ...step.resource } : null;
  if (resource && (!resource.type || resource.resourceId == null)) return null;
  return {
    id: step.id == null ? `s${index + 1}` : String(step.id),
    action,
    data: step.data && typeof step.data === 'object' ? { ...step.data } : {},
    wait: step.wait && typeof step.wait === 'object' ? { ...step.wait } : null,
    resource,
    optional: step.optional === true,
  };
}

/** 异步任务编排器：一个 AI 可同时有多个任务和等待，但同一时刻只有一个身体动作。 */
export class AsyncTaskOrchestrator {
  constructor({ resources = null, now = Date.now, maxHistory = 500 } = {}) {
    this.resources = resources;
    this.now = now;
    this.maxHistory = Math.max(50, Number(maxHistory) || 500);
    this.tasks = new Map();
    this.waits = new Map();
    this.activeByAi = new Map();
    this.history = [];
    this.seq = 0;
  }

  _now(value) {
    return value == null ? currentMs(this.now) : Number(value) || 0;
  }

  _archive(task, state, reason = null, now = null) {
    task.state = state;
    task.finishedAt = this._now(now);
    task.reason = reason;
    this.history.push({
      id: task.id,
      aiId: task.aiId,
      template: task.template,
      state,
      reason,
      at: task.finishedAt,
    });
    if (this.history.length > this.maxHistory) this.history.splice(0, this.history.length - this.maxHistory);
  }

  _releaseResources(task, step = null) {
    if (!this.resources) return;
    const resources = [task.resource, step?.resource].filter(Boolean);
    for (const r of resources) {
      this.resources.release({
        type: r.type,
        resourceId: r.resourceId,
        aiId: task.aiId,
        shared: r.shared === true,
      });
    }
  }

  _acquireResource(task, step, now) {
    if (!this.resources) return { ok: true };
    const resource = step?.resource ?? task.resource;
    if (!resource) return { ok: true };
    const result = this.resources.acquire({
      type: resource.type,
      resourceId: resource.resourceId,
      aiId: task.aiId,
      ttlMs: resource.ttlMs,
      shared: resource.shared === true,
      meta: { taskId: task.id },
      now,
    });
    if (!result.ok) {
      task.state = 'blocked';
      task.blockedReason = result.code;
      task.blockedBy = result.holder ?? null;
      return result;
    }
    return result;
  }

  addTask(definition = {}, now = null) {
    const id = String(definition.id ?? `task-${++this.seq}`);
    const aiId = String(definition.aiId ?? '');
    if (!ID_RE.test(id)) return { ok: false, code: 'invalid_id', error: '任务 id 非法' };
    if (!ID_RE.test(aiId)) return { ok: false, code: 'invalid_ai', error: '任务缺少合法 aiId' };
    if (this.tasks.has(id)) return { ok: false, code: 'duplicate', error: '任务 id 已存在' };
    const template = String(definition.template ?? 'singleInteract');
    if (!TASK_TEMPLATES.includes(template)) return { ok: false, code: 'invalid_template', error: '未知任务模板' };
    const steps = [];
    for (let i = 0; i < (definition.steps?.length ?? 0); i++) {
      const step = normalizeStep(definition.steps[i], i);
      if (!step) return { ok: false, code: 'invalid_step', error: `第 ${i + 1} 步非法` };
      steps.push(step);
    }
    if (steps.length === 0) return { ok: false, code: 'empty_steps', error: '任务至少需要一个步骤' };
    const at = this._now(now);
    const task = {
      id,
      aiId,
      template,
      title: String(definition.title ?? id),
      key: definition.key == null ? null : String(definition.key),
      missionType: definition.missionType == null ? null : Number(definition.missionType),
      priority: Number.isFinite(Number(definition.priority)) ? Number(definition.priority) : 100,
      state: 'pending',
      stepIndex: 0,
      steps,
      resource: definition.resource && typeof definition.resource === 'object' ? { ...definition.resource } : null,
      meta: definition.meta && typeof definition.meta === 'object' ? { ...definition.meta } : {},
      createdAt: at,
      updatedAt: at,
      notBefore: Number.isFinite(Number(definition.notBefore)) ? Number(definition.notBefore) : at,
      expiresAt: Number.isFinite(Number(definition.expiresAt)) ? Number(definition.expiresAt) : null,
      blockedReason: null,
      blockedBy: null,
      reason: null,
      finishedAt: null,
    };
    this.tasks.set(id, task);
    return { ok: true, task: this._publicTask(task) };
  }

  getTask(id) {
    const task = this.tasks.get(String(id));
    return task ? this._publicTask(task) : null;
  }

  listTasks({ aiId = null, states = null } = {}) {
    const allowed = Array.isArray(states) ? new Set(states) : null;
    return [...this.tasks.values()]
      .filter((t) => (aiId == null || t.aiId === String(aiId)))
      .filter((t) => !allowed || allowed.has(t.state))
      .map((t) => this._publicTask(t));
  }

  _eligible(task, now) {
    if (!task) return false;
    if (!['pending', 'ready'].includes(task.state)) return false;
    if (task.notBefore > now) return false;
    if (task.expiresAt != null && task.expiresAt <= now) return false;
    return true;
  }

  /** 为一个 AI 选择一个可执行步骤；有动作正在执行时返回 null。 */
  beginNext(aiId, now = null) {
    const id = String(aiId);
    if (this.activeByAi.has(id)) return null;
    const at = this._now(now);
    for (const task of this.tasks.values()) {
      if (task.aiId === id && task.expiresAt != null && task.expiresAt <= at && !['completed', 'failed', 'cancelled'].includes(task.state)) {
        this._releaseResources(task);
        this._archive(task, 'cancelled', 'expired', at);
      }
      if (task.aiId === id && task.state === 'blocked' && this.resources) {
        const step = task.steps[task.stepIndex];
        const resource = step?.resource ?? task.resource;
        if (resource && this.resources.canAcquire({
          type: resource.type,
          resourceId: resource.resourceId,
          aiId: task.aiId,
          shared: resource.shared === true,
          now: at,
        }).ok) {
          task.state = 'pending';
          task.blockedReason = null;
          task.blockedBy = null;
        }
      }
    }
    const candidates = [...this.tasks.values()]
      .filter((t) => t.aiId === id && this._eligible(t, at))
      .sort((a, b) => (b.priority - a.priority) || (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
    for (const task of candidates) {
      const step = task.steps[task.stepIndex];
      const lease = this._acquireResource(task, step, at);
      if (!lease.ok) continue;
      task.state = 'active';
      task.blockedReason = null;
      task.blockedBy = null;
      task.updatedAt = at;
      const execution = { taskId: task.id, aiId: id, stepIndex: task.stepIndex };
      this.activeByAi.set(id, execution);
      return {
        ok: true,
        taskId: task.id,
        aiId: id,
        stepIndex: task.stepIndex,
        template: task.template,
        action: step.action,
        data: { ...step.data },
        stepId: step.id,
      };
    }
    return null;
  }

  /** 完成当前身体动作；带 wait 的步骤完成后转入后台等待并释放身体。 */
  completeStep(aiId, { ok = true, reason = null, now = null, result = null } = {}) {
    const id = String(aiId);
    const execution = this.activeByAi.get(id);
    if (!execution) return { ok: false, code: 'no_active_action', error: '该 AI 没有正在执行的动作' };
    const task = this.tasks.get(execution.taskId);
    const step = task?.steps[execution.stepIndex];
    this.activeByAi.delete(id);
    if (!task || !step) return { ok: false, code: 'stale_action', error: '任务或步骤已失效' };
    const at = this._now(now);
    task.updatedAt = at;
    task.lastResult = result;
    if (!ok) {
      this._releaseResources(task, step);
      if (step.optional) {
        task.stepIndex++;
        task.state = task.stepIndex >= task.steps.length ? 'completed' : 'pending';
        if (task.state === 'completed') this._archive(task, 'completed', null, at);
        return { ok: true, skipped: true, state: task.state };
      }
      this._archive(task, 'failed', reason ?? 'step_failed', at);
      return { ok: true, state: 'failed', reason: task.reason };
    }
    if (step.wait) {
      const waitId = `wait-${task.id}-${execution.stepIndex}`;
      this.waits.set(waitId, {
        id: waitId,
        taskId: task.id,
        aiId: task.aiId,
        condition: step.wait,
        createdAt: at,
        dueAt: Number.isFinite(Number(step.wait.at ?? step.wait.dueAt)) ? Number(step.wait.at ?? step.wait.dueAt) : null,
        deadlineAt: Number.isFinite(Number(step.wait.deadlineAt)) ? Number(step.wait.deadlineAt) : null,
      });
      task.stepIndex++;
      task.state = 'waiting';
      task.waitId = waitId;
      this._releaseResources(task, step);
      return { ok: true, state: 'waiting', waitId };
    }
    task.stepIndex++;
    this._releaseResources(task, step);
    if (task.stepIndex >= task.steps.length) {
      this._archive(task, 'completed', null, at);
      return { ok: true, state: 'completed' };
    }
    task.state = 'pending';
    return { ok: true, state: 'pending' };
  }

  registerWait({ taskId, condition, dueAt = null, deadlineAt = null, now = null } = {}) {
    const task = this.tasks.get(String(taskId));
    if (!task) return { ok: false, code: 'unknown_task', error: '任务不存在' };
    if (!condition || typeof condition !== 'object') return { ok: false, code: 'invalid_condition', error: '等待条件非法' };
    const at = this._now(now);
    const id = `wait-${task.id}-${++this.seq}`;
    this.waits.set(id, {
      id,
      taskId: task.id,
      aiId: task.aiId,
      condition: { ...condition },
      createdAt: at,
      dueAt: dueAt == null ? null : Number(dueAt),
      deadlineAt: deadlineAt == null ? null : Number(deadlineAt),
    });
    task.state = 'waiting';
    task.waitId = id;
    this._releaseResources(task);
    return { ok: true, waitId: id };
  }

  notify(event, now = null) {
    const at = this._now(now);
    const ready = [];
    for (const [id, wait] of [...this.waits]) {
      if (!conditionMatches(wait.condition, event, at)) continue;
      this.waits.delete(id);
      const task = this.tasks.get(wait.taskId);
      if (!task || ['cancelled', 'failed', 'completed'].includes(task.state)) continue;
      task.state = 'ready';
      task.updatedAt = at;
      task.waitId = null;
      ready.push({ taskId: task.id, aiId: task.aiId, waitId: id });
    }
    return ready;
  }

  /** 推进时间：到点条件转为 ready，超时等待失败并释放资源。 */
  tick(now = null) {
    const at = this._now(now);
    const ready = [];
    const failed = [];
    for (const [id, wait] of [...this.waits]) {
      const task = this.tasks.get(wait.taskId);
      if (!task) {
        this.waits.delete(id);
        continue;
      }
      if (wait.deadlineAt != null && wait.deadlineAt <= at) {
        this.waits.delete(id);
        this._releaseResources(task);
        this._archive(task, 'failed', 'wait_timeout', at);
        failed.push({ taskId: task.id, aiId: task.aiId, waitId: id, reason: 'wait_timeout' });
        continue;
      }
      if (conditionMatches(wait.condition, null, at) || (wait.dueAt != null && wait.dueAt <= at)) {
        this.waits.delete(id);
        task.state = 'ready';
        task.updatedAt = at;
        task.waitId = null;
        ready.push({ taskId: task.id, aiId: task.aiId, waitId: id });
      }
    }
    return { ready, failed };
  }

  invalidateMission(missionType, completerId, now = null, ownPlayerIds = []) {
    const at = this._now(now);
    const own = new Set(ownPlayerIds.map(String));
    const invalidated = [];
    for (const task of this.tasks.values()) {
      if (task.missionType == null || Number(task.missionType) !== Number(missionType)) continue;
      if (['completed', 'failed', 'cancelled'].includes(task.state)) continue;
      if (task.meta.keepOnOtherCompletion === true) continue;
      if (task.meta.expectedCompleterId != null && completerId != null && String(task.meta.expectedCompleterId) === String(completerId)) continue;
      if (task.meta.expectedCompleterId == null) {
        if (completerId == null || own.size === 0) continue;
        if (own.has(String(completerId))) continue;
      }
      this.cancelTask(task.id, 'mission_cleared_by_other', at);
      invalidated.push(task.id);
    }
    return invalidated;
  }

  cancelTask(id, reason = 'cancelled', now = null) {
    const task = this.tasks.get(String(id));
    if (!task || ['completed', 'failed', 'cancelled'].includes(task.state)) return false;
    for (const [waitId, wait] of [...this.waits]) {
      if (wait.taskId === task.id) this.waits.delete(waitId);
    }
    if (this.activeByAi.get(task.aiId)?.taskId === task.id) this.activeByAi.delete(task.aiId);
    this._releaseResources(task);
    this._archive(task, 'cancelled', reason, now);
    return true;
  }

  _publicTask(task) {
    return {
      ...task,
      steps: task.steps.map((s) => ({ ...s, data: { ...s.data }, wait: s.wait ? { ...s.wait } : null, resource: s.resource ? { ...s.resource } : null })),
      resource: task.resource ? { ...task.resource } : null,
      meta: { ...task.meta },
    };
  }

  snapshot() {
    return {
      tasks: [...this.tasks.values()].map((t) => this._publicTask(t)),
      waits: [...this.waits.values()].map((w) => ({ ...w, condition: { ...w.condition } })),
      active: Object.fromEntries([...this.activeByAi].map(([id, a]) => [id, { ...a }])),
      history: this.history.map((h) => ({ ...h })),
    };
  }
}

export default { AsyncTaskOrchestrator, conditionMatches, TASK_TEMPLATES, TASK_STATES };
