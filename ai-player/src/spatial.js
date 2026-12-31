// 作用：网格地图、A* 寻路与长距离移动路点拆分；不依赖游戏，地图可注入。
// 空间与寻路（ai-player）
// 网格地图 + A*（欧氏/曼哈顿/Octile 启发），可注入地图测试；
// 长距离移动按 maxSegment 拆分为分段路点，配合 HumanPacer 的速度容差计算 ETA。

export function clampNumber(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

export function euclidean(a, b) {
  const dx = (a?.x ?? 0) - (b?.x ?? 0);
  const dy = (a?.y ?? 0) - (b?.y ?? 0);
  return Math.hypot(dx, dy);
}

export function manhattan(a, b) {
  const dx = (a?.x ?? 0) - (b?.x ?? 0);
  const dy = (a?.y ?? 0) - (b?.y ?? 0);
  return Math.abs(dx) + Math.abs(dy);
}

export function distance(a, b, metric = 'euclidean') {
  return metric === 'manhattan' ? manhattan(a, b) : euclidean(a, b);
}

export function clonePos(p) {
  return { x: Number(p?.x) || 0, y: Number(p?.y) || 0 };
}

/** 二维网格地图。世界坐标与格子的换算以 origin + cellSize 为准。 */
export class GridMap {
  constructor({
    width,
    height,
    cellSize = 1,
    origin = { x: 0, y: 0 },
    blocked = [],
    walkable = null,
    defaultWalkable = true,
  } = {}) {
    this.width = Math.max(0, Math.floor(Number(width) || 0));
    this.height = Math.max(0, Math.floor(Number(height) || 0));
    this.cellSize = Number(cellSize) > 0 ? Number(cellSize) : 1;
    this.origin = { x: Number(origin?.x) || 0, y: Number(origin?.y) || 0 };
    this._blocked = new Set();
    this._walkableFn = typeof walkable === 'function' ? walkable : null;
    this._defaultWalkable = defaultWalkable !== false;
    for (const b of blocked || []) this._setBlocked(b, true);
  }

  static _key(cx, cy) {
    return `${cx},${cy}`;
  }

  _coerceCell(p) {
    if (Array.isArray(p)) return { cx: Number(p[0]) | 0, cy: Number(p[1]) | 0 };
    if (typeof p === 'string') {
      const [cx, cy] = p.split(',').map((v) => Number(v) | 0);
      return { cx, cy };
    }
    return { cx: Number(p?.cx ?? p?.x) | 0, cy: Number(p?.cy ?? p?.y) | 0 };
  }

  _setBlocked(p, blocked) {
    const { cx, cy } = this._coerceCell(p);
    const k = GridMap._key(cx, cy);
    if (blocked) this._blocked.add(k);
    else this._blocked.delete(k);
  }

  inBounds(cx, cy) {
    return cx >= 0 && cy >= 0 && cx < this.width && cy < this.height;
  }

  isWalkable(cx, cy) {
    if (!this.inBounds(cx, cy)) return false;
    if (this._blocked.has(GridMap._key(cx, cy))) return false;
    if (this._walkableFn) {
      try { return !!this._walkableFn(cx, cy); } catch { return false; }
    }
    return this._defaultWalkable;
  }

  setWalkable(cx, cy, value) {
    if (value) this._blocked.delete(GridMap._key(cx, cy));
    else this._blocked.add(GridMap._key(cx, cy));
  }

  worldToCell(pos) {
    const x = Number(pos?.x) || 0;
    const y = Number(pos?.y) || 0;
    return {
      cx: Math.floor((x - this.origin.x) / this.cellSize),
      cy: Math.floor((y - this.origin.y) / this.cellSize),
    };
  }

  cellToWorld(cx, cy) {
    return {
      x: this.origin.x + (cx + 0.5) * this.cellSize,
      y: this.origin.y + (cy + 0.5) * this.cellSize,
    };
  }

  /** 在 (cx, cy) 附近按环搜索最近的可走格；找不到返回 null。 */
  nearestWalkable(cx, cy, maxRadius = 12) {
    if (this.isWalkable(cx, cy)) return { cx, cy };
    for (let r = 1; r <= maxRadius; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          if (this.isWalkable(cx + dx, cy + dy)) return { cx: cx + dx, cy: cy + dy };
        }
      }
    }
    return null;
  }

  /** 返回邻居列表 [{cx, cy, cost}]。对角线默认禁止穿角。 */
  neighbors(cx, cy, { diagonal = true, allowCornerCutting = false } = {}) {
    const out = [];
    const orth = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (const [dx, dy] of orth) {
      if (this.isWalkable(cx + dx, cy + dy)) out.push({ cx: cx + dx, cy: cy + dy, cost: 1 });
    }
    if (!diagonal) return out;
    const diag = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
    for (const [dx, dy] of diag) {
      if (!this.isWalkable(cx + dx, cy + dy)) continue;
      if (!allowCornerCutting && (!this.isWalkable(cx + dx, cy) || !this.isWalkable(cx, cy + dy))) continue;
      out.push({ cx: cx + dx, cy: cy + dy, cost: Math.SQRT2 });
    }
    return out;
  }

  /** 从字符画构造：'#'、'X'、'█' 为墙，其余为可走。 */
  static fromAscii(lines, { cellSize = 1, origin = { x: 0, y: 0 }, solid = '#X█' } = {}) {
    const rows = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
    const height = rows.length;
    const width = rows.reduce((m, r) => Math.max(m, String(r).length), 0);
    const blocked = [];
    for (let y = 0; y < height; y++) {
      const row = String(rows[y] || '');
      for (let x = 0; x < width; x++) {
        if (solid.includes(row[x] ?? '#')) blocked.push([x, y]);
      }
    }
    return new GridMap({ width, height, cellSize, origin, blocked });
  }

  /**
   * 宽松解析模组 /api/ai/map 的返回：
   * - {rows:[...]} 或 {grid:[...]}：字符画/布尔矩阵；
   * - {width,height,cellSize,origin,blocked:[[cx,cy]...]}：格子列表；
   * - {width,height,walkable:[[cx,cy]...]}：只给可走格。
   */
  static fromPayload(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const src = payload.map && typeof payload.map === 'object' ? payload.map : payload;
    const cellSize = Number(src.cellSize) > 0 ? Number(src.cellSize) : 1;
    const origin = src.origin && typeof src.origin === 'object' ? src.origin : { x: 0, y: 0 };
    if (Array.isArray(src.rows)) {
      return GridMap.fromAscii(src.rows, { cellSize, origin });
    }
    if (Array.isArray(src.grid) && src.grid.length && typeof src.grid[0] === 'string') {
      return GridMap.fromAscii(src.grid, { cellSize, origin });
    }
    if (Array.isArray(src.grid) && Array.isArray(src.grid[0])) {
      const rows = src.grid.map((row) => row.map((v) => (v ? '.' : '#')).join(''));
      return GridMap.fromAscii(rows, { cellSize, origin });
    }
    const width = Number(src.width);
    const height = Number(src.height);
    if (!(width > 0 && height > 0)) return null;
    if (Array.isArray(src.walkable) && src.walkable.length) {
      const map = new GridMap({ width, height, cellSize, origin, defaultWalkable: false });
      for (const p of src.walkable) {
        const { cx, cy } = map._coerceCell(p);
        map.setWalkable(cx, cy, true);
      }
      return map;
    }
    return new GridMap({ width, height, cellSize, origin, blocked: src.blocked || src.blockedCells || [] });
  }
}

