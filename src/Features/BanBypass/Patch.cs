// 作用：为封禁防护挂载补丁拦截（IsBanned 自检 / Check 票据校验 / IsListed 名单判定）；不负责配置声明。
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.BanBypass
{
    // IsBanned：官方 Tick 每帧用它决定是否弹窗 + 强制踢回大厅（UIManager 的 Esc 占用与
    // UI_LobbyScene 的弹窗守卫也读它）。Postfix 恒置 false 即可全链路解除，官方名单继续后台刷新。
    [HarmonyPatch(typeof(SteamBanGuard), nameof(SteamBanGuard.IsBanned), MethodType.Getter)]
    internal static class BanBypassIsBannedPatch
    {
        private static void Postfix(ref bool __result)
        {
            if (Engine.Enabled<BanBypassFeature>() && BanBypassFeature.IgnoreSelfBan)
                __result = false;
        }
    }

    // Check：进大厅时向 Steam 验证 Publisher Issued Ban（结果写入 _ticketBanned）。
    // 跳过后票据型封禁不再被本机记录；即使此前已记录，IsBanned 的 Postfix 仍会覆盖。
    [HarmonyPatch(typeof(SteamBanGuard), "Check")]
    internal static class BanBypassCheckPatch
    {
        private static bool Prefix()
            => !(Engine.Enabled<BanBypassFeature>() && BanBypassFeature.IgnoreSelfBan);
    }

    // IsListed：名单判定的唯一入口，原版与 MOD 的消费方共用——
    //   ① GameRoom.HandleEnterPlayer（房主拒绝被封者进房，ErrorSteamBanned）
    //   ② SteamLobbyManager.IsBlockedLobby / OnLobbyEnter（列表隐藏被封房主房间 / 加入后立即退房）
    //   ③ SteamBanGuard.IsBanned 内部（名单型自检）
    // Postfix 不够（原结果已被消费），用 Prefix 跳过原方法使其恒返回 false。
    // MOD 的 SpectatorJoin / LobbyMaxPlayers 复刻链同样调用 IsListed，自动一并放行。
    [HarmonyPatch(typeof(SteamBanGuard), nameof(SteamBanGuard.IsListed))]
    internal static class BanBypassIsListedPatch
    {
        private static bool Prefix()
            => !(Engine.Enabled<BanBypassFeature>() && BanBypassFeature.HostAllowBanned);
    }
}
