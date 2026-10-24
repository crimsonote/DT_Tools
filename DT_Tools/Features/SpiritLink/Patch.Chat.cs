using DT_Tools.Core;
using Google.Protobuf;
using HarmonyLib;
using Protocol;
using Server.Game;

namespace DT_Tools.Features.SpiritLink
{
    /// <summary>
    /// 聊天共通：所有出站的 <see cref="S_CHAT_MESSAGE"/> 去掉「死者」标记（0.1.21a HostPeerSession.cs）。
    /// </summary>
    /// <remarks>
    /// 挂在 <c>HostPeerSession.Send(IMessage)</c> 而不是 <c>GameRoom.Broadcast</c>：
    /// 前者覆盖**全房广播**与**点对点私聊**两条路（ClueDetail 的 <c>/say</c> 走
    /// <c>to.Session.Send</c>，不经过 <c>Broadcast</c>），一处改完两边都通。
    /// <para>
    /// 原版客户端 <c>VoiceManager.EnqueueNormalChat</c>（0.1.21a VoiceManager.cs:45073）
    /// 在本地存活时会丢弃 <c>IsDead=true</c> 的消息；抹掉标记后按普通消息入
    /// <c>_messageQueue</c>，所有客户端（含未装本插件的）都能看到。
    /// </para>
    /// </remarks>
    [HarmonyPatch(typeof(HostPeerSession), nameof(HostPeerSession.Send), new[] { typeof(IMessage) })]
    internal static class SpiritLinkChatPatch
    {
        [HarmonyPrefix]
        private static void Prefix(IMessage packet)
        {
            if (!Engine.Enabled<SpiritLinkFeature>() || !SpiritLinkFeature.RelayChat)
                return;

            if (packet is S_CHAT_MESSAGE message && message.IsDead)
                message.IsDead = false;
        }
    }
}
