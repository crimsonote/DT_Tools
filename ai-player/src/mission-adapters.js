// 作用：把可验证的搬运、配对、序列与状态向量任务展开为普通意图步骤；不访问游戏内部状态。

const CARRY_SPECS = Object.freeze({
  11: { items: [1051, 1052], sources: ['storage'], targets: ['rune'], targetMission: 11 },
  17: { items: [1008], sources: ['storage'], targets: ['computer'], targetMission: 17 },
  18: { items: [1009], sources: ['harvest'], targets: ['mission'], targetMission: 18, targetBubble: 1009 },
  20: { items: [1025], sources: ['storage', 'itemholder'], targets: ['mission'], targetMission: 20, targetBubble: 1025 },
  23: { items: [1011], sources: ['storage', 'itemholder'], targets: ['charger'], targetBubble: 1011 },
  25: { items: [1015], sources: ['charger', 'itemholder'], targets: ['miner'], targetBubble: 1015 },
  26: { items: [1015], sources: ['charger', 'itemholder'], targets: ['warp'], targetBubble: 1015 },
  27: { items: [1015], sources: ['charger', 'itemholder'], targets: ['bio'], targetBubble: 1015 },
  30: { items: [1026], sources: ['storage', 'itemholder'], targets: ['alchemist'], targetBubble: 1026 },
  36: { items: [1051, 1052], sources: ['storage'], targets: ['occult'], targetBubble: 'item' },
});

const FLOWER_ITEM_BY_SUBTYPE = Object.freeze({ 1: 1021, 2: 1022, 3: 1023, 4: 1024 });
const POTION_ITEM_BY_COLOR = Object.freeze({ 1: 1046, 2: 1047, 3: 1048, 4: 1049 });

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function posOf(obj) {
  const p = obj?.pos ?? obj?.position ?? obj?.Pos;
  if (Array.isArray(p)) return { x: num(p[0]), y: num(p[1]) };
  if (p && typeof p === 'object') return { x: num(p.x ?? p.X), y: num(p.y ?? p.Y) };
  if (obj && typeof obj === 'object' && (obj.x ?? obj.X) !== undefined && (obj.y ?? obj.Y) !== undefined) {
    const x = num(obj.x ?? obj.X, NaN);
    const y = num(obj.y ?? obj.Y, NaN);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  return null;
}

/** 读取设备接近点；字段缺失返回 null，字段存在但为空返回空数组，避免把设备中心误当可站立点。 */
export function approachPointsOf(device) {
  const points = device?.approachPoints ?? device?.ApproachPoints ?? device?.interactPoints ?? device?.InteractPoints;
  if (!Array.isArray(points)) return null;
  const out = [];
  for (const raw of points) {
    const p = posOf(raw);
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (out.some((q) => Math.abs(q.x - p.x) < 0.01 && Math.abs(q.y - p.y) < 0.01)) continue;
    out.push(p);
  }
  return out;
}

/** 在可站立接近点中选最近点；仅旧数据完全没有接近点字段时才允许回退到设备坐标。 */
export function chooseApproachPoint(device, selfPos = null) {
  const points = approachPointsOf(device);
  if (points === null) return posOf(device);
  if (!points.length) return null;
  const origin = posOf({ pos: selfPos });
  if (!origin) return points[0];
  let best = points[0];
  let bestD = Math.hypot(best.x - origin.x, best.y - origin.y);
  for (let i = 1; i < points.length; i++) {
    const d = Math.hypot(points[i].x - origin.x, points[i].y - origin.y);
    if (d < bestD) { best = points[i]; bestD = d; }
  }
  return best;
}

function deviceId(d) {
  const v = d?.deviceId ?? d?.DeviceId ?? d?.id;
  return v == null ? null : String(v);
}

function typeOf(d) {
  return String(d?.type ?? d?.Type ?? d?.deviceTypeName ?? '').trim().toLowerCase();
}

function subTypeOf(d) {
  return num(d?.subType ?? d?.SubType ?? d?.subtype, 0);
}

function missionTypeOf(d) {
  return num(d?.missionType ?? d?.MissionType ?? d?.mission_type, 0);
}

function bubbleOf(d) {
  return num(d?.bubble ?? d?.Bubble, 0);
}

function stateOf(d) {
  const s = d?.stateList ?? d?.StateList ?? d?.state_list;
  return Array.isArray(s) ? s.map((x) => num(x)) : [];
}

function roomOf(d) {
  const raw = d?.roomId ?? d?.RoomId ?? d?.room;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function handOf(info) {
  const raw = info?.self?.handItemId ?? info?.self?.HandItemId ?? info?.self?.heldItemId;
  if (raw === null || raw === undefined || raw === '' || Number(raw) < 0) return null;
  return String(raw);
}

function pointOfDevice(d, self) {
  return chooseApproachPoint(d, posOf(self));
}

function distance(info, d) {
  const self = posOf(info.self);
  const p = pointOfDevice(d, info.self);
  return self && p ? Math.hypot(self.x - p.x, self.y - p.y) : Infinity;
}

function appendMove(steps, info, d) {
  const p = pointOfDevice(d, info.self);
  if (!p) return false;
  let current = posOf(info.self);
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]?.t !== 'moveTo') continue;
    current = { x: num(steps[i].data?.x), y: num(steps[i].data?.y) };
    break;
  }
  if (!current || Math.hypot(current.x - p.x, current.y - p.y) > 0.5) {
    steps.push({ t: 'moveTo', data: { x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 } });
  }
  return true;
}

