// 作用：按玩家保存本局可见目击与同行迹象；只提供个人回忆和待核实问题。

function position(p) {
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null;
}

function behind(previous, self, other, dt, speed) {
  const dx = self.x - previous.self.x, dy = self.y - previous.self.y;
  const ox = other.x - previous.other.x, oy = other.y - previous.other.y;
  const distance = Math.hypot(dx, dy), moved = Math.hypot(ox, oy);
  const gapX = self.x - other.x, gapY = self.y - other.y;
  const gap = Math.hypot(gapX, gapY);
  if (!(speed > 0 && dt > 0 && dt <= 1.5 && gap > 0 && gap <= speed * 1.5)) return false;
  const expected = speed * dt;
  return Math.min(distance, moved) >= expected * 0.15 && Math.max(distance, moved) <= expected * 1.5 &&
    dx * ox + dy * oy >= 0.85 * distance * moved && dx * gapX + dy * gapY >= 0.7 * distance * gap;
}

export class WitnessMemory {
  constructor() {
    this.reset();
  }

  reset() {
    this.records = [];
    this.tracks = new Map();
    this.serial = 0;
    this.owner = null;
    this.round = null;
  }

  observe(view, now) {
    const owner = view?.self?.playerId;
    const phase = view?.phase;
    if (phase === 'lobby' || phase === 'ended' || (view && (owner !== this.owner || view.roundId !== this.round))) this.reset();
    if (!view || owner == null) {
      this.tracks.clear();
      return null;
    }
    this.owner = owner;
    this.round = view.roundId;
    const previous = this.tracks;
    this.tracks = new Map();
    const self = position(view.self.pos);
    if (['survive', 'detective'].includes(phase) && !view.stale && self &&
        view.self.alive && !view.self.ghost && !view.self.isSpectator && !view.seeAll && !view.tablet?.seeAll) {
      for (const p of view.players ?? []) {
        const other = position(p?.pos);
        if (!other || p.visible !== true || p.alive === false || p.ghost || p.isGhost || p.isSpectator ||
            p.playerId == null || String(p.playerId) === String(owner)) continue;
        const old = previous.get(p.playerId);
        const dt = (now - old?.at) / 1000;
        const continuous = old && old.record.phase === phase && dt > 0 && dt <= 1.5;
        const item = Number.isInteger(p.handItemId) && p.handItemId > 0 ? p.handItemId : null;
        // 生存阶段的 phaseTime 是倒计时，不能当作过去视的时间槽。
        const time = phase === 'survive' && view.currentTime > 0 ? Math.floor(view.currentTime) : null;
        let record = continuous && old.record.item === item ? old.record : null;
        if (!record) {
          record = { id: `seen-${++this.serial}`, playerId: p.playerId, phase, item, start: time,
            first: now, observerRoom: view.roomId > 0 ? view.roomId : null, trailing: false };
          this.records.push(record);
        }
        record.end = time;
        record.last = now;
        record.pos = { x: Math.round(other.x), y: Math.round(other.y) };
        const aligned = continuous && behind(old, self, other, dt, view.self.speed);
        const seconds = aligned ? old.seconds + dt : 0;
        const samples = aligned ? old.samples + 1 : 0;
        if (seconds >= 3 && samples >= 4) record.trailing = true;
        this.tracks.set(p.playerId, { self, other, at: now, seconds, samples, record });
      }
    }
    this.records.sort((a, b) => b.last - a.last || Number(b.trailing) - Number(a.trailing));
    this.records.length = Math.min(48, this.records.length);
    const entries = this.records.map(r => {
      const brief = r.last - r.first < 1000;
      const faded = brief && now - r.last >= 90000;
      const start = faded && r.start != null ? Math.floor(r.start / 10) * 10 : r.start;
      const end = faded && r.end != null ? Math.floor(r.end / 10) * 10 + 9 : r.end;
      return { id: r.id, playerId: r.playerId, phase: r.phase, start, end, observerRoom: r.observerRoom,
        lastPos: faded ? null : { ...r.pos }, item: faded ? null : r.item, brief, faded, trailing: r.trailing };
    });
    return { owner, roundId: this.round, entries };
  }
}

export function personalSightings(view) {
  const memory = view?.witness;
  if (!memory || memory.owner == null || memory.owner !== view.self?.playerId ||
      memory.roundId !== view.roundId || !Array.isArray(memory.entries)) return [];
  return memory.entries;
}

export function whenSeen(r) {
  if (r.phase === 'detective') return '调查时';
  if (r.start == null || r.end == null) return '生存时';
  return r.start === r.end ? `生存约第${r.start}秒` : `生存约第${r.start}至${r.end}秒`;
}
