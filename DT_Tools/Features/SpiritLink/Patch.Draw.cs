using DT_Tools.Core;
using Google.Protobuf;
using HarmonyLib;
using Server.Game;

namespace DT_Tools.Features.SpiritLink
{
    /// <summary>
    /// 画画共通：死者的笔画从「只发幽灵」改为全房广播（0.1.21a HostPacketHandler.cs:182828）。
    /// </summary>
    /// <remarks>
    /// 原版 <c>RelayDrawing</c>：<c>sender.IsAlive</c> 为假时走 <c>Replicator.GhostsReal</c>
    /// （只发 <c>Room.DeadPlayers</c>），存活者根本收不到死者的画。这里整替成
    /// <c>room.Broadcast</c>，与存活者画画走同一条路。
    /// <para>
    /// 只在 <c>room.IsMigrating</c> 时保持原版行为（迁移期间不广播）；其余直接接管。
    /// </para>
    /// </remarks>
    [HarmonyPatch(typeof(HostPacketHandler), "RelayDrawing", new[] { typeof(GameRoom), typeof(Server.Game.Player), typeof(IMessage) })]
    internal static class SpiritLinkDrawPatch
    {
        [HarmonyPrefix]
        private static bool Prefix(GameRoom room, Server.Game.Player sender, IMessage relay)
        {
            if (!Engine.Enabled<SpiritLinkFeature>() || !SpiritLinkFeature.RelayDraw)
                return true;

            if (room == null || sender == null || relay == null)
                return true;

            if (room.IsMigrating)
                return false;

            room.Broadcast(relay, sender.PublicInfo.PlayerId);
            return false;
        }
    }
}
