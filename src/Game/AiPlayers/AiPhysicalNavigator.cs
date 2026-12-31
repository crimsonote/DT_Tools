// 作用：按真实 Physics2D 碰撞体维护整图净空网格并一次规划完整路线；不发送移动包或修改角色位置。
using System;
using System.Collections.Generic;
using Data;
using Protocol;
using UnityEngine;

namespace DT_Tools.Game.AiPlayers
{
    internal static class AiPhysicalNavigator
    {
        private const float GridCellSize = 16f;
        private const int EndpointSearchRadius = 4;
        private const int GoalCandidateRadius = 4;
        private const int MaxGoalCandidates = 16;
        private const int MaxStartCandidates = 16;
        private const int ProbeCapacity = 32;

        private static AiGrid _coarse;
        private static AiFineGrid _grid;
        private static bool[] _allowed;
        private static readonly Collider2D[] _overlapResults = new Collider2D[ProbeCapacity];
        private static readonly RaycastHit2D[] _sweepHits = new RaycastHit2D[ProbeCapacity];
        private static readonly Dictionary<int, int> _doorStates = new Dictionary<int, int>();
        private static readonly Dictionary<int, Bounds> _doorBounds = new Dictionary<int, Bounds>();
        private static int _entityLayer;
        private static int _colliderLayer;

        public static string LastError { get; private set; }
        public static bool LastGoalAdjusted { get; private set; }
        public static int LastCellCount { get; private set; }
        public static int LastObstacleCount { get; private set; }

        private struct ProbeShape
        {
            public Vector2 Offset;
            public Vector2 ClearanceSize;
            public ContactFilter2D Filter;
        }

        public static bool TryFindPath(global::Player entity, AiPoint from, AiPoint to,
            out List<AiPoint> path, out string error)
        {
            path = null;
            error = LastError = null;
            LastGoalAdjusted = false;
            LastCellCount = 0;
            if (entity == null || entity.Collider == null || entity.Rigidbody == null)
            {
                error = "客户端物理实体未就绪，无法建立物理净空路线";
                return false;
            }
            AiGrid coarse = AiNavigator.Grid;
            if (coarse == null)
            {
                error = "地图尚未加载";
                return false;
            }
            ProbeShape probe = BuildProbe(entity);
            if (!EnsureGrid(coarse, probe))
            {
                error = "无法建立整图物理净空网格";
                return false;
            }
            RefreshDoors(probe);
            List<(float Distance, int X, int Y)> candidates = FindGoalCandidates(entity, probe, to);
            if (candidates.Count == 0)
            {
                error = $"目标点无法由物理净空角色站立：({to.X:F0},{to.Y:F0})";
                LastError = error;
                return false;
            }
            List<(float Distance, int X, int Y)> starts = FindStartCandidates(from);
            if (starts.Count == 0)
            {
                error = $"起点附近没有可用的物理净空格子：({from.X:F0},{from.Y:F0})";
                LastError = error;
                return false;
            }
            _grid.WorldToCell(to.X, to.Y, out int targetCellX, out int targetCellY);
            for (int i = 0; i < candidates.Count; i++)
            {
                int gx = candidates[i].X;
                int gy = candidates[i].Y;
                for (int s = 0; s < starts.Count; s++)
                {
                    if (!_grid.TryFindCells(starts[s].X, starts[s].Y, gx, gy,
                            out List<(int X, int Y)> cells, out _))
                        continue;
                    var raw = new List<AiPoint>(cells.Count + 2) { from };
                    for (int c = 0; c < cells.Count; c++)
                    {
                        AiPoint point = _grid.CellCenter(cells[c].X, cells[c].Y);
                        if (Distance(raw[raw.Count - 1], point) > 0.25f) raw.Add(point);
                    }
                    if (Distance(raw[raw.Count - 1], to) > 0.25f) raw.Add(to);
                    if (!PullStringPhysical(entity, probe, raw, out List<AiPoint> candidatePath, out error))
                        continue;
                    if (Distance(candidatePath[candidatePath.Count - 1], to) > 2f) continue;
                    path = candidatePath;
                    LastGoalAdjusted = gx != targetCellX || gy != targetCellY || _grid.IsBlocked(targetCellX, targetCellY);
                    LastCellCount = cells.Count;
                    return true;
                }
            }
            error = string.IsNullOrEmpty(error)
                ? $"目标点附近没有与起点连通的物理净空路线：({to.X:F0},{to.Y:F0})"
                : $"目标点不可达：({to.X:F0},{to.Y:F0})，{error}";
            LastError = error;
            path = null;
            return false;
        }

