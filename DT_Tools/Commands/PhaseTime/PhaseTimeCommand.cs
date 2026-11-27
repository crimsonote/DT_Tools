using DT_Tools.Commands;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Commands.PhaseTime
{
    /// <summary>
    /// /phase_time — 延长或减少当前阶段剩余时间。
    /// </summary>
    /// <remarks>
    /// 接受两种写法：带符号秒数（+60 / -30）相对增减；<c>=N</c> 把剩余时间直接设为 N 秒。
    /// 阶段由当前 <c>GameRoom.State</c> 与 <c>TrialManager.State</c> 自动识别，不需要玩家指定类型。
    /// </remarks>
    internal sealed class PhaseTimeCommand : ICommand
    {
        public string Name => "phase_time";

        public string[] Aliases => new[] { "pt", "阶段时间" };

        public string Usage => "phase_time <±秒数|=[秒数]>";

        public string Description => "延长/减少当前阶段剩余时间，或直接把剩余设为指定值（自动识别生存/调查/讨论/投票），例如 +60、-30、=50。";

        public string Author => "crimsonote";

        public FeatureTag Tags => FeatureTag.GameRound | FeatureTag.SysDebug;

        public bool RequireHost => true;

        public CommandResult Execute(CommandContext ctx) => PhaseTimeLogic.Run(ctx);
    }
}