class MinHeap {
  constructor() { this.items = []; }
  get size() { return this.items.length; }
  push(item) {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.items;
    if (!a.length) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

function heuristicFn(metric, dx, dy) {
  if (metric === 'manhattan') return dx + dy;
  if (metric === 'octile') return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  return Math.hypot(dx, dy);
}

/**
 * 网格 A*。返回从 from 到 to 的世界坐标点列（首尾为精确起终点），不可达返回 null。
 * 选项：heuristic('euclidean'|'manhattan'|'octile'), diagonal, allowCornerCutting, maxNodes。
 */
export function findPath(map, from, to, options = {}) {
  if (!(map instanceof GridMap)) throw new Error('findPath 需要 GridMap');
  const {
    heuristic = 'euclidean',
    diagonal = true,
    allowCornerCutting = false,
    maxNodes = 50000,
    nearest = true,
  } = options;
  const startPos = clonePos(from);
  const goalPos = clonePos(to);
  const s0 = map.worldToCell(startPos);
  const g0 = map.worldToCell(goalPos);
  let start = s0;
  let goal = g0;
  if (!map.isWalkable(start.cx, start.cy)) {
    if (!nearest) return null;
    start = map.nearestWalkable(start.cx, start.cy);
    if (!start) return null;
  }
  if (!map.isWalkable(goal.cx, goal.cy)) {
    if (!nearest) return null;
    goal = map.nearestWalkable(goal.cx, goal.cy);
    if (!goal) return null;
  }
  const goalAdjusted = goal.cx !== g0.cx || goal.cy !== g0.cy;
  const endPos = goalAdjusted ? map.cellToWorld(goal.cx, goal.cy) : goalPos;
  if (start.cx === goal.cx && start.cy === goal.cy) {
    if (startPos.x === endPos.x && startPos.y === endPos.y) return [startPos];
    return [startPos, endPos];
  }
  const h = (cx, cy) => heuristicFn(heuristic, Math.abs(cx - goal.cx), Math.abs(cy - goal.cy));
  const open = new MinHeap();
  const best = new Map();
  const closed = new Set();
  const startKey = GridMap._key(start.cx, start.cy);
  const startNode = { cx: start.cx, cy: start.cy, g: 0, f: h(start.cx, start.cy), parent: null };
  open.push(startNode);
  best.set(startKey, 0);
  let expanded = 0;
  let found = null;
  while (open.size) {
    const cur = open.pop();
    const key = GridMap._key(cur.cx, cur.cy);
    if (closed.has(key)) continue;
    closed.add(key);
    expanded++;
    if (cur.cx === goal.cx && cur.cy === goal.cy) { found = cur; break; }
    if (expanded > maxNodes) break;
    for (const nb of map.neighbors(cur.cx, cur.cy, { diagonal, allowCornerCutting })) {
      const nk = GridMap._key(nb.cx, nb.cy);
      if (closed.has(nk)) continue;
      const g = cur.g + nb.cost;
      const prev = best.get(nk);
      if (prev != null && g >= prev - 1e-9) continue;
      best.set(nk, g);
      open.push({ cx: nb.cx, cy: nb.cy, g, f: g + h(nb.cx, nb.cy), parent: cur });
    }
  }
  if (!found) return null;
  const cells = [];
  for (let n = found; n; n = n.parent) cells.push({ cx: n.cx, cy: n.cy });
  cells.reverse();
  const points = [startPos];
  for (let i = 1; i < cells.length; i++) {
    const c = cells[i];
    if (i === cells.length - 1 && !goalAdjusted && map.isWalkable(g0.cx, g0.cy) && cells[i].cx === g0.cx && cells[i].cy === g0.cy) break;
    points.push(map.cellToWorld(c.cx, c.cy));
  }
  points.push(endPos);
  // 去掉相邻重复点（起点格被夹紧到最近可走格时可能出现）。
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) out.push(p);
  }
  return out.length ? out : [startPos];
}