        private static List<(float Distance, int X, int Y)> FindStartCandidates(AiPoint start)
        {
            var result = new List<(float Distance, int X, int Y)>();
            if (!_grid.WorldToCell(start.X, start.Y, out int cx, out int cy))
                return result;
            for (int dx = -EndpointSearchRadius; dx <= EndpointSearchRadius; dx++)
            {
                for (int dy = -EndpointSearchRadius; dy <= EndpointSearchRadius; dy++)
                {
                    int gx = cx + dx;
                    int gy = cy + dy;
                    if (_grid.IsBlocked(gx, gy)) continue;
                    AiPoint center = _grid.CellCenter(gx, gy);
                    float ddx = center.X - start.X;
                    float ddy = center.Y - start.Y;
                    result.Add((ddx * ddx + ddy * ddy, gx, gy));
                }
            }
            result.Sort((left, right) => left.Distance.CompareTo(right.Distance));
            if (result.Count > MaxStartCandidates)
                result.RemoveRange(MaxStartCandidates, result.Count - MaxStartCandidates);
            return result;
        }

        private static List<(float Distance, int X, int Y)> FindGoalCandidates(
            global::Player entity, ProbeShape probe, AiPoint target)
        {
            var result = new List<(float Distance, int X, int Y)>();
            if (!_grid.WorldToCell(target.X, target.Y, out int cx, out int cy))
                return result;
            for (int dx = -GoalCandidateRadius; dx <= GoalCandidateRadius; dx++)
            {
                for (int dy = -GoalCandidateRadius; dy <= GoalCandidateRadius; dy++)
                {
                    int gx = cx + dx;
                    int gy = cy + dy;
                    if (_grid.IsBlocked(gx, gy)) continue;
                    AiPoint center = _grid.CellCenter(gx, gy);
                    float ddx = center.X - target.X;
                    float ddy = center.Y - target.Y;
                    float distance = ddx * ddx + ddy * ddy;
                    if (!PhysicalSegmentClear(probe, center, target)) continue;
                    result.Add((distance, gx, gy));
                }
            }
            result.Sort((left, right) => left.Distance.CompareTo(right.Distance));
            if (result.Count > MaxGoalCandidates) result.RemoveRange(MaxGoalCandidates, result.Count - MaxGoalCandidates);
            return result;
        }

        private static bool EnsureGrid(AiGrid coarse, ProbeShape probe)
        {
            if (_grid != null && ReferenceEquals(_coarse, coarse) && _allowed != null)
                return true;
            _coarse = coarse;
            _grid = AiFineGrid.ForCoarseMap(coarse, GridCellSize);
            if (_grid == null) return false;
            int count = _grid.Width * _grid.Height;
            _allowed = new bool[count];
            for (int x = 0; x < _grid.Width; x++)
            {
                for (int y = 0; y < _grid.Height; y++)
                {
                    AiPoint center = _grid.CellCenter(x, y);
                    _allowed[x * _grid.Height + y] =
                        coarse.WorldToCell(center.X, center.Y, out int cx, out int cy) &&
                        coarse.Walkable(cx, cy);
                }
            }
            _doorStates.Clear();
            _doorBounds.Clear();
            Physics2D.SyncTransforms();
            var buildWatch = System.Diagnostics.Stopwatch.StartNew();
            int changed = RebuildRegion(0, 0, _grid.Width - 1, _grid.Height - 1, probe);
            buildWatch.Stop();
            SeedDoors();
            Log.Info<AiPlayersConfig>(
                $"整图物理净空图已建立：{_grid.Width}×{_grid.Height} 格，重算 {changed} 格，" +
                $"静态障碍 {LastObstacleCount} 个，耗时 {buildWatch.ElapsedMilliseconds}ms，" +
                $"层={LayerMask.LayerToName(_entityLayer)}/{LayerMask.LayerToName(_colliderLayer)} " +
                $"mask=0x{probe.Filter.layerMask.value:X}");
            return true;
        }

