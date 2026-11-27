using DummyClient;
using Google.Protobuf;
using Protocol;
using Server.Game;
using UnityEngine;
using GameDeviceManager = Server.Game.DeviceManager;
using GamePlayer = Server.Game.Player;

namespace DT_Tools.Features.NetworkThrottle
{
    /// <summary>
    /// 移动包节流的判定与改道。
    /// </summary>
    /// <remarks>
    /// 判定全部基于 <c>S_MOVE</c> 包内的权威值与收件人状态，不查移动者实体，避免每包遍历玩家表。
    /// 顺序：去重 → 频率 → 记录 → 改道。任何一步跳过都不更新「上次放行值」，
    /// 保证停止/转向包一定能穿透频率限制（否则客户端会滑步、朝向滞后）。
    /// </remarks>
    internal static class NetworkThrottleLogic
    {
        /// <summary>
        /// 处理一个出站包。
        /// </summary>
        /// <param name="session">收件人的 HostPeerSession，不能为 null。</param>
        /// <param name="packet">待发送的包；非 <c>S_MOVE</c> 直接放行。</param>
        /// <returns>true 交还原方法发送；false 表示已丢弃或已改走不可靠通道。</returns>
        internal static bool Process(HostPeerSession session, IMessage packet)
        {
            if (!(packet is S_MOVE move))
            {
                return true;
            }

            var receiver = session?.Player;
            if (receiver?.PublicInfo == null)
            {
                return true;
            }

            // 只有真人客户端才值得节流；房主自己的 LocalLoopbackSink 没有 SendUnreliable。
            if (!(session.Underlying is SteamP2PSession steam))
            {
                return true;
            }

            // 本人收自己的移动包不拦（原版也会发，客户端会忽略）。
            if (receiver.PublicInfo.PlayerId == move.PlayerId)
            {
                return true;
            }

            float now = Time.realtimeSinceStartup;
            NetworkThrottleState.TickStats(now);

            // ① 静止 / 无变化去重（按移动者维度）。
            if (NetworkThrottleFeature.SkipIdleMove && !NetworkThrottleState.Changed(move.PlayerId, move))
            {
                NetworkThrottleState.Skipped(ThrottleReason.Idle);
                return false;
            }

            // ② 频率（按收件人 ↔ 移动者维度）。
            int hz = ResolveHz(receiver, move);
            if (hz <= 0)
            {
                NetworkThrottleState.Skipped(ThrottleReason.Distance);
                return false;
            }

            if (!IsUrgent(move) && hz < NetworkThrottleFeature.NearMoveHz)
            {
                long key = NetworkThrottleState.PairKey(receiver.PublicInfo.PlayerId, move.PlayerId);
                if (NetworkThrottleState.TooSoon(key, now, hz))
                {
                    NetworkThrottleState.Skipped(ThrottleReason.Rate);
                    return false;
                }

                NetworkThrottleState.MarkSent(key, now);
            }

            // ③ 记下本次放行值，供下一包去重。
            NetworkThrottleState.Remember(move.PlayerId, move);

            // ④ 改道不可靠（丢包不重传、不队头阻塞）。
            if (NetworkThrottleFeature.UnreliableMove)
            {
                steam.SendUnreliable(move);
                NetworkThrottleState.Passed();
                return false;
            }

            NetworkThrottleState.Passed();
            return true;
        }

        /// <summary>
        /// 解析该收件人适用的移动广播频率。
        /// </summary>
        /// <param name="receiver">收件人。</param>
        /// <param name="move">移动包。</param>
        /// <returns>Hz；0 表示完全丢弃。</returns>
        private static int ResolveHz(GamePlayer receiver, S_MOVE move)
        {
            if (NetworkThrottleFeature.ObserveExempt && IsObservable(receiver, move))
            {
                return NetworkThrottleFeature.NearMoveHz;
            }

            if (!receiver.IsAlive)
            {
                float ghostMax = NetworkThrottleFeature.GhostMaxDistance;
                if (ghostMax > 0f && DistSq(receiver, move) > ghostMax * ghostMax)
                {
                    return 0;
                }

                return Mathf.Max(1, NetworkThrottleFeature.GhostMoveHz);
            }

            float near = NetworkThrottleFeature.NearDistance;
            if (near <= 0f)
            {
                return NetworkThrottleFeature.NearMoveHz;
            }

            return DistSq(receiver, move) <= near * near
                ? NetworkThrottleFeature.NearMoveHz
                : Mathf.Min(NetworkThrottleFeature.NearMoveHz, NetworkThrottleFeature.FarMoveHz);
        }

        /// <summary>
        /// 停止包（<c>IsMove=false</c>）与转向包必须立即发，不能进频率节流。
        /// </summary>
        /// <param name="move">移动包。</param>
        /// <returns>true 表示需要立即放行。</returns>
        private static bool IsUrgent(S_MOVE move)
            => !move.IsMove || NetworkThrottleState.Turned(move.PlayerId, move);

        /// <summary>
        /// 观测豁免：附身小熊（Possess）的玩家，或小熊主人对「小熊椭圆范围内」的移动者保持全速。
        /// </summary>
        /// <remarks>
        /// 兜住客户端 <c>Summon.DetectNearbyPlayer</c>（0.1.18c :4131）的靠近提醒与地图标记；
        /// 椭圆照原版 X=448、Y=410.6667（:4154-4155），这里只判断移动者是否在熊的范围内。
        /// </remarks>
        /// <param name="receiver">收件人。</param>
        /// <param name="move">移动包。</param>
        /// <returns>true 表示该收件人应保持全速。</returns>
        private static bool IsObservable(GamePlayer receiver, S_MOVE move)
        {
            if (receiver.State == EPlayerState.Possess)
            {
                return true;
            }

            var summons = GameDeviceManager.Instance?.Summons;
            var pos = move.Pos;
            if (summons == null || pos == null)
            {
                return false;
            }

            for (int i = 0; i < summons.Count; i++)
            {
                var summon = summons[i];
                var stateList = summon?.DeviceInfo?.StateList;
                var bearPos = summon?.DeviceInfo?.Pos;
                if (stateList == null || stateList.Count < 2 || bearPos == null)
                {
                    continue;
                }

                if (stateList[1] != receiver.PublicInfo.PlayerId)
                {
                    continue;
                }

                float dx = (pos.X - bearPos.X) / 448f;
                float dy = (pos.Y - bearPos.Y) / 410.6667f;
                if (dx * dx + dy * dy <= 1f)
                {
                    return true;
                }
            }

            return false;
        }

        /// <summary>
        /// 收件人与移动者的距离平方。
        /// </summary>
        /// <param name="receiver">收件人。</param>
        /// <param name="move">移动包。</param>
        /// <returns>距离平方；坐标缺失时返回正无穷。</returns>
        private static float DistSq(GamePlayer receiver, S_MOVE move)
        {
            var a = receiver?.PublicInfo?.Pos;
            var b = move?.Pos;
            if (a == null || b == null)
            {
                return float.PositiveInfinity;
            }

            float dx = a.X - b.X;
            float dy = a.Y - b.Y;
            return dx * dx + dy * dy;
        }
    }
}
