// 作用：为自定义房间名挂载补丁拦截；不负责配置声明与状态存储。
using DT_Tools.Core;
using DT_Tools.Game;
using DummyClient;
using HarmonyLib;

namespace DT_Tools.Features.CustomRoomName
{
    [HarmonyPatch(typeof(SteamLobbyManager), nameof(SteamLobbyManager.CreateLobby))]
    internal static class CustomRoomNameCreateLobbyPatch
    {
        [HarmonyPriority(500)]
        private static void Prefix(ref string roomName)
        {
            if (!Engine.Enabled<CustomRoomNameFeature>())
                return;

            // 清洗链（trim→去富文本→trim→64 截断）唯一实现在 Game/RoomLobbyData
            string custom = RoomLobbyData.SanitizeRoomName(CustomRoomNameFeature.RoomName);
            if (string.IsNullOrEmpty(custom))
                return;

            roomName = custom;
            Log.Info<CustomRoomNameFeature>($"建房使用自定义名: {roomName}");
        }
    }
}