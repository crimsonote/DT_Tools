// 作用：为白色 AI 在空闲窗口选择正常且可验证的不在场证明行为；不直接修改证据或游戏状态。

const KIND_RULES = Object.freeze({
  mirror: {
    priority: 100,
    available: (d) => Number(d?.stateList?.[0] ?? 0) !== 1,
  },
  warp: {
    priority: 85,
    available: (d) => Number(d?.stateList?.[0] ?? 0) === 0,
  },
  chat: {
    priority: 80,
    available: (d) => Number(d?.stateList?.[0] ?? 0) === 0 && !d?.owner,
  },
  flower: {
    priority: 55,
    available: (d) => Number(d?.stateList?.[0] ?? -1) === 2,
  },
  mineral: {
    priority: 45,
    available: (d) => Number(d?.stateList?.[1] ?? 0) === 0,
  },
});

function norm(value) {
  return String(value ?? '').trim().toLowerCase();
}

function pointOf(value) {
  const p = value?.pos ?? value?.position ?? value;
  const x = Number(p?.x ?? p?.X);
  const y = Number(p?.y ?? p?.Y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function distance(a, b) {
  if (!a || !b) return 0;
  return Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y));
}

/** 识别设备可作为哪类公开不在场证明动作；不认识返回 null。 */
export function classifyAlibiDevice(device) {
  const type = norm(device?.type ?? device?.deviceTypeName);
  const kind = norm(device?.kind);
  if (type === 'mirror' || kind === 'mirror') return 'mirror';
  if (type === 'warp' || kind === 'warp') return 'warp';
  if (type === 'chatdevice' || kind === 'chatdevice') return 'chat';
  if (type === 'flower' || kind === 'flower') return 'flower';
  if (type === 'mineral' || kind === 'mineral') return 'mineral';
  return null;
}

function hasEmptyHand(self) {
  const hand = Number(self?.handItemId ?? self?.hand?.dataId ?? -1);
  return !Number.isFinite(hand) || hand <= 0 || hand === 4001;
}

/** 低优先级计划器：只在白色、生存期、无紧急任务时产出可执行提案。 */
export class AlibiPlanner {
  constructor({ ledger, broker = null, now = Date.now, slotSeconds = 60 } = {}) {
    this.ledger = ledger;
    this.broker = broker;
    this.now = now;
    this.slotSeconds = Math.max(1, Number(slotSeconds) || 60);
  }

  _now(value) {
    return value == null ? Number(typeof this.now === 'function' ? this.now() : this.now) || 0 : Number(value) || 0;
  }

  plan({
    aiId,
    role = 'white',
    phase = 'survive',
    self = {},
    devices = [],
    protectedResources = [],
    gameTime = null,
    now = null,
    limit = 3,
    idle = false,
  } = {}) {
    const at = this._now(now);
    if (!aiId) return { ok: false, code: 'invalid_ai', error: '缺少 aiId', proposals: [] };
    if (norm(role) !== 'white') return { ok: true, skipped: 'not_white', proposals: [] };
    if (norm(phase) !== 'survive') return { ok: true, skipped: 'phase', proposals: [] };
    if (!idle) {
      return { ok: true, proposals: [], note: '仅在调度器确认无紧急任务或已在等待窗口时调用' };
    }
    const t = Number.isFinite(Number(gameTime)) ? Number(gameTime) : Math.floor(at / 1000);
    const slot = Math.floor(t / this.slotSeconds);
    const protectedSet = new Set((protectedResources || []).map(String));
    const selfPos = pointOf(self?.pos);
    const proposals = [];

    for (const device of Array.isArray(devices) ? devices : []) {
      if (!device || device.deviceId == null) continue;
      const kind = classifyAlibiDevice(device);
      if (!kind) continue;
      const rule = KIND_RULES[kind];
      if (!rule.available(device)) continue;
      if ((kind === 'flower' || kind === 'mineral') && !hasEmptyHand(self)) continue;
      const pos = pointOf(device);
      if (!pos) continue;
      const deviceId = Number(device.deviceId);
      const resourceId = `device:${deviceId}`;
      if (protectedSet.has(resourceId) || protectedSet.has(String(deviceId))) continue;
      if (this.ledger?.hasRecent(aiId, deviceId, t, 0)) continue;
      if (this.broker) {
        const check = this.broker.canAcquire({
          type: 'device',
          resourceId,
          aiId,
          shared: false,
          now: at,
        });
        if (!check.ok) continue;
      }
      const dist = distance(selfPos, pos);
      const score = rule.priority - dist / 10000;
      proposals.push({
        kind,
        deviceId,
        device,
        pos,
        score,
        distance: dist,
        resource: { type: 'device', resourceId, ttlMs: 20000 },
      });
    }

    proposals.sort((a, b) => (b.score - a.score) || (a.deviceId - b.deviceId));
    const tasks = proposals.slice(0, Math.max(1, Math.min(10, Number(limit) || 3))).map((p) => {
      const steps = [
        { id: 'approach', t: 'moveTo', data: { x: p.pos.x, y: p.pos.y }, resource: p.resource },
      ];
      if (p.kind === 'mirror') {
        steps[0] = {
          ...steps[0],
          wait: { type: 'devicestate', deviceId: p.deviceId, index: 1, equals: Number(self.playerId ?? 0), deadlineAt: at + 15000 },
        };
      } else {
        steps.push({ id: 'use', t: 'press', data: { key: 'E', targetId: p.deviceId }, resource: p.resource });
        if (p.kind === 'chat') {
          steps.push({ id: 'speak', t: 'say', data: { text: '我先在发信机这里留个记录。', channel: 'public' } });
        }
      }
      return {
        id: `alibi:${aiId}:${p.kind}:${p.deviceId}:${slot}`,
        aiId: String(aiId),
        template: 'singleInteract',
        title: `不在场证明：${p.kind}`,
        key: `alibi:${p.kind}:${p.deviceId}`,
        priority: Math.max(1, Math.min(40, Math.round(p.score))),
        resource: p.resource,
        meta: { alibi: true, traceKind: p.kind, deviceId: p.deviceId, slot },
        steps,
      };
    });
    return {
      ok: true,
      gameTime: t,
      slot,
      proposals,
      tasks,
    };
  }
}

export default { AlibiPlanner, classifyAlibiDevice };