        private static ProbeShape BuildProbe(global::Player entity)
        {
            _entityLayer = entity.gameObject.layer;
            _colliderLayer = entity.Collider.gameObject.layer;
            AiPhysicsGeometry.TryGetFootprint(entity, out Vector2 offset, out Vector2 clearanceSize);
            int mask = AiPhysicsGeometry.CollisionMask(entity);
            return new ProbeShape
            {
                Offset = offset,
                ClearanceSize = clearanceSize,
                Filter = new ContactFilter2D
                {
                    useTriggers = false,
                    useLayerMask = true,
                    layerMask = mask,
                },
            };
        }

        private static int RebuildRegion(int x0, int y0, int x1, int y1, ProbeShape probe)
        {
            x0 = Math.Max(0, x0);
            y0 = Math.Max(0, y0);
            x1 = Math.Min(_grid.Width - 1, x1);
            y1 = Math.Min(_grid.Height - 1, y1);
            if (x0 > x1 || y0 > y1) return 0;

            // 一个格子的任一位置都必须无碰撞：用角色碰撞盒与格子自身的闵可夫斯基包围盒栅格化。
            Vector2 gridProbeSize = new Vector2(
                probe.ClearanceSize.x + GridCellSize,
                probe.ClearanceSize.y + GridCellSize);
            float halfX = gridProbeSize.x * 0.5f;
            float halfY = gridProbeSize.y * 0.5f;
            AiPoint minPoint = _grid.CellCenter(x0, y0);
            AiPoint maxPoint = _grid.CellCenter(x1, y1);
            Vector2 min = new Vector2(minPoint.X + probe.Offset.x, minPoint.Y + probe.Offset.y);
            Vector2 max = new Vector2(maxPoint.X + probe.Offset.x, maxPoint.Y + probe.Offset.y);
            Collider2D[] raw = Physics2D.OverlapAreaAll(
                new Vector2(min.x - halfX, min.y - halfY),
                new Vector2(max.x + halfX, max.y + halfY),
                probe.Filter.layerMask);
            var obstacles = new List<Bounds>(raw.Length);
            for (int i = 0; i < raw.Length; i++)
            {
                Collider2D collider = raw[i];
                if (!IsBlockingCollider(collider)) continue;
                obstacles.Add(collider.bounds);
            }
            LastObstacleCount = obstacles.Count;

            int width = x1 - x0 + 1;
            int height = y1 - y0 + 1;
            var near = new bool[width * height];
            for (int i = 0; i < obstacles.Count; i++)
            {
                Bounds b = obstacles[i];
                int gx0 = ClampCell(
                    (int)Math.Floor((b.min.x - halfX - probe.Offset.x - _grid.MinX) / GridCellSize), x0, x1);
                int gx1 = ClampCell(
                    (int)Math.Floor((b.max.x + halfX - probe.Offset.x - _grid.MinX) / GridCellSize), x0, x1);
                int gy0 = ClampCell(
                    (int)Math.Floor((b.min.y - halfY - probe.Offset.y - _grid.MinY) / GridCellSize), y0, y1);
                int gy1 = ClampCell(
                    (int)Math.Floor((b.max.y + halfY - probe.Offset.y - _grid.MinY) / GridCellSize), y0, y1);
                for (int gx = gx0; gx <= gx1; gx++)
                    for (int gy = gy0; gy <= gy1; gy++)
                        near[(gx - x0) * height + (gy - y0)] = true;
            }

            int changed = 0;
            for (int x = x0; x <= x1; x++)
            {
                for (int y = y0; y <= y1; y++)
                {
                    int index = x * _grid.Height + y;
                    if (!_allowed[index])
                    {
                        if (!_grid.IsBlocked(x, y)) { _grid.SetBlocked(x, y, true); changed++; }
                        continue;
                    }
                    bool wasBlocked = _grid.IsBlocked(x, y);
                    bool blocked = false;
                    if (near[(x - x0) * height + (y - y0)])
                    {
                        AiPoint point = _grid.CellCenter(x, y);
                        Vector2 center = new Vector2(point.X + probe.Offset.x, point.Y + probe.Offset.y);
                        int count = Physics2D.OverlapBox(
                            center, gridProbeSize, 0f, probe.Filter, _overlapResults);
                        for (int i = 0; i < count; i++)
                        {
                            if (!IsBlockingCollider(_overlapResults[i])) continue;
                            blocked = true;
                            break;
                        }
                    }
                    if (wasBlocked != blocked)
                    {
                        _grid.SetBlocked(x, y, blocked);
                        changed++;
                    }
                    else if (!blocked)
                    {
                        _grid.SetBlocked(x, y, false);
                    }
                }
            }
            return changed;
        }