/** 两点间按采样判断网格视线是否畅通（用于路径拉直）。 */
export function lineOfSight(map, a, b, { samples } = {}) {
  if (!(map instanceof GridMap)) return true;
  const d = euclidean(a, b);
  const n = Math.max(1, samples ?? Math.ceil(d / (map.cellSize * 0.25)));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    const c = map.worldToCell(p);
    if (!map.isWalkable(c.cx, c.cy)) return false;
  }
  return true;
}

/** 路径拉直：保留必要的拐点。 */
export function simplifyPath(map, points) {
  if (!Array.isArray(points) || points.length <= 2) return Array.isArray(points) ? points.map(clonePos) : [];
  const out = [clonePos(points[0])];
  let anchor = 0;
  for (let i = 2; i < points.length; i++) {
    if (!lineOfSight(map, points[anchor], points[i])) {
      out.push(clonePos(points[i - 1]));
      anchor = i - 1;
    }
  }
  out.push(clonePos(points[points.length - 1]));
  return out;
}

/** 把一条线段按最大段长拆成若干点（不含起点，含终点）。 */
export function splitSegment(from, to, maxSegment = 6) {
  const a = clonePos(from);
  const b = clonePos(to);
  const d = euclidean(a, b);
  if (!(d > 0)) return [];
  const maxLen = Number(maxSegment) > 0 ? Number(maxSegment) : Infinity;
  const n = Number.isFinite(maxLen) ? Math.max(1, Math.ceil(d / maxLen)) : 1;
  const pts = [];
  for (let i = 1; i <= n; i++) {
    pts.push({ x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n });
  }
  return pts;
}

