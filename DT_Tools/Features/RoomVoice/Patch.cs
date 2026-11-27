using System;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.RoomVoice
{
    /// <summary>
    /// 在语音包发送收口丢弃转发，实现房间语音热静音。
    /// </summary>
    /// <remarks>
    /// 只拦 <c>SteamVoiceCommsNetwork.SendToPeer</c>（0.1.18c :43463）里「发给其他玩家」的转发；
    /// 本地回环（<c>peer.SteamId == 自己</c>）放行，避免影响房主本机的语音状态。
    /// 非房主放行——客户端上传自己的语音仍走这里，但客户端不是 server，拦了没有意义。
    /// </remarks>
    [HarmonyPatch(typeof(SteamVoiceCommsNetwork), "SendToPeer",
        new[] { typeof(SteamVoicePeer), typeof(ArraySegment<byte>), typeof(bool) })]
    internal static class RoomVoiceMutePatch
    {
        [HarmonyPrefix]
        private static bool Prefix(ref SteamVoicePeer peer)
        {
            if (!Engine.Enabled<RoomVoiceFeature>())
                return true;

            if (!RoomVoiceFeature.Mute)
                return true;

            if (Managers.Host == null || !Managers.Host.IsHost)
                return true;

            ulong self = Managers.Steam != null ? Managers.Steam.GetSteamID64() : 0UL;
            if (self != 0UL && peer.SteamId == self)
                return true;

            return false;
        }
    }
}
