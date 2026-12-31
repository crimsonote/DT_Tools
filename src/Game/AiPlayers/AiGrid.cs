// 作用：提供不依赖 Unity 的网格寻路与路径拉直；不负责读取游戏地图或移动角色。
using System;
using System.Collections.Generic;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// 与游戏 224 像素房间格同尺度的 A* 网格。地图数组按 <c>[x][y]</c> 存储，0 表示不可通行。
    /// </summary>
    public sealed class AiGrid
    {
        /// <summary>原版 <c>AreaManager.ValidPosition</c> 使用的房间格边长。</summary>
        public const float CellSize = 224f;

        private readonly bool[] _walkable;
        private readonly byte[] _room;
        private readonly int _offsetX;
        private readonly int _offsetY;

        public int Width { get; }
        public int Height { get; }
        public float WorldMinX => _offsetX * CellSize;
        public float WorldMinY => _offsetY * CellSize;
        public float WorldMaxX => (_offsetX + Width) * CellSize;
        public float WorldMaxY => (_offsetY + Height) * CellSize;

        private AiGrid(int width, int height, int offsetX, int offsetY, bool[] walkable, byte[] room)
        {
            Width = width;
            Height = height;
            _offsetX = offsetX;
            _offsetY = offsetY;
            _walkable = walkable;
            _room = room;
        }

        /// <summary>从服务端 <c>DataManager.MapArray</c> 构造网格。</summary>
        public static AiGrid FromMap<T>(IList<T> map, float mapOffsetX, float mapOffsetY) where T : IList<byte>
        {
            if (map == null || map.Count == 0 || map[0] == null || map[0].Count == 0)
                return null;
            int width = map.Count;
            int height = map[0].Count;
            var walk = new bool[width * height];
            var room = new byte[width * height];
            for (int x = 0; x < width; x++)
            {
                T col = map[x];
                int limit = Math.Min(height, col?.Count ?? 0);
                for (int y = 0; y < limit; y++)
                {
                    walk[x * height + y] = col[y] != 0;
                    room[x * height + y] = col[y];
                }
            }
            return new AiGrid(width, height, (int)mapOffsetX, (int)mapOffsetY, walk, room);
        }

        public bool Walkable(int x, int y)
            => x >= 0 && y >= 0 && x < Width && y < Height && _walkable[x * Height + y];

        public byte RoomType(int x, int y)
            => x >= 0 && y >= 0 && x < Width && y < Height ? _room[x * Height + y] : (byte)0;

        private void SetWalkable(int x, int y, bool value)
        {
            _walkable[x * Height + y] = value;
        }

        public bool WorldToCell(float x, float y, out int cellX, out int cellY)
        {
            cellX = (int)(x / CellSize) - _offsetX;
            cellY = (int)(y / CellSize) - _offsetY;
            return cellX >= 0 && cellY >= 0 && cellX < Width && cellY < Height;
        }

        public AiPoint CellCenter(int cellX, int cellY)
            => new AiPoint((cellX + _offsetX + 0.5f) * CellSize, (cellY + _offsetY + 0.5f) * CellSize);

        /// <summary>
        /// 寻路并做视线拉直。失败时 <paramref name="path"/> 为 null，<paramref name="error"/> 为中文原因。
        /// </summary>
        public bool TryFindPath(float startX, float startY, float goalX, float goalY,
            out List<AiPoint> path, out string error)
        {
            path = null;
            error = null;
            if (!WorldToCell(startX, startY, out int scx, out int scy))
            {
                error = "起点不在当前地图范围内";
                return false;
            }
            if (!WorldToCell(goalX, goalY, out int gcx, out int gcy))
            {
                error = "目标不在当前地图范围内";
                return false;
            }

            bool goalAdjusted = false;
            if (!Walkable(gcx, gcy))
            {
                if (!TryFindNearestWalkable(gcx, gcy, 8, out gcx, out gcy))
                {
                    error = "目标格不可通行，附近也没有可达格";
                    return false;
                }
                goalAdjusted = true;
            }
            if (!Walkable(scx, scy) && !TryFindNearestWalkable(scx, scy, 4, out scx, out scy))
            {
                error = "起点格不可通行";
                return false;
            }

            AiPoint goalPoint = goalAdjusted ? CellCenter(gcx, gcy) : new AiPoint(goalX, goalY);
            if (scx == gcx && scy == gcy)
            {
                path = new List<AiPoint> { goalPoint };
                return true;
            }

            var cells = FindCells(scx, scy, gcx, gcy);
            if (cells == null)
            {
                error = "目标被墙阻挡，找不到可达路径";
                return false;
            }

            var raw = new List<AiPoint> { new AiPoint(startX, startY) };
            for (int i = 1; i < cells.Count - 1; i++)
                raw.Add(CellCenter(cells[i].X, cells[i].Y));
            raw.Add(goalPoint);

            path = PullString(raw);
            if (path.Count == 0)
                path.Add(goalPoint);
            return true;
        }

        /// <summary>校验坐标是否位于可通行格内，并可在给定容差内吸附到最近可通行格中心。</summary>
        /// <param name="x">原世界坐标 X。</param>
        /// <param name="y">原世界坐标 Y。</param>
        /// <param name="tolerance">允许的最大吸附距离，单位与世界坐标一致；必须非负。</param>
        /// <param name="candidate">校验通过后的坐标；未吸附时保留原坐标，吸附时返回最近可通行格中心。</param>
        /// <param name="error">失败时返回中文原因；成功时为 null。</param>
        /// <returns>坐标可直接或经容差内吸附后使用时为 true。</returns>
        public bool TryValidatePoint(float x, float y, float tolerance, out AiPoint candidate, out string error)
        {
            candidate = null;
            error = null;
            if (float.IsNaN(x) || float.IsNaN(y) || float.IsInfinity(x) || float.IsInfinity(y))
            {
                error = "坐标不是有限数";
                return false;
            }
            if (!WorldToCell(x, y, out int cx, out int cy))
            {
                error = "坐标不在地图范围内";
                return false;
            }
            if (Walkable(cx, cy))
            {
                candidate = new AiPoint(x, y);
                return true;
            }
            float maxTolerance = Math.Max(0f, tolerance);
            int radius = Math.Max(0, (int)Math.Ceiling(maxTolerance / CellSize));
            AiPoint best = null;
            float bestDistance = float.MaxValue;
            for (int dx = -radius; dx <= radius; dx++)
            {
                for (int dy = -radius; dy <= radius; dy++)
                {
                    int nx = cx + dx;
                    int ny = cy + dy;
                    if (!Walkable(nx, ny)) continue;
                    AiPoint center = CellCenter(nx, ny);
                    float ddx = center.X - x;
                    float ddy = center.Y - y;
                    float distance = (float)Math.Sqrt(ddx * ddx + ddy * ddy);
                    if (distance > maxTolerance || distance >= bestDistance) continue;
                    best = center;
                    bestDistance = distance;
                }
            }
            if (best == null)
            {
                error = $"坐标不可通行，且 {maxTolerance:F0} 范围内没有合法可通行格";
                return false;
            }
            candidate = best;
            return true;
        }

        /// <summary>校验坐标可通行且能从给定起点沿导航图到达。</summary>
        /// <param name="fromX">起点世界坐标 X。</param>
        /// <param name="fromY">起点世界坐标 Y。</param>
        /// <param name="x">目标世界坐标 X。</param>
        /// <param name="y">目标世界坐标 Y。</param>
        /// <param name="tolerance">允许的最大吸附距离。</param>
        /// <param name="candidate">校验通过后的目标坐标。</param>
        /// <param name="error">失败时返回中文原因；成功时为 null。</param>
        /// <returns>目标有效且从起点可达时为 true。</returns>
        public bool TryValidatePointFrom(float fromX, float fromY, float x, float y, float tolerance,
            out AiPoint candidate, out string error)
        {
            if (!TryValidatePoint(x, y, tolerance, out candidate, out error))
                return false;
            if (!TryFindPath(fromX, fromY, candidate.X, candidate.Y, out _, out string pathError))
            {
                candidate = null;
                error = $"坐标已通过静态校验，但从当前 AI 位置不可达：{pathError}";
                return false;
            }
            return true;
        }

        private List<AiPoint> PullString(List<AiPoint> raw)
        {
            var result = new List<AiPoint>();
            if (raw.Count <= 1) return result;
            int i = 0;
            while (i < raw.Count - 1)
            {
                int far = raw.Count - 1;
                while (far > i + 1 && !LineClear(raw[i], raw[far]))
                    far--;
                result.Add(raw[far]);
                i = far;
            }
            return result;
        }

        private bool LineClear(AiPoint a, AiPoint b)
        {
            if (!WorldToCell(a.X, a.Y, out int startX, out int startY)) return false;
            byte room = RoomType(startX, startY);
            float dx = b.X - a.X;
            float dy = b.Y - a.Y;
            float dist = (float)Math.Sqrt(dx * dx + dy * dy);
            int steps = Math.Max(1, (int)Math.Ceiling(dist / 24f));
            for (int i = 1; i < steps; i++)
            {
                float t = i / (float)steps;
                if (!WorldToCell(a.X + dx * t, a.Y + dy * t, out int cx, out int cy) || !Walkable(cx, cy) ||
                    RoomType(cx, cy) != room)
                    return false;
            }
            return true;
        }

        private bool TryFindNearestWalkable(int cx, int cy, int radius, out int foundX, out int foundY)
        {
            foundX = cx;
            foundY = cy;
            float best = float.MaxValue;
            bool ok = false;
            for (int dx = -radius; dx <= radius; dx++)
            {
                for (int dy = -radius; dy <= radius; dy++)
                {
                    int x = cx + dx;
                    int y = cy + dy;
                    if (!Walkable(x, y)) continue;
                    float d = dx * dx + dy * dy;
                    if (d < best)
                    {
                        best = d;
                        foundX = x;
                        foundY = y;
                        ok = true;
                    }
                }
            }
            return ok;
        }

        private List<(int X, int Y)> FindCells(int scx, int scy, int gcx, int gcy)
        {
            int total = Width * Height;
            var gScore = new float[total];
            var fScore = new float[total];
            var cameFrom = new int[total];
            var state = new byte[total]; // 0 未访问，1 开放，2 关闭
            for (int i = 0; i < total; i++)
            {
                gScore[i] = float.MaxValue;
                fScore[i] = float.MaxValue;
                cameFrom[i] = -1;
            }

            int start = scx * Height + scy;
            int goal = gcx * Height + gcy;
            var heap = new MinHeap();
            gScore[start] = 0f;
            fScore[start] = Heuristic(scx, scy, gcx, gcy);
            heap.Push(start, fScore[start]);
            state[start] = 1;

            while (heap.Count > 0)
            {
                int current = heap.Pop();
                if (state[current] == 2) continue;
                if (current == goal)
                {
                    var path = new List<(int X, int Y)>();
                    int n = current;
                    while (n >= 0)
                    {
                        path.Add((n / Height, n % Height));
                        n = cameFrom[n];
                    }
                    path.Reverse();
                    return path;
                }
                state[current] = 2;
                int cx = current / Height;
                int cy = current % Height;
                for (int dx = -1; dx <= 1; dx++)
                {
                    for (int dy = -1; dy <= 1; dy++)
                    {
                        if (dx == 0 && dy == 0) continue;
                        int nx = cx + dx;
                        int ny = cy + dy;
                        if (!Walkable(nx, ny)) continue;
                        if (RoomType(nx, ny) != RoomType(cx, cy)) continue;
                        if (dx != 0 && dy != 0 && (!Walkable(cx + dx, cy) || !Walkable(cx, cy + dy)))
                            continue;
                        if (dx != 0 && dy != 0 &&
                            (RoomType(cx + dx, cy) != RoomType(cx, cy) || RoomType(cx, cy + dy) != RoomType(cx, cy)))
                            continue;
                        int ni = nx * Height + ny;
                        if (state[ni] == 2) continue;
                        float step = dx != 0 && dy != 0 ? 1.41421356f : 1f;
                        float tentative = gScore[current] + step;
                        if (tentative < gScore[ni])
                        {
                            cameFrom[ni] = current;
                            gScore[ni] = tentative;
                            fScore[ni] = tentative + Heuristic(nx, ny, gcx, gcy);
                            heap.Push(ni, fScore[ni]);
                            state[ni] = 1;
                        }
                    }
                }
            }
            return null;
        }

        private static float Heuristic(int x, int y, int gx, int gy)
        {
            int dx = Math.Abs(x - gx);
            int dy = Math.Abs(y - gy);
            return Math.Max(dx, dy) + 0.41421356f * Math.Min(dx, dy);
        }

        private sealed class MinHeap
        {
            private readonly List<(int Value, float Priority)> _items = new List<(int, float)>();
            public int Count => _items.Count;

            public void Push(int value, float priority)
            {
                _items.Add((value, priority));
                int i = _items.Count - 1;
                while (i > 0)
                {
                    int p = (i - 1) / 2;
                    if (_items[p].Priority <= _items[i].Priority) break;
                    var tmp = _items[p];
                    _items[p] = _items[i];
                    _items[i] = tmp;
                    i = p;
                }
            }

            public int Pop()
            {
                int result = _items[0].Value;
                int last = _items.Count - 1;
                _items[0] = _items[last];
                _items.RemoveAt(last);
                int i = 0;
                while (true)
                {
                    int l = i * 2 + 1;
                    int r = l + 1;
                    int min = i;
                    if (l < _items.Count && _items[l].Priority < _items[min].Priority) min = l;
                    if (r < _items.Count && _items[r].Priority < _items[min].Priority) min = r;
                    if (min == i) break;
                    var tmp = _items[min];
                    _items[min] = _items[i];
                    _items[i] = tmp;
                    i = min;
                }
                return result;
            }
        }
    }
}