        private static void SeedDoors()
        {
            if (Managers.Device?.Cache == null) return;
            foreach (DeviceBase device in Managers.Device.Cache.Values)
            {
                Door door = device as Door;
                if (!IsRelevantDoor(door)) continue;
                int id = door.Info.DeviceId;
                _doorStates[id] = door.DeviceState;
                _doorBounds[id] = GetDoorBounds(door);
            }
        }

        private static void RefreshDoors(ProbeShape probe)
        {
            if (Managers.Device?.Cache == null) return;
            var seen = new HashSet<int>();
            foreach (DeviceBase device in Managers.Device.Cache.Values)
            {
                Door door = device as Door;
                if (!IsRelevantDoor(door)) continue;
                int id = door.Info.DeviceId;
                int state = door.DeviceState;
                seen.Add(id);
                if (_doorStates.TryGetValue(id, out int previous) && previous == state) continue;
                Bounds bounds = _doorBounds.TryGetValue(id, out Bounds cached) ? cached : GetDoorBounds(door);
                _doorStates[id] = state;
                _doorBounds[id] = bounds;
                Physics2D.SyncTransforms();
                int changed = RebuildDoorRegion(bounds, probe);
                Log.Info<AiPlayersConfig>(
                    $"物理净空图：门#{id} 状态 {previous}->{state}，重算 {changed} 格");
            }
            if (_doorStates.Count != seen.Count)
            {
                var removed = new List<int>();
                foreach (int id in _doorStates.Keys)
                    if (!seen.Contains(id)) removed.Add(id);
                for (int i = 0; i < removed.Count; i++)
                {
                    int id = removed[i];
                    if (_doorBounds.TryGetValue(id, out Bounds bounds))
                    {
                        Physics2D.SyncTransforms();
                        RebuildDoorRegion(bounds, probe);
                    }
                    _doorStates.Remove(id);
                    _doorBounds.Remove(id);
                }
            }
        }

        private static int RebuildDoorRegion(Bounds bounds, ProbeShape probe)
        {
            float half = Math.Max(probe.ClearanceSize.x, probe.ClearanceSize.y) * 0.5f + GridCellSize;
            int x0 = (int)Math.Floor(
                (bounds.min.x - half - probe.Offset.x - _grid.MinX) / GridCellSize);
            int x1 = (int)Math.Floor(
                (bounds.max.x + half - probe.Offset.x - _grid.MinX) / GridCellSize);
            int y0 = (int)Math.Floor(
                (bounds.min.y - half - probe.Offset.y - _grid.MinY) / GridCellSize);
            int y1 = (int)Math.Floor(
                (bounds.max.y + half - probe.Offset.y - _grid.MinY) / GridCellSize);
            return RebuildRegion(x0, y0, x1, y1, probe);
        }

