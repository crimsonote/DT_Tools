// 作用：保存语义点位与自定义坐标，并调用模组校验器检查净空和可达性；不执行移动。

export const POINT_KINDS = Object.freeze([
  'entity',
  'anchor',
  'zone',
  'portal',
  'tactical',
  'custom',
]);

const ID_RE = /^[A-Za-z0-9_.:\-]{1,80}$/;
const SCOPES = new Set(['persistent', 'ephemeral', 'match']);

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nowMs(now) {
  return typeof now === 'function' ? Number(now()) || 0 : Number(now) || Date.now();
}

/** 空间知识库：只保存中间层点位，不修改游戏状态，也不把无效坐标视为可执行点。 */
export class SpatialRegistry {
  constructor({ validator = null, now = Date.now } = {}) {
    this.validator = typeof validator === 'function' ? validator : null;
    this.now = now;
    this.points = new Map();
  }

  _prune(current = nowMs(this.now)) {
    for (const [id, point] of this.points) {
      if (point.expiresAt != null && point.expiresAt <= current) this.points.delete(id);
    }
  }

  get(id) {
    this._prune();
    return this.points.get(String(id)) ?? null;
  }

  list({ mapId = null, kind = null, includeInvalid = false } = {}) {
    this._prune();
    const out = [];
    for (const p of this.points.values()) {
      if (mapId != null && p.mapId != null && p.mapId !== mapId) continue;
      if (kind != null && p.kind !== kind) continue;
      if (!includeInvalid && p.valid === false) continue;
      out.push({ ...p, pos: p.pos ? { ...p.pos } : null });
    }
    return out;
  }

  remove(id) {
    return this.points.delete(String(id));
  }

  /** 基础结构校验；物理与导航校验由 validate 负责。 */
  normalize(input = {}) {
    const id = String(input.id ?? '').trim();
    if (!ID_RE.test(id)) return { ok: false, error: 'id 非法', code: 'invalid_id' };
    const kind = String(input.kind ?? 'custom').trim().toLowerCase();
    if (!POINT_KINDS.includes(kind)) return { ok: false, error: 'kind 非法', code: 'invalid_kind' };
    const scope = String(input.scope ?? 'ephemeral').trim().toLowerCase();
    if (!SCOPES.has(scope)) return { ok: false, error: 'scope 非法', code: 'invalid_scope' };
    const needsPos = kind !== 'zone';
    let pos = null;
    if (input.pos != null || needsPos) {
      const x = finiteNumber(input.pos?.x);
      const y = finiteNumber(input.pos?.y);
      if (x == null || y == null) return { ok: false, error: '坐标 x/y 必须是有限数', code: 'invalid_position' };
      pos = { x, y };
    }
    const radius = input.radius == null ? 0 : Number(input.radius);
    if (!Number.isFinite(radius) || radius < 0) return { ok: false, error: 'radius 必须是非负数', code: 'invalid_radius' };
    const ttlMs = input.ttlMs == null ? null : Number(input.ttlMs);
    if (ttlMs != null && (!Number.isFinite(ttlMs) || ttlMs < 0)) {
      return { ok: false, error: 'ttlMs 必须是非负数', code: 'invalid_ttl' };
    }
    return {
      ok: true,
      value: {
        id,
        kind,
        scope,
        mapId: input.mapId == null ? null : String(input.mapId),
        pos,
        radius,
        tags: Array.isArray(input.tags) ? [...new Set(input.tags.map(String))].slice(0, 24) : [],
        requirements: input.requirements && typeof input.requirements === 'object' ? { ...input.requirements } : {},
        metadata: input.metadata && typeof input.metadata === 'object' ? { ...input.metadata } : {},
        ttlMs,
        valid: false,
        validation: null,
        createdAt: nowMs(this.now),
        validatedAt: null,
        expiresAt: ttlMs == null ? null : nowMs(this.now) + ttlMs,
      },
    };
  }

  /** 保存点位并执行模组校验；校验函数可以是同步或异步。 */
  async add(input, { tolerance = 0, checkReachability = false, radius = null, validate = true } = {}) {
    const n = this.normalize(input);
    if (!n.ok) return n;
    const point = n.value;
    if (validate && this.validator && point.pos) {
      const validation = await this.validator({
        point,
        aiId: input.aiId ?? null,
        x: point.pos.x,
        y: point.pos.y,
        radius: radius ?? point.radius,
        tolerance,
        checkReachability,
      });
      point.validation = validation ?? null;
      if (!validation || validation.ok !== true) {
        return {
          ok: false,
          code: validation?.code ?? 'validation_failed',
          error: validation?.error ?? '模组点位校验失败',
          validation,
        };
      }
      if (validation.candidate) point.pos = { x: Number(validation.candidate.x), y: Number(validation.candidate.y) };
      point.valid = true;
      point.validatedAt = nowMs(this.now);
    } else if (!point.pos) {
      point.valid = true;
      point.validatedAt = nowMs(this.now);
    } else {
      point.validation = { ok: false, skipped: true, error: '未提供模组校验器，坐标不可执行' };
      if (input.trusted === true) {
        point.valid = true;
        point.validatedAt = nowMs(this.now);
      }
    }
    this.points.set(point.id, point);
    return { ok: true, point: { ...point, pos: point.pos ? { ...point.pos } : null } };
  }

  async addMany(points, opts = {}) {
    const accepted = [];
    const rejected = [];
    for (const point of Array.isArray(points) ? points : []) {
      const r = await this.add(point, opts);
      if (r.ok) accepted.push(r.point);
      else rejected.push({ id: point?.id ?? null, error: r.error, code: r.code, validation: r.validation ?? null });
    }
    return { ok: rejected.length === 0, accepted, rejected };
  }

  /** 执行前重新验证已有点，避免地图或碰撞状态变化后继续使用失效坐标。 */
  async revalidate(id, opts = {}) {
    const point = this.points.get(String(id));
    if (!point) return { ok: false, code: 'not_found', error: '点位不存在' };
    const result = await this.add({ ...point, id: point.id }, {
      ...opts,
      radius: opts.radius ?? point.radius,
      aiId: opts.aiId ?? point.aiId ?? null,
      validate: true,
    });
    return result;
  }
}

export default { SpatialRegistry, POINT_KINDS };
