// 作用：在外部中间层为受控 AI 分配短期软租约；不约束其他玩家或游戏服务端。

export const LEASE_TYPES = Object.freeze([
  'standpoint',
  'device',
  'productWatch',
  'route',
]);

function prune(broker, now) {
  for (const [key, lease] of broker.leases) {
    if (lease.expiresAt != null && lease.expiresAt <= now) broker.leases.delete(key);
  }
}

/** 软资源租约表；设备和其他玩家仍可能在执行前抢占资源。 */
export class ResourceBroker {
  constructor({ now = Date.now, defaultTtlMs = 15000 } = {}) {
    this.now = now;
    this.defaultTtlMs = Number(defaultTtlMs) > 0 ? Number(defaultTtlMs) : 15000;
    this.leases = new Map();
    this.seq = 0;
  }

  _now(value) {
    return value == null ? Number(this.now()) || 0 : Number(value) || 0;
  }

  _key(type, resourceId, shared, aiId = null) {
    const base = `${type}:${resourceId}`;
    return shared ? `${base}:${aiId ?? '*'}` : base;
  }

  canAcquire({ type, resourceId, aiId, shared = false, now = null }) {
    const at = this._now(now);
    prune(this, at);
    if (!LEASE_TYPES.includes(type)) return { ok: false, code: 'invalid_type', error: '未知资源租约类型' };
    if (resourceId == null || resourceId === '') return { ok: false, code: 'invalid_resource', error: '缺少资源 ID' };
    if (!aiId) return { ok: false, code: 'invalid_ai', error: '缺少 aiId' };
    if (shared) return { ok: true };
    const key = this._key(type, resourceId, false);
    const existing = this.leases.get(key);
    if (!existing || existing.aiId === aiId) return { ok: true };
    return { ok: false, code: 'occupied', error: '资源已被其他受控 AI 预约', holder: { ...existing } };
  }

  acquire({ type, resourceId, aiId, ttlMs = null, shared = false, meta = null, now = null } = {}) {
    const at = this._now(now);
    const check = this.canAcquire({ type, resourceId, aiId, shared, now: at });
    if (!check.ok) return check;
    const key = this._key(type, String(resourceId), shared, aiId);
    const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const previous = this.leases.get(key);
    const lease = {
      id: previous?.id ?? `lease-${++this.seq}`,
      type,
      resourceId: String(resourceId),
      aiId: String(aiId),
      shared: shared === true,
      createdAt: previous?.createdAt ?? at,
      renewedAt: at,
      expiresAt: at + ttl,
      meta: meta && typeof meta === 'object' ? { ...meta } : {},
    };
    this.leases.set(key, lease);
    return { ok: true, duplicate: Boolean(previous), lease: { ...lease } };
  }

  renew({ type, resourceId, aiId, shared = false, ttlMs = null, now = null } = {}) {
    const at = this._now(now);
    prune(this, at);
    const key = this._key(type, String(resourceId), shared, aiId);
    const lease = this.leases.get(key);
    if (!lease) return { ok: false, code: 'not_found', error: '租约不存在或已过期' };
    const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    lease.renewedAt = at;
    lease.expiresAt = at + ttl;
    return { ok: true, lease: { ...lease } };
  }

  release({ type, resourceId, aiId = null, shared = false } = {}) {
    if (shared && !aiId) {
      let removed = 0;
      const prefix = `${type}:${resourceId}:`;
      for (const key of [...this.leases.keys()]) {
        if (!key.startsWith(prefix)) continue;
        this.leases.delete(key);
        removed++;
      }
      return removed > 0;
    }
    return this.leases.delete(this._key(type, String(resourceId), shared === true, aiId));
  }

  releaseByAi(aiId, { type = null } = {}) {
    let removed = 0;
    for (const [key, lease] of [...this.leases]) {
      if (lease.aiId !== String(aiId)) continue;
      if (type != null && lease.type !== type) continue;
      this.leases.delete(key);
      removed++;
    }
    return removed;
  }

  list({ type = null, resourceId = null, aiId = null, now = null } = {}) {
    prune(this, this._now(now));
    return [...this.leases.values()]
      .filter((x) => (type == null || x.type === type))
      .filter((x) => (resourceId == null || x.resourceId === String(resourceId)))
      .filter((x) => (aiId == null || x.aiId === String(aiId)))
      .map((x) => ({ ...x, meta: { ...x.meta } }));
  }

  snapshot(now = null) {
    return { leases: this.list({ now }) };
  }
}

export default { ResourceBroker, LEASE_TYPES };