        private static Bounds GetDoorBounds(Door door)
        {
            Vector2 doorPos = door?.Info?.Pos != null
                ? new Vector2(door.Info.Pos.X, door.Info.Pos.Y)
                : Vector2.zero;
            var result = new Bounds(new Vector3(doorPos.x, doorPos.y, 0f), new Vector3(420f, 420f, 0f));
            bool hasCollider = false;
            Collider2D[] colliders = door.GetComponentsInChildren<Collider2D>(true);
            for (int i = 0; i < colliders.Length; i++)
            {
                Collider2D collider = colliders[i];
                if (collider == null) continue;
                if (!hasCollider) { result = collider.bounds; hasCollider = true; }
                else result.Encapsulate(collider.bounds);
            }
            if (door.DoorData?.Positions != null)
            {
                for (int i = 0; i < door.DoorData.Positions.Count; i++)
                {
                    PosInfo p = door.DoorData.Positions[i];
                    if (p != null) result.Encapsulate(new Vector3(p.X, p.Y, 0f));
                }
            }
            if (door.Info?.Pos != null && door.DoorData?.Collider != null)
            {
                var dataBounds = new Bounds(
                    new Vector3(
                        door.Info.Pos.X + door.DoorData.Collider.Pos.X,
                        door.Info.Pos.Y + door.DoorData.Collider.Pos.Y,
                        0f),
                    new Vector3(door.DoorData.Collider.Size.X, door.DoorData.Collider.Size.Y, 0f));
                if (!hasCollider) result = dataBounds;
                else result.Encapsulate(dataBounds);
            }
            return result;
        }

        private static bool PullStringPhysical(global::Player entity, ProbeShape probe,
            List<AiPoint> raw, out List<AiPoint> path, out string error)
        {
            path = new List<AiPoint>();
            error = null;
            if (raw.Count <= 1) return true;
            int anchor = 0;
            while (anchor < raw.Count - 1)
            {
                int far = raw.Count - 1;
                while (far > anchor + 1)
                {
                    if (!_grid.SegmentClear(raw[anchor], raw[far]))
                    {
                        far--;
                        continue;
                    }
                    if (!PhysicalSegmentClear(probe, raw[anchor], raw[far])) far--;
                    else break;
                }
                if (!PhysicalSegmentClear(probe, raw[anchor], raw[far]))
                {
                    error = $"物理净空图路径无法通过真实碰撞校验：({raw[anchor].X:F0},{raw[anchor].Y:F0}) -> ({raw[far].X:F0},{raw[far].Y:F0})";
                    path = null;
                    return false;
                }
                path.Add(raw[far]);
                anchor = far;
            }
            return path.Count > 0;
        }

        private static bool PhysicalSegmentClear(ProbeShape probe, AiPoint from, AiPoint to)
        {
            float dx = to.X - from.X;
            float dy = to.Y - from.Y;
            float distance = (float)Math.Sqrt(dx * dx + dy * dy);
            Vector2 start = new Vector2(from.X + probe.Offset.x, from.Y + probe.Offset.y);
            Vector2 end = new Vector2(to.X + probe.Offset.x, to.Y + probe.Offset.y);
            if (!PhysicalPositionClear(start, probe) || !PhysicalPositionClear(end, probe)) return false;
            if (distance <= 0.01f) return true;
            Vector2 direction = new Vector2(dx / distance, dy / distance);
            int hitCount = Physics2D.BoxCast(
                start, probe.ClearanceSize, 0f, direction, probe.Filter, _sweepHits, distance);
            for (int i = 0; i < hitCount; i++)
            {
                if (IsBlockingCollider(_sweepHits[i].collider)) return false;
            }
            return true;
        }

        private static bool PhysicalPositionClear(Vector2 center, ProbeShape probe)
        {
            int count = Physics2D.OverlapBox(
                center, probe.ClearanceSize, 0f, probe.Filter, _overlapResults);
            for (int i = 0; i < count; i++)
                if (IsBlockingCollider(_overlapResults[i])) return false;
            return true;
        }

        private static bool IsBlockingCollider(Collider2D collider)
        {
            return AiPhysicsGeometry.IsBlocking(collider);
        }

        private static bool IsRelevantDoor(Door door)
        {
            return door?.DoorData != null && door.Info != null;
        }

        private static int ClampCell(int value, int min, int max)
            => Math.Max(min, Math.Min(max, value));

        private static float Distance(AiPoint a, AiPoint b)
        {
            float dx = a.X - b.X;
            float dy = a.Y - b.Y;
            return (float)Math.Sqrt(dx * dx + dy * dy);
        }
    }
}
