using System.Collections.Generic;
using DT_Tools.Core;
using Protocol;
using UnityEngine;

namespace DT_Tools.Features.NetworkThrottle
{
    /// <summary>节流跳过原因，用于统计日志。</summary>
    internal enum ThrottleReason
    {
        /// <summary>静止 / 内容无变化。</summary>
        Idle,

        /// <summary>未到该收件人的频率窗口。</summary>
        Rate,

        /// <summary>死者距离裁剪。</summary>
        Distance,
    }

    /// <summary>
    /// 节流用的进程内缓存与计数，不跨局保留。
    /// </summary>
    /// <remarks>
    /// 两张表都按「人」规模增长（后一张是收件人 × 移动者的二元组），
    /// 超过容量上限时整体清空，避免长局或换房后无限累积。
    /// </remarks>
    internal static class NetworkThrottleState
    {
        private struct Stamp
        {
            public float X;
            public float Y;
            public bool LookLeft;
            public float Velocity;
            public bool IsMove;
        }

        private static readonly Dictionary<int, Stamp> Last = new Dictionary<int, Stamp>();
        private static readonly Dictionary<long, float> LastAt = new Dictionary<long, float>();

        private static int _pass;
        private static int _idle;
        private static int _rate;
        private static int _distance;
        private static float _nextStats;

        /// <summary>
        /// 收件人与移动者的二元组键。
        /// </summary>
        /// <param name="a">收件人 PlayerId。</param>
        /// <param name="b">移动者 PlayerId。</param>
        /// <returns>可作字典键的 64 位整数。</returns>
        internal static long PairKey(int a, int b) => ((long)a << 32) | (uint)b;

        /// <summary>
        /// 本次移动包与上次放行值相比是否发生了变化。
        /// </summary>
        /// <param name="pid">移动者 PlayerId。</param>
        /// <param name="move">移动包。</param>
        /// <returns>true 表示需要放行（内容变了或没有历史）。</returns>
        internal static bool Changed(int pid, S_MOVE move)
        {
            if (!Last.TryGetValue(pid, out var stamp))
            {
                return true;
            }

            var pos = move.Pos;
            if (pos == null)
            {
                return true;
            }

            float epsilon = NetworkThrottleFeature.IdlePosEpsilon;
            float dx = pos.X - stamp.X;
            float dy = pos.Y - stamp.Y;
            if (dx * dx + dy * dy > epsilon * epsilon)
            {
                return true;
            }

            if (move.LookLeft != stamp.LookLeft || move.IsMove != stamp.IsMove)
            {
                return true;
            }

            return Mathf.Abs(move.Velocity - stamp.Velocity) > NetworkThrottleFeature.IdleSpeedEpsilon;
        }

        /// <summary>
        /// 朝向是否相对上次放行值发生了变化。
        /// </summary>
        /// <param name="pid">移动者 PlayerId。</param>
        /// <param name="move">移动包。</param>
        /// <returns>true 表示是转向包，需要立即放行。</returns>
        internal static bool Turned(int pid, S_MOVE move)
            => Last.TryGetValue(pid, out var stamp) && move.LookLeft != stamp.LookLeft;

        /// <summary>
        /// 记下本次实际放行的值。
        /// </summary>
        /// <param name="pid">移动者 PlayerId。</param>
        /// <param name="move">移动包。</param>
        internal static void Remember(int pid, S_MOVE move)
        {
            var pos = move.Pos;
            if (pos == null)
            {
                return;
            }

            if (Last.Count > 256)
            {
                Last.Clear();
            }

            Last[pid] = new Stamp
            {
                X = pos.X,
                Y = pos.Y,
                LookLeft = move.LookLeft,
                Velocity = move.Velocity,
                IsMove = move.IsMove,
            };
        }

        /// <summary>
        /// 该收件人是否还在频率窗口内。
        /// </summary>
        /// <param name="key">收件人 × 移动者的二元组键。</param>
        /// <param name="now">当前时间（秒）。</param>
        /// <param name="hz">目标频率。</param>
        /// <returns>true 表示应跳过。</returns>
        internal static bool TooSoon(long key, float now, int hz)
            => LastAt.TryGetValue(key, out float at) && now - at < 1f / hz;

        /// <summary>
        /// 记录该收件人本次放行时刻。
        /// </summary>
        /// <param name="key">收件人 × 移动者的二元组键。</param>
        /// <param name="now">当前时间（秒）。</param>
        internal static void MarkSent(long key, float now)
        {
            if (LastAt.Count > 4096)
            {
                LastAt.Clear();
            }

            LastAt[key] = now;
        }

        /// <summary>记一次放行。</summary>
        internal static void Passed() => _pass++;

        /// <summary>
        /// 记一次跳过。
        /// </summary>
        /// <param name="reason">跳过原因。</param>
        internal static void Skipped(ThrottleReason reason)
        {
            switch (reason)
            {
                case ThrottleReason.Idle:
                    _idle++;
                    break;
                case ThrottleReason.Rate:
                    _rate++;
                    break;
                default:
                    _distance++;
                    break;
            }
        }

        /// <summary>
        /// 按配置间隔输出统计并清零。
        /// </summary>
        /// <param name="now">当前时间（秒）。</param>
        internal static void TickStats(float now)
        {
            int seconds = NetworkThrottleFeature.StatsSeconds;
            if (seconds <= 0)
            {
                return;
            }

            if (_nextStats <= 0f)
            {
                _nextStats = now + seconds;
                return;
            }

            if (now < _nextStats)
            {
                return;
            }

            _nextStats = now + seconds;
            Log.Info(Engine.SectionOf(typeof(NetworkThrottleFeature)),
                $"节流统计（{seconds} 秒）：放行 {_pass} / 跳过 静止 {_idle} 频率 {_rate} 距离 {_distance}");
            _pass = 0;
            _idle = 0;
            _rate = 0;
            _distance = 0;
        }

        /// <summary>清空全部缓存与计数（开关切换时调用）。</summary>
        internal static void Reset()
        {
            Last.Clear();
            LastAt.Clear();
            _pass = 0;
            _idle = 0;
            _rate = 0;
            _distance = 0;
            _nextStats = 0f;
        }
    }
}