function appendPress(steps, info, d, extra = {}) {
  if (!appendMove(steps, info, d)) return false;
  const id = deviceId(d);
  if (!id) return false;
  steps.push({ t: 'press', data: { key: 'E', targetId: id, ...extra } });
  return true;
}

function makeCandidate(info, mission, analysis, {
  steps, device, template, reason, auto = true, extra = {},
}) {
  const p = device ? pointOfDevice(device, info.self) : null;
  return {
    type: num(mission.type),
    enum: analysis.enum ?? null,
    name: analysis.name ?? null,
    point: num(analysis.point),
    category: analysis.category ?? null,
    template,
    auto,
    ready: true,
    reason,
    deviceId: device ? deviceId(device) : null,
    deviceType: device ? typeOf(device) || null : null,
    devicePos: p ? { x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 } : null,
    distance: device ? Math.round(distance(info, device) * 100) / 100 : null,
    key: 'E',
    steps,
    priority: num(analysis.point),
    tags: ['task', 'mission', `template:${template}`],
    waits: analysis.waits ?? null,
    ...extra,
  };
}

function excluded(analysis, reason, extra = {}) {
  return {
    type: num(analysis.type),
    enum: analysis.enum ?? null,
    name: analysis.name ?? null,
    point: num(analysis.point),
    category: analysis.category ?? null,
    template: analysis.template,
    reason,
    auto: false,
    ...extra,
  };
}

function containsItem(d, item) {
  return stateOf(d).includes(num(item));
}

function expectedCarryItem(spec, target) {
  if (spec.items.length === 1) return String(spec.items[0]);
  const states = stateOf(target);
  if (spec.targetBubble === 'item') {
    const bubble = bubbleOf(target);
    if (spec.items.map(String).includes(String(bubble))) return String(bubble);
  }
  const hinted = states.find((x) => spec.items.map(String).includes(String(x)));
  return hinted == null ? null : String(hinted);
}

function targetReady(missionType, d, expectedItem) {
  const s = stateOf(d);
  switch (num(missionType)) {
    case 11: return (s[1] ?? -1) === 0 && s[4] === Number(expectedItem);
    case 17: return s[1] === 2;
    case 18: return bubbleOf(d) === 1009 && (s[0] ?? 0) === 0;
    case 20: return bubbleOf(d) === 1025;
    case 23: return bubbleOf(d) === 1011 && (s[0] ?? 0) === 0 && (s[2] ?? -1) === 10;
    case 25: return bubbleOf(d) === 1015 && (s[1] ?? -1) === 0;
    case 26: return bubbleOf(d) === 1015 && (s[2] ?? 0) === 0;
    case 27: return bubbleOf(d) === 1015 && (s[1] ?? -1) === 0;
    case 30: return bubbleOf(d) === 1026 && (s[0] ?? 0) === 1 && (s[1] ?? -1) === 0;
    case 36: return (s[1] ?? 0) === 1 && bubbleOf(d) === num(expectedItem);
    default: return false;
  }
}

