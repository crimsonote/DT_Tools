using DT_Tools.Commands;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Commands.PhaseTime
{
    /// <summary>
    /// /phase_time — 延长或减少当前阶段剩余时间。
    /// </summary>
    /// <remarks>
    /// 只接受一个带符号秒数（+60 / -30），阶段由当前 <c>GameRoom.State</c> 与
    /// <c>TrialManager.State</c> 自动识别，不需要玩家指定类型。
    /// </remarks>
    internal sealed class PhaseTimeCommand : ICommand
    {
        public string Name => "phase_time";

        public string[] Aliases => new[] { "pt", "阶段时间" };

        public string Usage => "phase_time <±秒数>";

        public string Description => "延长或减少当前阶段剩余时间（自动识别生存/调查/讨论/投票），例如 +60、-30。";

        public string Author => "crimsonote";

        public FeatureTag Tags => FeatureTag.GameRound | FeatureTag.SysDebug;

        public bool RequireHost => true;

        public CommandResult Execute(CommandContext ctx) => PhaseTimeLogic.Run(ctx);
    }
}
