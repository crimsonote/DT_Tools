// 作用：记录玩家自己的公开线索、设备状态与时间槽覆盖；不读取未公开的房主真值。

function timeSlot(time, slotSeconds) {
  const t = Math.max(0, Math.floor(Number(time) || 0));
  const size = Math.max(1, Math.floor(Number(slotSeconds) || 60));
  return Math.floor(t / size);
}

/** 玩家自己的公开证据账本，同设备同时间槽只保留最新记录。 */
export class TraceLedger {
  constructor({ slotSeconds = 60 } = {}) {
    this.slotSeconds = Math.max(1, Number(slotSeconds) || 60);
    this.entries = new Map();
  }

  keyOf(aiId, deviceId, slot) {
    return `${aiId}:${deviceId}:${slot}`;
  }

  record(input = {}) {
    const aiId = String(input.aiId ?? '').trim();
    const deviceId = String(input.deviceId ?? '').trim();
    const time = Number(input.time);
    if (!aiId || !deviceId || !Number.isFinite(time) || time < 0) {
      return { ok: false, code: 'invalid_trace', error: 'aiId、deviceId、time 非法' };
    }
    const slot = timeSlot(time, input.slotSeconds ?? this.slotSeconds);
    const key = this.keyOf(aiId, deviceId, slot);
    const prev = this.entries.get(key);
    const entry = {
      aiId,
      deviceId,
      kind: String(input.kind ?? 'generic'),
      roomId: input.roomId == null ? null : Number(input.roomId),
      time: Math.floor(time),
      slot,
      slotSeconds: this.slotSeconds,
      source: String(input.source ?? 'self'),
      clueId: input.clueId == null ? null : String(input.clueId),
      destroyed: input.destroyed === true,
      confidence: Number.isFinite(Number(input.confidence)) ? Number(input.confidence) : 1,
      updatedAt: Number(input.updatedAt) || Date.now(),
    };
    this.entries.set(key, entry);
    return { ok: true, replaced: Boolean(prev), entry: { ...entry } };
  }

  remove(aiId, deviceId, time) {
    const slot = timeSlot(time, this.slotSeconds);
    return this.entries.delete(this.keyOf(String(aiId), String(deviceId), slot));
  }

  list({ aiId = null, kind = null, roomId = null, includeDestroyed = false } = {}) {
    return [...this.entries.values()]
      .filter((e) => (aiId == null || e.aiId === String(aiId)))
      .filter((e) => (kind == null || e.kind === String(kind)))
      .filter((e) => (roomId == null || e.roomId === Number(roomId)))
      .filter((e) => includeDestroyed || !e.destroyed)
      .sort((a, b) => (a.time - b.time) || a.deviceId.localeCompare(b.deviceId))
      .map((e) => ({ ...e }));
  }

  hasRecent(aiId, deviceId, time, slots = 1) {
    const center = timeSlot(time, this.slotSeconds);
    const width = Math.max(0, Math.floor(Number(slots) || 0));
    for (let slot = center - width; slot <= center + width; slot++) {
      const e = this.entries.get(this.keyOf(String(aiId), String(deviceId), slot));
      if (e && !e.destroyed) return true;
    }
    return false;
  }

  coverage(aiId, fromTime, toTime) {
    const from = timeSlot(fromTime, this.slotSeconds);
    const to = Math.max(from, timeSlot(toTime, this.slotSeconds));
    const covered = new Set();
    for (const e of this.entries.values()) {
      if (e.aiId !== String(aiId) || e.destroyed) continue;
      if (e.slot >= from && e.slot <= to) covered.add(e.slot);
    }
    return {
      from,
      to,
      totalSlots: to - from + 1,
      coveredSlots: [...covered].sort((a, b) => a - b),
      missingSlots: Array.from({ length: to - from + 1 }, (_, i) => from + i).filter((s) => !covered.has(s)),
    };
  }

  snapshot() {
    return {
      slotSeconds: this.slotSeconds,
      entries: [...this.entries.values()].map((e) => ({ ...e })),
    };
  }
}

export default { TraceLedger, timeSlot };