function sourceOptions(info, spec, taskType, expectedItem) {
  const items = expectedItem ? [String(expectedItem)] : spec.items.map(String);
  const out = [];
  for (const d of info.devices) {
    const type = typeOf(d);
    if (!spec.sources.includes(type)) continue;
    if (type === 'storage') {
      const states = stateOf(d);
      for (const item of items) {
        const index = states.indexOf(Number(item));
        if (index < 0) continue;
        if (missionTypeOf(d) && missionTypeOf(d) !== num(taskType)) continue;
        const p = pointOfDevice(d, info.self);
        if (p) out.push({ device: d, item, index });
      }
    } else if (type === 'itemholder') {
      const item = String(stateOf(d)[0] ?? '');
      if (items.includes(item)) {
        const p = pointOfDevice(d, info.self);
        if (p) out.push({ device: d, item, index: 0 });
      }
    } else if (type === 'charger' && spec.items.map(String).includes('1015')) {
      const s = stateOf(d);
      if ((s[0] ?? 0) === 1 && (s[2] ?? -1) === 0 && missionTypeOf(d) === 24) {
        const p = pointOfDevice(d, info.self);
        if (p) out.push({ device: d, item: '1015', index: 0 });
      }
    } else if (type === 'harvest' && spec.items.map(String).includes('1009')) {
      if (missionTypeOf(d) === 18 || bubbleOf(d) === 1009) {
        const p = pointOfDevice(d, info.self);
        if (p) out.push({ device: d, item: '1009', index: 0 });
      }
    }
  }
  const self = posOf(info.self);
  out.sort((a, b) => {
    const da = self ? distance(info, a.device) : 0;
    const db = self ? distance(info, b.device) : 0;
    return da - db || String(deviceId(a.device)).localeCompare(String(deviceId(b.device)));
  });
  return out;
}

function classifyCarry(source, target) {
  const sr = roomOf(source);
  const tr = roomOf(target);
  // 来源未知时按长链处理，避免把跨房间物品误标成可随意抢占的短任务。
  const kind = sr != null && tr != null && sr === tr ? 'short' : 'long';
  return { kind, sourceRoomId: sr, targetRoomId: tr };
}

