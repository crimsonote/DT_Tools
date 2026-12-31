// 作用：声明封神榜功能的配置与生命周期；不实现名单下载、缓存与 HTTP 接口。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.BanBoard
{
    [PatchFeature(
        "封神榜（官方封禁名单查看）：从官方 Steam 排行榜「BanList」下载 SteamBanGuard 封禁名单——条目的 SteamID 为被封玩家，分数为封禁到期的 Unix 时间戳（与官方 0.2.6 的判定口径一致：分数早于 Steam 服务器时间即视为解封）。名单由 WebUI「封神榜」窗口查看：生效中 / 已过期状态、到期时间与剩余倒计时，并标注自己是否在榜。只读展示，不影响游戏流程，也不改变官方封禁的任何行为。",
        defaultEnabled: true,
        side: FeatureSide.Both,
        Tags = FeatureTag.SysData | FeatureTag.SysBackend,
        Author = "梦初雪")]
    public sealed class BanBoardFeature
    {
        [Config("名单自动刷新间隔（秒）。与官方客户端的刷新节奏一致（官方为 300 秒）。", Min = 60, Max = 3600)]
        public static int RefreshInterval = 300;

        [Config("WebUI 单次展示的最大条目数（按到期时间升序取前 N 条）。", Min = 10, Max = 5000)]
        public static int DisplayLimit = 500;

        private static void OnEnabled() => BanBoardLogic.ResetSchedule();

        private static void OnDisabled()
        {
        }
    }
}
