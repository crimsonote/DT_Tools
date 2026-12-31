// 作用：声明封禁防护功能的配置项与生命周期；不实现补丁拦截。
// 背景：官方 0.2.6 的 SteamBanGuard 完全在客户端本地执行——名单来自 Steam 排行榜
// 「BanList」（score=封禁到期 Unix 时间戳），票据校验向 Steam 验证 PublisherIssuedBan；
// 官方没有部署任何服务器端拦截，所有判定与执行都发生在玩家自己的机器上。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.BanBypass
{
    [PatchFeature(
        "封禁防护：对官方 SteamBanGuard（0.2.6 新增的本地封禁执行系统）的两项独立开关。" +
        "「无视自己的封禁」：本机不再弹 UI_BannedPopup、不再被强制踢出房间回大厅（Tick 的 IsBanned 自检恒为未封禁），" +
        "并跳过进大厅时的票据校验（Check）——名单型与发行商票据型（PublisherIssuedBan）封禁均不再影响自己。" +
        "「公开自己的房间」：本机不再把任何人视为名单封禁（IsListed 恒为 false）——自己的房间放行被封玩家进房" +
        "（原版 HandleEnterPlayer 与 MOD 复刻进房链的 ErrorSteamBanned 分支同步放行），大厅列表也不再隐藏被封房主的房间；" +
        "        对未装本 MOD 的玩家无效（其客户端仍会自行过滤）。注意：仅开「公开自己的房间」时，名单型自踢也会解除，" +
        "但票据型封禁仍会生效。默认全开：封禁弹窗的关闭按钮就是直接退出游戏，一旦被弹就再也开不动了，" +
        "因此本功能必须在进游戏前就处于开启状态。",
        defaultEnabled: true,
        side: FeatureSide.Both,
        Tags = FeatureTag.SysRoom | FeatureTag.SysHost,
        Author = "梦初雪")]
    public sealed class BanBypassFeature
    {
        [Config("无视自己的封禁：不弹封禁弹窗、不强制踢回大厅、跳过票据校验（名单型 + 票据型均免疫）。默认开启：弹窗一旦弹出就只能退出游戏，必须提前开。")]
        public static bool IgnoreSelfBan = true;

        [Config("公开自己的房间：进房检查不拒绝名单封禁玩家（ErrorSteamBanned 放行），列表不隐藏被封房主的房间。默认开启。")]
        public static bool HostAllowBanned = true;
    }
}
