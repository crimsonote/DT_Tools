using DT_Tools.Core;
using DummyClient;
using HarmonyLib;
using Steamworks;

namespace DT_Tools.Features.ForceRelay
{
    /// <summary>
    /// 在原版 ConfigureTransportSelection 之后覆盖为强制中继
    /// （0.1.18c DummyClient/SteamP2PTransport.cs:182）。
    /// </summary>
    /// <remarks>
    /// Init 每次进房会再调一次；OnPatched 时 Steam 可能未就绪，此处是主生效点。
    /// </remarks>
    [HarmonyPatch(typeof(SteamP2PTransport), "ConfigureTransportSelection")]
    internal static class ForceRelayConfigurePatch
    {
        [HarmonyPostfix]
        static void Postfix()
        {
            if (!Engine.Enabled<ForceRelayFeature>())
                return;
            try
            {
                ForceRelayFeature.ApplyForceRelay(log: true);
            }
            catch (global::System.Exception ex)
            {
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)), ex, "ConfigureTransportSelection 后强制中继失败");
            }
        }
    }

    /// <summary>
    /// 热切链路的每帧驱动：检查待接管的新连接是否已连上。
    /// </summary>
    /// <remarks>
    /// 挂在 <c>NetworkManager.Update</c>（0.1.18c :38641，public）；无待接管连接时立即返回。
    /// </remarks>
    [HarmonyPatch(typeof(NetworkManager), "Update")]
    internal static class ForceRelayTickPatch
    {
        [HarmonyPostfix]
        static void Postfix()
        {
            try
            {
                ForceRelayFeature.TickPending();
            }
            catch (global::System.Exception ex)
            {
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)), ex, "热切轮询失败");
            }
        }
    }

    /// <summary>
    /// 客户端发起热切时，忽略 host 旧连接关闭（等待新连接接管）。
    /// </summary>
    /// <remarks>
    /// 只拦 ClosedByPeer / ProblemDetectedLocally，条件收紧在 <see cref="ForceRelayFeature.ShouldIgnoreHostClosed"/>；
    /// 房主侧与普通关闭仍走原路径。
    /// </remarks>
    [HarmonyPatch(typeof(SteamP2PTransport), "OnConnectionStatusChanged")]
    internal static class ForceRelayHostCloseGuardPatch
    {
        [HarmonyPrefix]
        static bool Prefix(SteamNetConnectionStatusChangedCallback_t cb)
        {
            if (!Engine.Enabled<ForceRelayFeature>())
                return true;

            try
            {
                return !ForceRelayFeature.ShouldIgnoreHostClosed(cb);
            }
            catch (global::System.Exception ex)
            {
                Log.Warn(Engine.SectionOf(typeof(ForceRelayFeature)), ex, "热切关闭守卫失败，放行原处理");
                return true;
            }
        }
    }
}
