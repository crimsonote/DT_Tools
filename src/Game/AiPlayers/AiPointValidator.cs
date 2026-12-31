// 作用：在主线程校验自定义坐标的地图、物理净空与可达性；不修改导航图或游戏状态。
using System;
using UnityEngine;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>自定义坐标校验结果；由 HTTP API 直接序列化。</summary>
    public sealed class AiPointValidationResult
    {
        public bool Ok { get; set; }
        public string Error { get; set; }
        public AiPoint Original { get; set; }
        public AiPoint Candidate { get; set; }
        public bool Snapped { get; set; }
        public float SnapDistance { get; set; }
        public bool MapChecked { get; set; }
        public bool ReachabilityChecked { get; set; }
        public bool ClearanceChecked { get; set; }
        public float ClearanceRadius { get; set; }
    }

    internal static class AiPointValidator
    {
        public static AiPointValidationResult Validate(string aiId, float x, float y, float radius,
            float tolerance, bool checkReachability)
        {
            var result = new AiPointValidationResult
            {
                Original = new AiPoint(x, y),
                ClearanceRadius = radius > 0f ? radius : AiPlayersConfig.PointClearanceRadius,
            };
            if (!AiRuntime.Hub.TryGetSelf(aiId, out AiSelfInfo self) || self?.Pos == null)
            {
                result.Error = $"AI {aiId} 不存在或没有自身位置";
                return result;
            }
            AiGrid grid = AiNavigator.Grid;
            if (grid == null)
            {
                result.Error = "地图尚未加载";
                return result;
            }
            bool ok = grid.TryValidatePoint(x, y, tolerance, out AiPoint candidate, out string error);
            result.MapChecked = true;
            result.ReachabilityChecked = checkReachability;
            if (!ok)
            {
                result.Error = error;
                return result;
            }

            float dx = candidate.X - x;
            float dy = candidate.Y - y;
            result.SnapDistance = (float)Math.Sqrt(dx * dx + dy * dy);
            result.Snapped = result.SnapDistance > 0.01f;
            result.Candidate = candidate;

            Collider2D[] overlaps = Physics2D.OverlapCircleAll(new Vector2(candidate.X, candidate.Y), result.ClearanceRadius);
            Collider2D blocking = null;
            foreach (Collider2D collider in overlaps)
            {
                if (!AiPhysicsGeometry.IsBlocking(collider)) continue;
                blocking = collider;
                break;
            }
            result.ClearanceChecked = true;
            if (blocking != null)
            {
                result.Candidate = null;
                result.Error = $"坐标物理净空不足：与 {blocking.name} 碰撞体重叠";
                return result;
            }
            result.Ok = true;
            if (checkReachability && !AiRuntime.TryCheckPhysicalReachable(aiId, candidate, out string pathError))
            {
                result.Ok = false;
                result.Error = $"坐标已通过静态校验，但整图物理净空不可达：{pathError}";
                return result;
            }
            return result;
        }
    }
}
