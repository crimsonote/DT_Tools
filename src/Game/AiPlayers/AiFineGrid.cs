// 作用：在家具碰撞体上构建细粒度局部寻路网格并执行 A*；不读取 Unity 对象，也不驱动角色。
using System;
using System.Collections.Generic;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>房间内和跨房门路段的细粒度净空网格。障碍格由外部根据 Physics2D 碰撞体写入。</summary>
    public sealed class AiFineGrid
    {
        private readonly bool[] _blocked;
        private readonly float[] _g;
        private readonly float[] _f;
        private readonly int[] _cameFrom;
        private readonly byte[] _state;

        public int Width { get; }
        public int Height { get; }
        public float CellSize { get; }
        public float MinX { get; }
        public float MinY { get; }
        public float MaxX => MinX + Width * CellSize;
        public float MaxY => MinY + Height * CellSize;

        private AiFineGrid(int width, int height, float cellSize, float minX, float minY)
        {
            Width = width;
            Height = height;
            CellSize = cellSize;
            MinX = minX;
            MinY = minY;
            int count = width * height;
            _blocked = new bool[count];
            _g = new float[count];
            _f = new float[count];
            _cameFrom = new int[count];
            _state = new byte[count];
        }

        /// <summary>按粗网格房间值建立细网格；非本房间、墙体与未通行格全部封住。</summary>
        public static AiFineGrid ForRoom(AiGrid coarse, byte room, float cellSize = 40f)
        {
            if (coarse == null || cellSize <= 0f) return null;
            int minX = int.MaxValue, minY = int.MaxValue, maxX = -1, maxY = -1;
            for (int x = 0; x < coarse.Width; x++)
            {
                for (int y = 0; y < coarse.Height; y++)
                {
                    if (!coarse.Walkable(x, y) || coarse.RoomType(x, y) != room) continue;
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
            if (maxX < minX || maxY < minY) return null;
            AiPoint first = coarse.CellCenter(minX, minY);
            AiPoint last = coarse.CellCenter(maxX, maxY);
            float worldMinX = first.X - AiGrid.CellSize * 0.5f;
            float worldMinY = first.Y - AiGrid.CellSize * 0.5f;
            float worldMaxX = last.X + AiGrid.CellSize * 0.5f;
            float worldMaxY = last.Y + AiGrid.CellSize * 0.5f;
            int width = Math.Max(1, (int)Math.Ceiling((worldMaxX - worldMinX) / cellSize));
            int height = Math.Max(1, (int)Math.Ceiling((worldMaxY - worldMinY) / cellSize));
            var grid = new AiFineGrid(width, height, cellSize, worldMinX, worldMinY);
            for (int x = 0; x < width; x++)
            {
                for (int y = 0; y < height; y++)
                {
                    AiPoint center = grid.CellCenter(x, y);
                    if (!coarse.WorldToCell(center.X, center.Y, out int cx, out int cy) ||
                        !coarse.Walkable(cx, cy) || coarse.RoomType(cx, cy) != room)
                        grid._blocked[x * height + y] = true;
                }
            }
            return grid;
        }

        /// <summary>按任意世界矩形建立细网格；通行范围由调用方写入的真实碰撞体决定。</summary>
        public static AiFineGrid ForBounds(float minX, float minY, float maxX, float maxY, float cellSize = 32f)
        {
            if (!IsFinite(minX) || !IsFinite(minY) || !IsFinite(maxX) || !IsFinite(maxY) ||
                maxX <= minX || maxY <= minY || cellSize <= 0f)
                return null;
            int width = Math.Max(1, (int)Math.Ceiling((maxX - minX) / cellSize));
            int height = Math.Max(1, (int)Math.Ceiling((maxY - minY) / cellSize));
            return new AiFineGrid(width, height, cellSize, minX, minY);
        }

        /// <summary>按粗地图世界范围建立整张图；地图值 0 的格先封住，其余交给真实碰撞体栅格化。</summary>
        public static AiFineGrid ForCoarseMap(AiGrid coarse, float cellSize = 32f)
        {
            if (coarse == null || cellSize <= 0f) return null;
            AiFineGrid grid = ForBounds(coarse.WorldMinX, coarse.WorldMinY, coarse.WorldMaxX, coarse.WorldMaxY, cellSize);
            if (grid == null) return null;
            for (int x = 0; x < grid.Width; x++)
            {
                for (int y = 0; y < grid.Height; y++)
                {
                    AiPoint center = grid.CellCenter(x, y);
                    if (!coarse.WorldToCell(center.X, center.Y, out int cx, out int cy) || !coarse.Walkable(cx, cy))
                        grid._blocked[x * grid.Height + y] = true;
                }
            }
            return grid;
        }

        public bool InBounds(int x, int y) => x >= 0 && y >= 0 && x < Width && y < Height;
        public bool IsBlocked(int x, int y) => !InBounds(x, y) || _blocked[x * Height + y];
        public void BlockCell(int x, int y)
        {
            if (InBounds(x, y)) _blocked[x * Height + y] = true;
        }
        public void SetBlocked(int x, int y, bool blocked)
        {
            if (InBounds(x, y)) _blocked[x * Height + y] = blocked;
        }
        public AiPoint CellCenter(int x, int y)
            => new AiPoint(MinX + (x + 0.5f) * CellSize, MinY + (y + 0.5f) * CellSize);

        public bool WorldToCell(float x, float y, out int cx, out int cy)
        {
            cx = (int)Math.Floor((x - MinX) / CellSize);
            cy = (int)Math.Floor((y - MinY) / CellSize);
            return InBounds(cx, cy);
        }

        public void BlockRect(float minX, float minY, float maxX, float maxY)
        {
            int x0 = Math.Max(0, (int)Math.Floor((minX - MinX) / CellSize));
            int x1 = Math.Min(Width - 1, (int)Math.Floor((maxX - MinX) / CellSize));
            int y0 = Math.Max(0, (int)Math.Floor((minY - MinY) / CellSize));
            int y1 = Math.Min(Height - 1, (int)Math.Floor((maxY - MinY) / CellSize));
            for (int x = x0; x <= x1; x++)
            {
                float centerX = MinX + (x + 0.5f) * CellSize;
                if (centerX < minX || centerX > maxX) continue;
                for (int y = y0; y <= y1; y++)
                {
                    float centerY = MinY + (y + 0.5f) * CellSize;
                    if (centerY < minY || centerY > maxY) continue;
                    _blocked[x * Height + y] = true;
                }
            }
        }

        public bool TryFindPath(float startX, float startY, float goalX, float goalY, out List<AiPoint> path)
            => TryFindPath(startX, startY, goalX, goalY, out path, out _);

        public bool TryFindPath(float startX, float startY, float goalX, float goalY, out List<AiPoint> path, out string error)
            => TryFindPath(startX, startY, goalX, goalY, 6, false, out path, out error);

        public bool TryFindPath(float startX, float startY, float goalX, float goalY,
            int endpointSearchRadius, bool requireVisibleEndpointSnap,
            out List<AiPoint> path, out string error)
        {
            path = null;
            if (!TryFindCellPath(startX, startY, goalX, goalY, endpointSearchRadius, requireVisibleEndpointSnap,
                    out List<(int X, int Y)> cells, out bool goalAdjusted, out error))
                return false;
            AiPoint goalPoint = goalAdjusted
                ? CellCenter(cells[cells.Count - 1].X, cells[cells.Count - 1].Y)
                : new AiPoint(goalX, goalY);
            if (cells.Count == 1)
            {
                path = new List<AiPoint> { goalPoint };
                return true;
            }
            var raw = new List<AiPoint> { new AiPoint(startX, startY) };
            for (int i = 1; i < cells.Count - 1; i++)
                raw.Add(CellCenter(cells[i].X, cells[i].Y));
            raw.Add(goalPoint);
            path = PullString(raw);
            if (path.Count == 0) path.Add(goalPoint);
            return true;
        }

        public bool TryFindCellPath(float startX, float startY, float goalX, float goalY,
            int endpointSearchRadius, bool requireVisibleEndpointSnap,
            out List<(int X, int Y)> cells, out bool goalAdjusted, out string error)
        {
            cells = null;
            goalAdjusted = false;
            error = null;
            if (!WorldToCell(startX, startY, out int scx, out int scy) ||
                !WorldToCell(goalX, goalY, out int gcx, out int gcy))
            {
                error = "起点或目标不在细网格范围内";
                return false;
            }
            if (!FindOpen(scx, scy, Math.Max(0, endpointSearchRadius), requireVisibleEndpointSnap,
                    out scx, out scy))
            {
                error = "起点附近没有通过净空检查的细网格";
                return false;
            }
            int originalGoalX = gcx;
            int originalGoalY = gcy;
            if (!FindOpen(gcx, gcy, Math.Max(0, endpointSearchRadius), requireVisibleEndpointSnap,
                    out gcx, out gcy))
            {
                error = "目标附近没有通过净空检查的细网格";
                return false;
            }
            goalAdjusted = gcx != originalGoalX || gcy != originalGoalY;
            if (scx == gcx && scy == gcy)
            {
                cells = new List<(int X, int Y)> { (scx, scy) };
                return true;
            }

            cells = FindCells(scx, scy, gcx, gcy);
            if (cells == null)
            {
                error = "家具与墙体净空将起终点隔开";
                return false;
            }
            return true;
        }

        public bool TryFindCellsToGoal(float startX, float startY, int goalCellX, int goalCellY,
            int startSearchRadius, bool requireVisibleStartSnap,
            out List<(int X, int Y)> cells, out string error)
        {
            cells = null;
            error = null;
            if (!WorldToCell(startX, startY, out int scx, out int scy))
            {
                error = "起点不在整图净空网格范围内";
                return false;
            }
            if (!InBounds(goalCellX, goalCellY) || IsBlocked(goalCellX, goalCellY))
            {
                error = "目标候选格不可通行";
                return false;
            }
            if (!FindOpen(scx, scy, Math.Max(0, startSearchRadius), requireVisibleStartSnap,
                    out scx, out scy))
            {
                error = "起点附近没有通过净空检查的网格";
                return false;
            }
            if (scx == goalCellX && scy == goalCellY)
            {
                cells = new List<(int X, int Y)> { (scx, scy) };
                return true;
            }
            cells = FindCells(scx, scy, goalCellX, goalCellY);
            if (cells == null)
            {
                error = "起点与目标候选格之间没有通过净空的连续路径";
                return false;
            }
            return true;
        }

        public bool TryFindCells(int startCellX, int startCellY, int goalCellX, int goalCellY,
            out List<(int X, int Y)> cells, out string error)
        {
            cells = null;
            error = null;
            if (!InBounds(startCellX, startCellY))
            {
                error = "起点格不在整图净空网格范围内";
                return false;
            }
            if (!InBounds(goalCellX, goalCellY) || IsBlocked(goalCellX, goalCellY))
            {
                error = "目标候选格不可通行";
                return false;
            }
            if (IsBlocked(startCellX, startCellY))
            {
                error = "起点格不可通行";
                return false;
            }
            if (startCellX == goalCellX && startCellY == goalCellY)
            {
                cells = new List<(int X, int Y)> { (startCellX, startCellY) };
                return true;
            }
            cells = FindCells(startCellX, startCellY, goalCellX, goalCellY);
            if (cells == null)
            {
                error = "起点与目标候选格之间没有通过净空的连续路径";
                return false;
            }
            return true;
        }

        private List<(int X, int Y)> FindCells(int scx, int scy, int gcx, int gcy)
        {
            int total = Width * Height;
            for (int i = 0; i < total; i++)
            {
                _g[i] = float.MaxValue;
                _f[i] = float.MaxValue;
                _cameFrom[i] = -1;
                _state[i] = 0;
            }
            int start = scx * Height + scy;
            int goal = gcx * Height + gcy;
            var heap = new MinHeap();
            _g[start] = 0f;
            _f[start] = Heuristic(scx, scy, gcx, gcy);
            heap.Push(start, _f[start]);
            _state[start] = 1;
            bool found = false;
            while (heap.Count > 0)
            {
                int current = heap.Pop();
                if (_state[current] == 2) continue;
                if (current == goal)
                {
                    found = true;
                    break;
                }
                _state[current] = 2;
                int cx = current / Height;
                int cy = current % Height;
                for (int dx = -1; dx <= 1; dx++)
                {
                    for (int dy = -1; dy <= 1; dy++)
                    {
                        if (dx == 0 && dy == 0) continue;
                        int nx = cx + dx;
                        int ny = cy + dy;
                        if (IsBlocked(nx, ny)) continue;
                        if (dx != 0 && dy != 0 && (IsBlocked(cx + dx, cy) || IsBlocked(cx, cy + dy))) continue;
                        int ni = nx * Height + ny;
                        if (_state[ni] == 2) continue;
                        float step = dx != 0 && dy != 0 ? 1.41421356f : 1f;
                        float tentative = _g[current] + step;
                        if (tentative >= _g[ni]) continue;
                        _cameFrom[ni] = current;
                        _g[ni] = tentative;
                        _f[ni] = tentative + Heuristic(nx, ny, gcx, gcy);
                        heap.Push(ni, _f[ni]);
                        _state[ni] = 1;
                    }
                }
            }
            if (!found) return null;
            var cells = new List<(int X, int Y)>();
            int node = goal;
            while (node >= 0)
            {
                cells.Add((node / Height, node % Height));
                node = _cameFrom[node];
            }
            cells.Reverse();
            return cells;
        }

        public bool SegmentClear(AiPoint a, AiPoint b)
        {
            if (!WorldToCell(a.X, a.Y, out _, out _) || !WorldToCell(b.X, b.Y, out _, out _)) return false;
            return LineClear(a, b);
        }

        private bool FindOpen(int cx, int cy, int radius, bool requireVisible, out int foundX, out int foundY)
        {
            foundX = cx;
            foundY = cy;
            if (!IsBlocked(cx, cy)) return true;
            float best = float.MaxValue;
            bool ok = false;
            for (int dx = -radius; dx <= radius; dx++)
            {
                for (int dy = -radius; dy <= radius; dy++)
                {
                    int x = cx + dx;
                    int y = cy + dy;
                    if (IsBlocked(x, y)) continue;
                    float d = dx * dx + dy * dy;
                    if (d >= best) continue;
                    if (requireVisible && !HasVisibleExit(CellCenter(cx, cy), CellCenter(x, y), cx, cy))
                        continue;
                    best = d;
                    foundX = x;
                    foundY = y;
                    ok = true;
                }
            }
            return ok;
        }

        private bool HasVisibleExit(AiPoint from, AiPoint to, int originX, int originY)
        {
            float dx = to.X - from.X;
            float dy = to.Y - from.Y;
            float distance = (float)Math.Sqrt(dx * dx + dy * dy);
            int steps = Math.Max(1, (int)Math.Ceiling(distance / (CellSize * 0.25f)));
            for (int i = 1; i < steps; i++)
            {
                float t = i / (float)steps;
                if (!WorldToCell(from.X + dx * t, from.Y + dy * t, out int cx, out int cy))
                    return false;
                if (cx == originX && cy == originY) continue;
                if (IsBlocked(cx, cy)) return false;
            }
            return true;
        }

        private static bool IsFinite(float value)
            => !float.IsNaN(value) && !float.IsInfinity(value);

        private List<AiPoint> PullString(List<AiPoint> raw)
        {
            var result = new List<AiPoint>();
            if (raw.Count <= 1) return result;
            int i = 0;
            while (i < raw.Count - 1)
            {
                int far = raw.Count - 1;
                while (far > i + 1 && !LineClear(raw[i], raw[far])) far--;
                result.Add(raw[far]);
                i = far;
            }
            return result;
        }

        private bool LineClear(AiPoint a, AiPoint b)
        {
            float dx = b.X - a.X;
            float dy = b.Y - a.Y;
            float dist = (float)Math.Sqrt(dx * dx + dy * dy);
            int steps = Math.Max(1, (int)Math.Ceiling(dist / (CellSize * 0.25f)));
            for (int i = 1; i < steps; i++)
            {
                float t = i / (float)steps;
                if (!WorldToCell(a.X + dx * t, a.Y + dy * t, out int cx, out int cy) || IsBlocked(cx, cy))
                    return false;
            }
            return true;
        }

        private static float Heuristic(int x, int y, int gx, int gy)
        {
            int dx = Math.Abs(x - gx);
            int dy = Math.Abs(y - gy);
            return Math.Max(dx, dy) + 0.41421356f * Math.Min(dx, dy);
        }

        private sealed class MinHeap
        {
            private readonly List<(int Node, float Priority)> _items = new List<(int, float)>();
            public int Count => _items.Count;

            public void Push(int node, float priority)
            {
                _items.Add((node, priority));
                int i = _items.Count - 1;
                while (i > 0)
                {
                    int parent = (i - 1) / 2;
                    if (_items[parent].Priority <= _items[i].Priority) break;
                    (_items[parent], _items[i]) = (_items[i], _items[parent]);
                    i = parent;
                }
            }

            public int Pop()
            {
                int value = _items[0].Node;
                int last = _items.Count - 1;
                _items[0] = _items[last];
                _items.RemoveAt(last);
                int i = 0;
                while (true)
                {
                    int left = i * 2 + 1;
                    if (left >= _items.Count) break;
                    int right = left + 1;
                    int smallest = right < _items.Count && _items[right].Priority < _items[left].Priority ? right : left;
                    if (_items[i].Priority <= _items[smallest].Priority) break;
                    (_items[i], _items[smallest]) = (_items[smallest], _items[i]);
                    i = smallest;
                }
                return value;
            }
        }
    }
}
