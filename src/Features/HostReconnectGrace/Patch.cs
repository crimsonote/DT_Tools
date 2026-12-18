using DT_Tools.Core;
using DT_Tools.Game;
using HarmonyLib;

namespace DT_Tools.Features.HostReconnectGrace
{
    /// <summary>
    /// 接管 <c>NetworkManager.HandleLocalNetworkDisconnect</c> 的房主分支。
    /// </summary>
    /// <remarks>
    /// 以下任一成立即放行原方法：功能关闭、本次是超时回放、不是房主、不在房间内、
    /// 宽限秒数为 0、已在宽限中。只有房主且未在宽限时才返回 false，改由
    /// <see cref="HostReconnectGraceLogic"/> 起协程等待 Steam 重连。
    /// 目标方法为 public 无参（0.1.18c NetworkManager，已核对）。
    /// </remarks>
    [HarmonyPatch(typeof(NetworkManager), nameof(NetworkManager.HandleLocalNetworkDisconnect))]
    internal static class HostReconnectGracePatch
    {
        [HarmonyPrefix]
        private static bool Prefix(NetworkManager __instance)
        {
            if (!Engine.Enabled<HostReconnectGraceFeature>())
                return true;
            if (HostReconnectGraceLogic.SkipOnce)
                return true;
            if (!HostGuard.IsHost)
                return true;
            if (__instance == null || __instance.GameServer == null)
                return true;
            if (HostReconnectGraceFeature.GraceSeconds <= 0)
                return true;
            if (HostReconnectGraceLogic.Running)
                return true;

            try
            {
                HostReconnectGraceLogic.Begin(__instance);
                return false;
            }
            catch (global::System.Exception ex)
            {
                // 起协程失败不能让房间失去保护：退回原版立即散房
                Log.Warn<HostReconnectGraceFeature>(ex, "房主宽限启动失败，回退原版");
                return true;
            }
        }
    }
}
