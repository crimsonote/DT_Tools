using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.SpiritLink
{
    /// <summary>
    /// 生死共通：让死者与旁观者的聊天、画画对存活者可见（纯服务端）。
    /// </summary>
    /// <remarks>
    /// 原版服务端其实已经把普通聊天广播给全房（<c>S_CHAT_MESSAGE.IsDead = !sender.IsAlive</c>），
    /// 是**客户端** <c>VoiceManager.EnqueueNormalChat</c> 把死聊丢掉了；这里在服务端把
    /// <c>IsDead</c> 置为 false，使所有客户端（含未装本插件的）都按普通消息显示，不依赖
    /// 上游 <c>SpiritChannel</c> 的客户端补丁。
    /// <para>
    /// 画画不同：<c>HostPacketHandler.RelayDrawing</c> 对死者走 <c>Replicator.GhostsReal</c>，
    /// 只发幽灵；这里改为 <c>room.Broadcast</c> 全房。
    /// </para>
    /// </remarks>
    [PatchFeature(
        "生死共通：开启后死者/旁观者的聊天与画画对存活者可见（改服务端广播，不要求对方装插件）。",
        defaultEnabled: false,
        side: FeatureSide.Host,
        Tags = FeatureTag.GameGhost | FeatureTag.UiChat,
        Author = "crimsonote")]
    public sealed class SpiritLinkFeature
    {
        [Config("聊天共通：死者/旁观者的普通聊天按存活者消息广播（所有客户端可见）。")]
        public static bool RelayChat = true;

        [Config("聊天改走系统消息：死者消息改写成「[昵称]角色:正文」并以 PlayerId=0 转发（客户端查不到该 id，按系统发言显示，绕过 KnownDeadIds 过滤）。关闭则只抹 IsDead 标记。")]
        public static bool RelayChatAsSystem = true;

        [Config("画画共通：死者/旁观者的画改为广播给全房（存活者可见）。")]
        public static bool RelayDraw = true;
    }
}