function planCarry(info, mission, analysis, spec) {
  const taskType = num(mission.type);
  const hand = handOf(info);
  const targets = info.devices.filter((d) => {
    if (!spec.targets.includes(typeOf(d))) return false;
    if (spec.targetMission != null && missionTypeOf(d) && missionTypeOf(d) !== spec.targetMission) return false;
    return pointOfDevice(d, info.self) != null;
  });
  if (!targets.length) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };

  const targetPairs = [];
  for (const d of targets) {
    const expected = expectedCarryItem(spec, d);
    if (!expected) continue;
    if (!targetReady(taskType, d, expected)) continue;
    targetPairs.push({ device: d, item: expected });
  }
  if (!targetPairs.length) return { supported: true, excluded: excluded(analysis, 'target_not_ready') };

  if (hand && spec.items.map(String).includes(hand)) {
    targetPairs.sort((a, b) => distance(info, a.device) - distance(info, b.device) ||
      String(deviceId(a.device)).localeCompare(String(deviceId(b.device))));
    const target = targetPairs[0];
    const steps = [];
    if (!appendPress(steps, info, target.device)) {
      return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
    }
    const carry = { ...classifyCarry(null, target.device), itemId: target.item, phase: 'deliver', sourceDeviceId: null, targetDeviceId: deviceId(target.device) };
    return {
      supported: true,
      candidate: makeCandidate(info, mission, analysis, {
        steps, device: target.device, template: 'carry', auto: true,
        reason: carry.kind === 'long' ? 'carry_long_deliver' : 'carry_short_deliver',
        extra: { carry, needsDrop: false },
      }),
    };
  }

  const sourcePairs = [];
  for (const target of targetPairs) {
    const sources = sourceOptions(info, spec, taskType, target.item);
    for (const source of sources) {
      const carry = classifyCarry(source.device, target.device);
      sourcePairs.push({
        ...source, target: target.device, carry,
        score: distance(info, source.device) + distance(info, target.device) +
          (carry.kind === 'short' ? -120 : 0),
      });
    }
  }
  if (!sourcePairs.length) {
    return { supported: true, excluded: excluded(analysis, 'source_item_not_available', { itemIds: spec.items.map(String) }) };
  }
  sourcePairs.sort((a, b) => a.score - b.score ||
    String(deviceId(a.device)).localeCompare(String(deviceId(b.device))) ||
    String(deviceId(a.target)).localeCompare(String(deviceId(b.target))));
  const chosen = sourcePairs[0];
  const steps = [];
  if (hand) steps.push({ t: 'dropItem', data: {} });
  if (chosen.index > 0) {
    if (!appendPress(steps, info, chosen.device, { index: chosen.index })) {
      return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
    }
  } else if (!appendPress(steps, info, chosen.device)) {
    return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
  }
  if (!appendPress(steps, info, chosen.target)) {
    return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  }
  const carry = {
    ...chosen.carry,
    itemId: chosen.item,
    phase: 'pickup_deliver',
    sourceDeviceId: deviceId(chosen.device),
    targetDeviceId: deviceId(chosen.target),
  };
  return {
    supported: true,
    candidate: makeCandidate(info, mission, analysis, {
      steps, device: chosen.target, template: 'carry', auto: true,
      reason: chosen.carry.kind === 'long' ? 'carry_long' : 'carry_short',
      extra: {
        carry,
        sourceDevice: {
          deviceId: carry.sourceDeviceId,
          type: typeOf(chosen.device) || null,
          pos: pointOfDevice(chosen.device, info.self),
        },
        needsDrop: Boolean(hand),
      },
    }),
  };
}

function planFlowerPair(info, mission, analysis) {
  const taskType = num(mission.type);
  const target = info.devices.find((d) => typeOf(d) === (taskType === 2 ? 'cancer' : 'drink') &&
    missionTypeOf(d) === taskType && (taskType !== 15 || subTypeOf(d) === 0));
  if (!target || pointOfDevice(target, info.self) == null) {
    return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  }
  const s = stateOf(target);
  const req = taskType === 2 ? [s[4], s[5]] : [s[2], s[3]];
  const placed = taskType === 2 ? [s[2], s[3]] : [s[4], s[5]];
  const slot = (placed[0] ?? 0) === 0 ? 0 : ((placed[1] ?? 0) === 0 ? 1 : -1);
  if (slot < 0) return { supported: true, excluded: excluded(analysis, 'target_not_ready') };
  const hand = handOf(info);
  const wanted = String(req[slot]);
  if (hand && hand === wanted) {
    const extra = taskType === 2 ? { index: slot } : {};
    const steps = [];
    if (!appendPress(steps, info, target, extra)) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
    return {
      supported: true,
      candidate: makeCandidate(info, mission, analysis, {
        steps, device: target, template: 'unordered_pair', auto: true, reason: 'pair_ready_to_deliver',
        extra: { pair: { mode: 'unordered', required: req.map(String), placed, slot, itemId: wanted } },
      }),
    };
  }
  const flower = info.devices.find((d) => typeOf(d) === 'flower' &&
    FLOWER_ITEM_BY_SUBTYPE[subTypeOf(d)] === Number(wanted));
  if (!flower || pointOfDevice(flower, info.self) == null) {
    return { supported: true, excluded: excluded(analysis, 'source_item_not_available', { itemId: wanted }) };
  }
  const fs = stateOf(flower);
  const steps = [];
  if (hand) steps.push({ t: 'dropItem', data: {} });
  if (fs[0] == null) return { supported: true, excluded: excluded(analysis, 'target_state_unknown') };
  if (fs[0] === 0) {
    if (!appendPress(steps, info, flower)) return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
    steps.push({ t: 'wait', data: { ms: 11000 } });
    if (!appendPress(steps, info, flower)) return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
  } else if ((fs[0] ?? 0) === 1) {
    const remaining = Math.max(1000, (10 - num(fs[3], 0)) * 1100);
    if (!appendMove(steps, info, flower)) return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
    steps.push({ t: 'wait', data: { ms: remaining } });
    if (!appendPress(steps, info, flower)) return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
  } else if ((fs[0] ?? 0) !== 2) {
    return { supported: true, excluded: excluded(analysis, 'source_item_not_available', { itemId: wanted }) };
  } else if (!appendPress(steps, info, flower)) {
    return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
  }
  const extra = taskType === 2 ? { index: slot } : {};
  if (!appendPress(steps, info, target, extra)) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  const carry = classifyCarry(flower, target);
  return {
    supported: true,
    candidate: makeCandidate(info, mission, analysis, {
      steps, device: target, template: 'unordered_pair', auto: true,
      reason: 'pair_acquire_and_deliver',
      extra: {
        carry: { ...carry, itemId: wanted, phase: 'pickup_deliver', sourceDeviceId: deviceId(flower), targetDeviceId: deviceId(target) },
        pair: { mode: 'unordered', required: req.map(String), placed, slot, itemId: wanted },
      },
    }),
  };
}