/**
 * 生成移动意图序列：有地图时先 A* + 拉直，再按 maxSegment 拆段；
 * 无地图时退化为直线拆段。每个 moveTo 的段长不超过 maxSegment，
 * 配合 speed × (1 - tolerance) 给出 ETA，保证不会瞬移。
 */
export function buildMoveIntents(map, from, to, options = {}) {
  const {
    maxSegment = 6,
    speed = 4,
    tolerance = 0,
    tickMs = 100,
    simplify = true,
    waypoint = true,
    heuristic = 'euclidean',
    diagonal = true,
    allowCornerCutting = false,
  } = options;
  const startPos = clonePos(from);
  const goalPos = clonePos(to);
  const baseSpeed = Number(speed);
  const tol = clampNumber(Number(tolerance) || 0, 0, 0.9);
  const effectiveSpeed = baseSpeed > 0 ? baseSpeed * (1 - tol) : 0;
  let path;
  if (map instanceof GridMap) {
    path = findPath(map, startPos, goalPos, { heuristic, diagonal, allowCornerCutting });
    if (!path) return { ok: false, error: 'no_path', intents: [], waypoints: [], totalDistance: 0, etaMs: Infinity, speed: effectiveSpeed };
    if (simplify) path = simplifyPath(map, path);
  } else {
    path = [startPos, goalPos];
  }
  const waypoints = [];
  let totalDistance = 0;
  for (let i = 1; i < path.length; i++) {
    const seg = splitSegment(path[i - 1], path[i], maxSegment);
    for (const p of seg) {
      const prev = waypoints.length ? waypoints[waypoints.length - 1] : startPos;
      totalDistance += euclidean(prev, p);
      waypoints.push(p);
    }
  }
  const intents = waypoints.map((p, idx) => ({
    t: 'moveTo',
    data: {
      x: Math.round(p.x * 1000) / 1000,
      y: Math.round(p.y * 1000) / 1000,
      ...(waypoint ? { waypoint: true } : {}),
      ...(idx === waypoints.length - 1 ? { final: true } : {}),
    },
  }));
  const etaMs = effectiveSpeed > 0 ? (totalDistance / effectiveSpeed) * 1000 : Infinity;
  return {
    ok: true,
    intents,
    waypoints,
    path,
    totalDistance,
    etaMs,
    tickMs,
    speed: effectiveSpeed,
    segmentCount: intents.length,
  };
}

export default { GridMap, findPath, simplifyPath, splitSegment, buildMoveIntents, lineOfSight, euclidean, manhattan, distance };
