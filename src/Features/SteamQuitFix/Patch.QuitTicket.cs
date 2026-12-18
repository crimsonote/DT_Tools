// 作用：在 Steam 关停前取消 WebAPI 票据并兜底关停后的取消异常；不处理其他 Steam 状态。
using System;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.SteamQuitFix
{
    [HarmonyPatch(typeof(SteamManager), nameof(SteamManager.OnApplicationQuit))]
    internal static class SteamQuitTicketCancelPatch
    {
        // 本体在此之后才调用 SteamAPI.Shutdown，是唯一能安全取消票据的时机。
        private static void Prefix(SteamManager __instance)
        {
            if (!Engine.Enabled<SteamQuitFixFeature>())
                return;
            try
            {
                __instance.CancelAuthTicket();
            }
            catch (Exception ex)
            {
                Log.Warn<SteamQuitFixFeature>(ex, "退出前取消 WebAPI 票据失败");
            }
        }
    }

    [HarmonyPatch(typeof(SteamManager), nameof(SteamManager.CancelAuthTicket))]
    internal static class SteamQuitTicketGuardPatch
    {
        private static Exception Finalizer(Exception __exception)
        {
            if (!Engine.Enabled<SteamQuitFixFeature>() || !(__exception is InvalidOperationException))
                return __exception;
            Log.Debug<SteamQuitFixFeature>("Steam 已关停，忽略关停后的票据取消异常");
            return null;
        }
    }
}
