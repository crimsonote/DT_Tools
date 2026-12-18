using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.HostReconnectGrace
{
    /// <summary>
    /// 房主 Steam 断线宽限：房主分支不再立即散房，先等若干秒等 Steam 自行重连。
    /// </summary>
    /// <remarks>
    /// 原版 <c>NetworkManager.HandleLocalNetworkDisconnect</c> 对房主直接 Leave，只有客户端分支
    /// 才有 10 秒宽限。该方法在 0.1.18c 与 0.1.16b 同构（public 无参、三条字符串常量一致，
    /// 已用 Mono.Cecil 核对游戏程序集）。
    ///
    /// 客户端等得起：P2P 链路死等 60 秒、房主包静默 45 秒才判死。因此宽限上限取 40 秒，
    /// 避免客户端先退房。<c>_steamReconnectGracePending</c> 是原版防重入字段
    /// （0.1.18c NetworkManager，私有 bool）。
    /// </remarks>
    [PatchFeature(
        "房主 Steam 掉线宽限：房主本地 Steam 连接断开时先等若干秒等它重连，恢复则保住房间，超时才按原版散房回大厅。",
        defaultEnabled: true,
        side: FeatureSide.Host,
        Tags = FeatureTag.SysHost | FeatureTag.SysNetwork,
        Author = "crimsonote")]
    public sealed class HostReconnectGraceFeature
    {
        /// <summary>
        /// 房主 Steam 断线后等待重连的秒数；0 表示关闭，恢复原版立即散房。
        /// </summary>
        /// <remarks>
        /// 建议 10–20 秒。超过 40 秒时客户端会先按 45 秒静默判死退出，宽限失去意义。
        /// </remarks>
        [Config("房主 Steam 掉线后等待重连的秒数（0=关闭，恢复原版立即散房）。建议 10-20；不要超过 40，客户端 45 秒收不到房主包会先判死退房。", Min = 0, Max = 40)]
        public static int GraceSeconds = 15;
    }
}
