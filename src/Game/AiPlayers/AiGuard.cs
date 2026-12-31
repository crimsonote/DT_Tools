// 作用：提供纯逻辑的类人节奏守卫（限速、交互/聊天/投票节流）；不引用 Unity 或游戏状态。
using System;
using System.Collections.Generic;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// AI 的行动公平性守卫。服务端对移动只校验地图格，因此“像普通玩家”必须由 AI 侧自律。
    /// </summary>
    public sealed class AiGuard
    {
        /// <summary>限速包络余量，只吸收网络和帧抖动。</summary>
        public const float SpeedTolerance = 1.05f;

        /// <summary>服务端交互锁的基准时长。</summary>
        public const float InteractCooldown = 0.5f;

        private const int ChatBurst = 5;
        private const float ChatRefillPerSecond = 3f;

        private readonly float _interactGap;
        private readonly Dictionary<string, Budget> _budgets = new Dictionary<string, Budget>(StringComparer.Ordinal);

        public AiGuard(float interactGap = 0.55f)
        {
            _interactGap = Math.Max(InteractCooldown, interactGap);
        }

        private sealed class Budget
        {
            public bool HasMove;
            public double LastMoveAt;
            public float LastX;
            public float LastY;
            public double LastInteractAt = double.NegativeInfinity;
            public float ChatTokens = ChatBurst;
            public double ChatAt = -1;
            public int LastVoteEpoch = -1;
        }

        private Budget For(string aiId)
        {
            if (!_budgets.TryGetValue(aiId, out var b))
            {
                b = new Budget();
                _budgets[aiId] = b;
            }
            return b;
        }

        public void Forget(string aiId) => _budgets.Remove(aiId);

        /// <summary>按速度包络钳制目标点；超出的部分不会进入下一帧。</summary>
        public bool TryApproveMove(string aiId, float x, float y, double now, float speed,
            out float ax, out float ay, out string reason)
        {
            ax = x;
            ay = y;
            reason = null;
            if (speed <= 0f) speed = 560f;
            var b = For(aiId);
            if (!b.HasMove)
            {
                b.HasMove = true;
                b.LastMoveAt = now;
                b.LastX = x;
                b.LastY = y;
                return true;
            }
            double dt = Math.Max(0, now - b.LastMoveAt);
            float maxDist = speed * SpeedTolerance * (float)dt + 1f;
            float dx = x - b.LastX;
            float dy = y - b.LastY;
            float dist = (float)Math.Sqrt(dx * dx + dy * dy);
            if (dist > maxDist && dist > 0.0001f)
            {
                float k = maxDist / dist;
                ax = b.LastX + dx * k;
                ay = b.LastY + dy * k;
                reason = $"移动超速已钳制（{dist:F1} > {maxDist:F1}）";
            }
            b.LastMoveAt = now;
            b.LastX = ax;
            b.LastY = ay;
            return true;
        }

        /// <summary>尝试占用一次交互窗口；冷却中返回 false。</summary>
        public bool TryApproveInteract(string aiId, double now, out string reason)
        {
            reason = null;
            var b = For(aiId);
            if (now - b.LastInteractAt < _interactGap)
            {
                reason = $"交互冷却中（剩余 {_interactGap - (now - b.LastInteractAt):F2}s）";
                return false;
            }
            b.LastInteractAt = now;
            return true;
        }

        /// <summary>尝试消耗一条聊天额度；不足时返回 false，不扣额度。</summary>
        public bool TryApproveChat(string aiId, double now, out string reason)
        {
            reason = null;
            var b = For(aiId);
            if (b.ChatAt < 0)
            {
                b.ChatAt = now;
                b.ChatTokens = ChatBurst;
            }
            double elapsed = now - b.ChatAt;
            if (elapsed > 0)
            {
                b.ChatTokens = Math.Min(ChatBurst, b.ChatTokens + (float)elapsed * ChatRefillPerSecond);
                b.ChatAt = now;
            }
            if (b.ChatTokens < 1f)
            {
                reason = "聊天预算不足（与原版同为 5 token、每秒回 3）";
                return false;
            }
            b.ChatTokens -= 1f;
            return true;
        }

        /// <summary>每个投票纪元只允许一次有效投票/跳过。</summary>
        public bool TryApproveVote(string aiId, int epoch, out string reason)
        {
            reason = null;
            var b = For(aiId);
            if (b.LastVoteEpoch == epoch)
            {
                reason = "本轮已投过票";
                return false;
            }
            b.LastVoteEpoch = epoch;
            return true;
        }

        public float ChatTokensOf(string aiId) => For(aiId).ChatTokens;
    }
}
