// 作用：声明对局统计功能的配置与生命周期；不实现记录写入、聚合与 HTTP 接口。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.MatchStats
{
    [PatchFeature(
        "对局统计：每局结束后按 SteamId 累计白方胜率、黑方胜率（含黑刀与黑幕）、总胜率与自拔刀率，并记录玩家用过的游戏 ID；数据存放在本机配置目录，由 WebUI「对局统计」查看与搜索。只读对局结果，不改变游戏流程。房主按服务端真实阵营统计；非房主按结算包与黑幕 ID 还原阵营，自拔刀按服务端广播的武器架取刀记录判定，与房主口径一致。",
        defaultEnabled: false,
        side: FeatureSide.Both,
        Tags = FeatureTag.GameRound | FeatureTag.GameWeapon | FeatureTag.SysData,
        Author = "合理")]
    public sealed class MatchStatsFeature
    {
        [Config("保留最近对局明细的条数（0 只保留累计统计；上限 2000）。", Max = 2000)]
        public static int RecentLimit = 100;

        [Config("忽略假人（Dummy）玩家：开启后假人不进入统计，避免房主自建的假人拉低胜率。")]
        public static bool IgnoreDummies = true;

        [Config("非房主客户端也记录：阵营按结算包推断，自拔刀按成就镜像的武器架取刀计数判定（口径与房主一致）。关闭后仅房主侧统计。")]
        public static bool ClientInfer = true;

        private static void OnEnabled() => MatchStatsLogic.BeginRound();

        private static void OnDisabled()
        {
        }
    }
}
