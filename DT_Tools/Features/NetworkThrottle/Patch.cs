using DT_Tools.Core;
using Google.Protobuf;
using HarmonyLib;
using Server.Game;

namespace DT_Tools.Features.NetworkThrottle
{
    /// <summary>
    /// 移动包节流的唯一补丁点。
    /// </summary>
    /// <remarks>
    /// 挂 <c>Server.Game.HostPeerSession.Send(IMessage)</c>（0.1.18c :180903）——玩家移动广播的唯一收口，
    /// 只处理 <c>Protocol.S_MOVE</c>，其它包原样放行。
    /// Prefix 返回 <c>false</c> 表示本包已被丢弃或已改道不可靠发送。
    /// </remarks>
    [HarmonyPatch(typeof(HostPeerSession), nameof(HostPeerSession.Send), new[] { typeof(IMessage) })]
    internal static class NetworkThrottleSendPatch
    {
        [HarmonyPrefix]
        private static bool Prefix(HostPeerSession __instance, IMessage packet)
        {
            if (!Engine.Enabled<NetworkThrottleFeature>())
            {
                return true;
            }

            try
            {
                return NetworkThrottleLogic.Process(__instance, packet);
            }
            catch (global::System.Exception ex)
            {
                // 节流是纯优化，任何异常都不能影响原版发送。
                Log.Warn(Engine.SectionOf(typeof(NetworkThrottleFeature)), ex, "节流判定失败，放行原发送");
                return true;
            }
        }
    }
}
