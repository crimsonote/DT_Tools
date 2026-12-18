using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.RoomVoice
{
    /// <summary>
    /// 房间语音热静音：房主端不转发任何 <c>S_VOICE</c> 包，所有人听不到语音，连接与游戏逻辑不受影响。
    /// </summary>
    /// <remarks>
    /// 语音复用游戏的 P2P 连接：<c>SteamVoiceCommsNetwork.SendToPeer</c>（0.1.18c :43463，internal）
    /// 是所有语音包的唯一发送收口，<c>S_VOICE</c> 经 <c>HostPeerSession.Send</c> 或
    /// <c>SteamP2PSession.SendVoice</c> 发出。
    /// 只有房主拦截有效（房主是语音 server，所有人的语音转发都经过它）；客户端上传不受影响。
    /// 拦截后房主上行里最大的一块（语音转发）归零，关掉配置立即恢复。
    /// </remarks>
    [PatchFeature(
        "房间语音热静音（房主侧）：不转发任何 S_VOICE 包，所有人听不到语音，连接与游戏不受影响。" +
        "用于上行带宽紧张时热关闭房间语音，关掉立即恢复。",
        defaultEnabled: false,
        side: FeatureSide.Host,
        Tags = FeatureTag.SysNetwork,
        Author = "crimsonote")]
    public sealed class RoomVoiceFeature
    {
        /// <summary>热静音房间语音。</summary>
        [Config("热静音房间语音：房主端丢弃所有语音转发（含房主自己的语音）。关掉立即恢复，不需要重连。")]
        public static bool Mute = false;
    }
}
