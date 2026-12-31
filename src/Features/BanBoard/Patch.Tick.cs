// 作用：为封神榜挂载每帧驱动补丁；不负责名单下载与 HTTP 接口。
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.BanBoard
{
    // 挂在官方 SteamBanGuard.Tick 的 Postfix 上：该方法由 Managers 每帧调用，
    // 即使官方 Tick 内部提前 return，Postfix 依然执行（由 BanBoardLogic 自行判断 Steam 就绪与节流）。
    [HarmonyPatch(typeof(SteamBanGuard), nameof(SteamBanGuard.Tick))]
    internal static class BanBoardTickPatch
    {
        private static void Postfix()
        {
            BanBoardLogic.Tick();
        }
    }
}
