// 作用：计算原版客户端交互流程的随机等待时长；不读取游戏对象或发送意图。
using System;

namespace DT_Tools.Game.AiPlayers
{
    internal static class AiInteractionTiming
    {
        private const double MorseMinimumSeconds = 5.0;
        private const double MorseMaximumSeconds = 15.0;

        public static double MorseCompletionDelay(double unitRandom)
        {
            double r = Math.Max(0.0, Math.Min(1.0, unitRandom));
            return MorseMinimumSeconds + r * (MorseMaximumSeconds - MorseMinimumSeconds);
        }
    }
}
