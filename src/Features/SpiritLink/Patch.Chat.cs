using System.Linq;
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
    /// <para>
    /// <see cref="SpiritLinkFeature.RelayChatAsSystem"/> 开启时改走「系统消息」形状：
    /// 文本前置 <c>[昵称]角色:</c>，并把 <c>PlayerId</c> 置 0。客户端
    /// <c>GetPlayerCache(0)</c> 查不到玩家 → 名字为空 → 只显示文字（与 DT_Tools 的
    /// <c>/say</c> 同一手法），同时 0 不在 <c>KnownDeadIds</c> 里，
    /// 因此不会再被本地死亡名单拦成死聊或丢弃。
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

            if (!(packet is S_CHAT_MESSAGE message) || !message.IsDead)
                return;

            if (SpiritLinkFeature.RelayChatAsSystem)
            {
                string prefix = BuildSpeakerPrefix(message.PlayerId);
                if (!string.IsNullOrEmpty(prefix))
                    message.Text = prefix + message.Text;

                // 0 不是任何真实玩家：客户端名字为空，且 KnownDeadIds 不含它。
                message.PlayerId = 0;
            }

            message.IsDead = false;
        }

        /// <summary>
        /// 按发送者 PlayerId 拼「[昵称]角色:」前缀。
        /// </summary>
        /// <remarks>
        /// 角色名走 <c>Managers.GetText(CharacterData.Name)</c> 反查翻译词表
        /// （0.1.21a Managers.cs:45651；<c>CharacterData.Name</c> 是词表键，如 Mio → 澪）。
        /// 与服务端 MatchStatsReporter 取 <c>CharacterDic</c> 的方式一致。
        /// 查不到玩家时返回 null，调用方只抹 IsDead。
        /// </remarks>
        /// <param name="playerId">原消息的发送者 PlayerId。</param>
        /// <returns>形如 <c>[雪]澪:</c> 的前缀；玩家不存在时为 null。</returns>
        private static string BuildSpeakerPrefix(int playerId)
        {
            var room = GameRoom.Instance;
            var player = room?.Players?.FirstOrDefault(p =>
                p?.PublicInfo != null && p.PublicInfo.PlayerId == playerId);
            if (player == null)
                return null;

            string role = null;
            if (Managers.Data != null &&
                Managers.Data.CharacterDic.TryGetValue(player.CharacterId, out var data) &&
                data != null && !string.IsNullOrEmpty(data.Name))
            {
                role = Managers.GetText(data.Name);
            }

            if (string.IsNullOrEmpty(role))
                role = "?";

            return $"[{player.Name}]{role}:";
        }
    }
}