function planOrderedPotion(info, mission, analysis) {
  const target = info.devices.find((d) => typeOf(d) === 'potion' && subTypeOf(d) === 0 && missionTypeOf(d) === 35);
  if (!target || pointOfDevice(target, info.self) == null) {
    return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  }
  const s = stateOf(target);
  const placedA = s[3] ?? 0;
  const placedB = s[4] ?? 0;
  const slot = placedA === 0 ? 0 : (placedB === 0 ? 1 : -1);
  if (slot < 0) return { supported: true, excluded: excluded(analysis, 'target_not_ready') };
  const color = slot === 0 ? s[1] : s[2];
  const item = POTION_ITEM_BY_COLOR[color];
  if (!item) return { supported: true, excluded: excluded(analysis, 'target_state_unknown') };
  const hand = handOf(info);
  const steps = [];
  if (hand !== String(item)) {
    const source = info.devices.find((d) => typeOf(d) === 'potion' && subTypeOf(d) === color);
    if (!source || pointOfDevice(source, info.self) == null) {
      return { supported: true, excluded: excluded(analysis, 'source_item_not_available', { itemId: String(item) }) };
    }
    if (hand) steps.push({ t: 'dropItem', data: {} });
    if (!appendPress(steps, info, source)) return { supported: true, excluded: excluded(analysis, 'source_device_missing') };
  }
  if (!appendPress(steps, info, target)) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  return {
    supported: true,
    candidate: makeCandidate(info, mission, analysis, {
      steps, device: target, template: 'ordered_sequence', auto: true, reason: 'ordered_pair',
      extra: {
        pair: { mode: 'ordered', required: [String(s[1]), String(s[2])], placed: [placedA, placedB], slot, itemId: String(item), color },
      },
    }),
  };
}

function planMushroomSlots(info, mission, analysis) {
  const target = info.devices.find((d) => typeOf(d) === 'mushroom' && missionTypeOf(d) === 28);
  if (!target) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  const s = stateOf(target);
  if ((s[0] ?? 0) !== 1) return { supported: true, excluded: excluded(analysis, 'target_not_ready') };
  const steps = [];
  if ((s[3] ?? 0) === 0) {
    if (!appendPress(steps, info, target, { index: s[1] })) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  }
  if ((s[4] ?? 0) === 0) {
    if (!appendPress(steps, info, target, { index: s[2] })) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  }
  if (!steps.length) return { supported: true, excluded: excluded(analysis, 'target_not_ready') };
  return {
    supported: true,
    candidate: makeCandidate(info, mission, analysis, {
      steps, device: target, template: 'ordered_sequence', auto: true, reason: 'ordered_slots',
      extra: { pair: { mode: 'ordered', required: [String(s[1]), String(s[2])], placed: [s[3] ?? 0, s[4] ?? 0] } },
    }),
  };
}

