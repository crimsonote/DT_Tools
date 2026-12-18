using System;
using DT_Tools.Commands;
using Protocol;
using Server.Game;

namespace DT_Tools.Commands.PhaseTime
{
    /// <summary>
    /// /phase_time 的业务逻辑：按当前阶段改写倒计时。
    /// </summary>
    /// <remarks>
    /// 支持两种写法：
    /// <list type="bullet">
    /// <item><c>+60</c> / <c>-30</c>：相对增减；</item>
    /// <item><c>=50</c>：把剩余时间直接设为 50 秒（超出阶段总时长时按总时长截断）。</item>
    /// </list>
    /// 四个阶段的时间来源不同（0.1.18c）：
    /// <list type="bullet">
    /// <item>生存：<c>TimeManager.RemainTime</c>，用 <c>UpdateRemainTime</c>（自带广播，clamp 0..TotalTime）；</item>
    /// <item>调查：<c>InvestigationSecond - StopWatch</c>（<c>GameRoom.DetectiveTick</c>）；</item>
    /// <item>讨论：<c>DiscussionSecond - StopWatch</c>（<c>TrialManager.TickDiscuss</c>）；</item>
    /// <item>投票：<c>40 - StopWatch</c>（<c>TrialManager.TickVotePhase</c>）。</item>
    /// </list>
    /// 后三者共用 <c>TimeManager.StopWatch</c>：延长就是把它往回拨，减少就是往前拨；
    /// 绝对设置同理，按「总时长 - 目标剩余」换算。
    /// </remarks>
    internal static class PhaseTimeLogic
    {
        /// <summary>投票阶段固定时长（0.1.18c TrialManager.TickVotePhase 里写死的 40 秒）。</summary>
        private const int VoteSeconds = 40;

        /// <summary>
        /// 执行命令。
        /// </summary>
        /// <param name="ctx">命令上下文。</param>
        /// <returns>结果信封；参数非法或没有活动房间时返回失败。</returns>
        public static CommandResult Run(CommandContext ctx)
        {
            if (ctx.Args.Length != 1)
            {
                ctx.Reply("用法：/phase_time <±秒数|=[秒数]>，例如 +60、-30 或 =50。");
                return CommandResult.Fail("bad args");
            }

            string raw = ctx.Args[0].Trim();
            bool absolute = raw.StartsWith("=", StringComparison.Ordinal);
            string number = absolute ? raw.Substring(1) : raw;

            if (!int.TryParse(number, out int value) || (absolute && value < 0))
            {
                ctx.Reply("用法：/phase_time <±秒数|=[秒数]>，例如 +60、-30 或 =50。");
                return CommandResult.Fail("bad args");
            }

            int? target = absolute ? value : (int?)null;
            int delta = absolute ? 0 : value;

            if (!absolute && delta == 0)
            {
                ctx.Reply("秒数为 0，未改动时间。");
                return CommandResult.Success(new { changed = false });
            }

            var room = GameRoom.Instance;
            if (room == null)
            {
                ctx.Reply("当前没有活动的游戏房间。");
                return CommandResult.Fail("no room");
            }

            switch (room.State)
            {
                case EGameState.Survive:
                    return Survive(ctx, delta, target);

                case EGameState.Detective:
                    return StopwatchPhase(ctx, room, delta, target, room.InvestigationSecond, "调查");

                case EGameState.Trial:
                    var trial = TrialManager.Instance;
                    if (trial == null)
                    {
                        ctx.Reply("裁判管理器未就绪。");
                        return CommandResult.Fail("no trial");
                    }

                    if (trial.State == ETrialState.Discuss)
                        return StopwatchPhase(ctx, room, delta, target, room.DiscussionSecond, "讨论");
                    if (trial.State == ETrialState.VotePhase)
                        return StopwatchPhase(ctx, room, delta, target, VoteSeconds, "投票");

                    ctx.Reply($"当前裁判子阶段（{trial.State}）没有可调的倒计时。");
                    return CommandResult.Fail("phase");

                default:
                    ctx.Reply($"当前阶段（{room.State}）没有可调的倒计时。");
                    return CommandResult.Fail("phase");
            }
        }

        private static CommandResult Survive(CommandContext ctx, int delta, int? target)
        {
            var time = TimeManager.Instance;
            float before = time.RemainTime;
            float change = target.HasValue ? target.Value - before : delta;
            time.UpdateRemainTime(change);       // clamp 0..TotalTime，并广播 S_UPDATE_REMAIN_TIME
            float after = time.RemainTime;

            string how = target.HasValue ? $"设为 {target.Value}" : $"{delta:+#;-#;0}";
            ctx.Reply($"生存倒计时：{before:0} → {after:0} 秒（{how}）。");
            return CommandResult.Success(new
            {
                phase = "survive",
                before = (int)before,
                after = (int)after,
                absolute = target.HasValue,
            });
        }

        private static CommandResult StopwatchPhase(
            CommandContext ctx, GameRoom room, int delta, int? target, int total, string label)
        {
            var time = TimeManager.Instance;
            int before = time.StopWatch;
            int remainingBefore = Math.Max(0, total - before);

            int after = target.HasValue
                ? Math.Clamp(total - target.Value, 0, total)
                : Math.Clamp(before - delta, 0, total);
            int remainingAfter = Math.Max(0, total - after);

            time.SetStopWatch(after);
            room.Broadcast(new S_TIME
            {
                Time = remainingAfter,
                SurvivalTime = time.SurviveTime,
            });

            string how = target.HasValue ? $"设为 {target.Value}" : $"{delta:+#;-#;0}";
            ctx.Reply($"{label}时间：{remainingBefore} → {remainingAfter} 秒（{how}）。");
            return CommandResult.Success(new
            {
                phase = label,
                before = remainingBefore,
                after = remainingAfter,
                absolute = target.HasValue,
            });
        }
    }
}
