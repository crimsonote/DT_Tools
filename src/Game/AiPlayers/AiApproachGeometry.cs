// 作用：从设备或门的交互矩形中筛选物理可站立且位于可行走地图内的接近点；不移动角色或改变设备状态。
using System;
using System.Collections.Generic;
using Protocol;
using UnityEngine;

namespace DT_Tools.Game.AiPlayers
{
    internal static class AiApproachGeometry
    {
        /// <summary>生成设备交互接近点；只返回交互矩形内且当前可站立的位置，不为不可站立设备伪造回退点。</summary>
        public static List<AiPoint> Build(DeviceInfo info, Data.DeviceData data, int limit = 8)
        {
            var result = new List<AiPoint>();
            if (info?.Pos == null) return result;
            List<RectInfo> rects = null;
            if (Managers.Device?.Cache != null &&
                Managers.Device.Cache.TryGetValue(info.DeviceId, out global::DeviceBase live) &&
                live?.Rects != null && live.Rects.Count > 0)
            {
                // 直接用客户端 DeviceBase 最终用于 SearchInteractDevice 的矩形，避免门/特殊设备的数据源分叉。
                rects = live.Rects;
            }
            else if (info.Type == EDeviceType.Door && Managers.Data?.DoorDic != null &&
                Managers.Data.DoorDic.TryGetValue(info.DeviceId, out var door))
            {
                rects = door.Interacts;
            }
            else
            {
                rects = data?.Interacts;
            }
            if (rects == null || rects.Count == 0) return result;
            global::Player reference = Managers.Player?.MyPlayer;
            Vector2 footprintSize;
            Vector2 footprintOffset;
            int footprintMask;
            if (reference?.Collider != null)
            {
                AiPhysicsGeometry.TryGetFootprint(
                    reference, out footprintOffset, out footprintSize);
                footprintMask = AiPhysicsGeometry.CollisionMask(reference);
            }
            else
            {
                RectInfo physics = Util.PlayerPhysicsRect;
                footprintSize = AiPhysicsGeometry.Expand(
                    new Vector2(physics.Size.X, physics.Size.Y));
                footprintOffset = new Vector2(physics.Pos.X, physics.Pos.Y);
                footprintMask = AiPhysicsGeometry.CollisionMask(null);
            }
            int max = Mathf.Max(1, limit);
            for (int r = 0; r < rects.Count && result.Count < max; r++)
            {
                RectInfo rect = rects[r];
                if (rect?.Pos == null || rect.Size == null) continue;
                float x0 = info.Pos.X + rect.Pos.X;
                float y0 = info.Pos.Y + rect.Pos.Y;
                float w = rect.Size.X;
                float h = rect.Size.Y;
                if (w <= 0f || h <= 0f) continue;
                float insetX = Math.Min(4f, w * 0.2f);
                float insetY = Math.Min(4f, h * 0.2f);
                float left = x0 + insetX;
                float right = x0 + w - insetX;
                float bottom = y0 + insetY;
                float top = y0 + h - insetY;
                // 大矩形（尤其 DoorData）常常横跨墙体和门洞；先收集真实可站点，再做最远点采样，
                // 让结果覆盖门洞两侧，而不是把名额全耗在同一条边上。
                var valid = new List<AiPoint>();
                int columns = Mathf.Clamp(Mathf.CeilToInt((right - left) / 16f) + 1, 2, 15);
                int rows = Mathf.Clamp(Mathf.CeilToInt((top - bottom) / 16f) + 1, 2, 15);
                for (int yi = 0; yi < rows; yi++)
                {
                    float y = rows <= 1 ? (bottom + top) * 0.5f : Mathf.Lerp(bottom, top, yi / (float)(rows - 1));
                    for (int xi = 0; xi < columns; xi++)
                    {
                        float x = columns <= 1 ? (left + right) * 0.5f : Mathf.Lerp(left, right, xi / (float)(columns - 1));
                        if (!IsStandable(x, y, footprintSize, footprintOffset, footprintMask)) continue;
                        valid.Add(new AiPoint { X = x, Y = y });
                    }
                }
                var chosen = new List<AiPoint>();
                if (valid.Count > 0)
                {
                    chosen.Add(valid[0]);
                    while (chosen.Count < Math.Min(max, valid.Count))
                    {
                        AiPoint best = null;
                        float bestDistance = -1f;
                        for (int i = 0; i < valid.Count; i++)
                        {
                            AiPoint p = valid[i];
                            float nearest = float.MaxValue;
                            for (int j = 0; j < chosen.Count; j++)
                            {
                                float dx = p.X - chosen[j].X, dy = p.Y - chosen[j].Y;
                                float d = dx * dx + dy * dy;
                                if (d < nearest) nearest = d;
                            }
                            if (nearest <= bestDistance) continue;
                            bestDistance = nearest;
                            best = p;
                        }
                        if (best == null) break;
                        chosen.Add(best);
                    }
                }
                for (int i = 0; i < chosen.Count && result.Count < max; i++)
                    if (!Contains(result, chosen[i].X, chosen[i].Y)) result.Add(chosen[i]);
            }
            return result;
        }

        private static bool IsStandable(float x, float y, Vector2 size, Vector2 offset, int mask)
        {
            AiGrid grid = AiNavigator.Grid;
            if (grid == null || !grid.WorldToCell(x, y, out int cx, out int cy) || !grid.Walkable(cx, cy))
                return false;
            Collider2D[] hits = Physics2D.OverlapBoxAll(
                new Vector2(x + offset.x, y + offset.y), size, 0f, mask);
            for (int i = 0; i < hits.Length; i++)
            {
                Collider2D c = hits[i];
                if (AiPhysicsGeometry.IsBlocking(c)) return false;
            }
            return true;
        }

        private static bool Contains(List<AiPoint> points, float x, float y)
        {
            for (int i = 0; i < points.Count; i++)
            {
                if (Math.Abs(points[i].X - x) < 0.1f && Math.Abs(points[i].Y - y) < 0.1f) return true;
            }
            return false;
        }
    }
}