function planCandleSequence(info, mission, analysis) {
  const book = info.devices.find((d) => typeOf(d) === 'occult' && subTypeOf(d) === 0 && missionTypeOf(d) === 4);
  const candles = info.devices
    .filter((d) => typeOf(d) === 'occult' && subTypeOf(d) === 2)
    .sort((a, b) => Number(deviceId(a)) - Number(deviceId(b)));
  const hint = book ? stateOf(book).slice(0, 6) : [];
  if (!book || hint.length < 6 || candles.length < 6) {
    return { supported: true, excluded: excluded(analysis, 'target_state_unknown') };
  }
  const steps = [];
  const targets = [];
  for (let i = 0; i < 6; i++) {
    const candle = candles[i];
    const desired = hint[i];
    let current = stateOf(candle)[0] ?? 0;
    targets.push({ deviceId: deviceId(candle), current, desired });
    if (desired === 1) {
      if (current === 0) appendPress(steps, info, candle);
      else if (current === 2) appendPress(steps, info, candle);
    } else if (desired === 2) {
      if (current === 0) {
        appendPress(steps, info, candle);
        appendPress(steps, info, candle);
      } else if (current === 1) {
        appendPress(steps, info, candle);
      }
    }
  }
  if (!steps.length) return { supported: true, excluded: excluded(analysis, 'mission_already_solved') };
  return {
    supported: true,
    candidate: makeCandidate(info, mission, analysis, {
      steps, device: candles[0], template: 'state_vector', auto: true, reason: 'candle_target_vector',
      extra: { stateVector: { order: 'deviceId', hint, candles: targets } },
    }),
  };
}

function planMinerColor(info, mission, analysis) {
  const target = info.devices.find((d) => typeOf(d) === 'miner' && missionTypeOf(d) === 3);
  if (!target) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  const s = stateOf(target);
  if ((s[0] ?? 0) === 0 || (s[1] ?? 0) !== 5) return { supported: true, excluded: excluded(analysis, 'target_not_ready') };
  const steps = [];
  const extra = (s[2] ?? 0) === 1 ? { color: s[3] } : {};
  if (!appendPress(steps, info, target, extra)) return { supported: true, excluded: excluded(analysis, 'target_device_missing') };
  return {
    supported: true,
    candidate: makeCandidate(info, mission, analysis, {
      steps, device: target, template: 'ordered_sequence', auto: true, reason: 'lever_color',
      extra: { sequence: { kind: 'leverColor', targetColor: s[3], pulled: (s[2] ?? 0) === 1 } },
    }),
  };
}

export function planStructuredMission(info, mission, analysis) {
  const type = num(mission?.type);
  const spec = CARRY_SPECS[type];
  if (spec) return planCarry(info, mission, analysis, spec);
  if (type === 2 || type === 15) return planFlowerPair(info, mission, analysis);
  if (type === 35) return planOrderedPotion(info, mission, analysis);
  if (type === 28) return planMushroomSlots(info, mission, analysis);
  if (type === 4) return planCandleSequence(info, mission, analysis);
  if (type === 3) return planMinerColor(info, mission, analysis);
  return { supported: false };
}

export function structuredCoverageEntry(analysis) {
  const type = num(analysis?.type);
  if (CARRY_SPECS[type]) return { template: 'carry', auto: true, deviceNames: analysis.deviceNames ?? [] };
  if (type === 2 || type === 15) return { template: 'unordered_pair', auto: true, deviceNames: analysis.deviceNames ?? [] };
  if (type === 35 || type === 28 || type === 3) return { template: 'ordered_sequence', auto: true, deviceNames: analysis.deviceNames ?? [] };
  if (type === 4) return { template: 'state_vector', auto: true, deviceNames: analysis.deviceNames ?? [] };
  return null;
}

export function isLongCarryItem(itemId) {
  return ['1015', '1025', '1026'].includes(String(itemId));
}

export default { planStructuredMission, structuredCoverageEntry, isLongCarryItem };
