using DT_Tools.Core;
using DT_Tools.Game;
using DummyClient;
using Steamworks;

namespace DT_Tools.Features.CustomRoomCode
{
    /// <summary>
    /// 房间码写入 Steam Lobby 的业务逻辑（配置热改与建房补丁共用；骨架见 Game/RoomLobbyData）。
    /// </summary>
    internal static class CustomRoomCodeLogic
    {
        /// <summary>
        /// 订阅 RoomCode 配置项变更（订阅骨架在 Game/RoomLobbyData）。
        /// </summary>
        /// <remarks>
        /// 变更即尝试写入当前房间，WebUI 改配置后无需额外特判即可生效。
        /// </remarks>
        public static void WireRoomCodeChanged()
            => RoomLobbyData.WireChanged<CustomRoomCodeFeature>(
                nameof(CustomRoomCodeFeature.RoomCode), reason => TryApplyRoomCode(reason));

        /// <summary>
        /// 把配置中的房间码清洗后写入当前 Steam Lobby 与本地显示（需房主）。
        /// </summary>
        /// <param name="reason">触发原因，用于日志。</param>
        /// <returns>写入成功时为 true。</returns>
        public static bool TryApplyRoomCode(string reason)
        {
            if (!Engine.Enabled<CustomRoomCodeFeature>())
                return false;

            // 清洗（trim→大写→仅 A–Z / 0–9→7 位）唯一实现在 Game/RoomLobbyData，
            // 命令域 /room_set 与建房前缀复用同一份，这里不要再写第二份
            string code = RoomLobbyData.SanitizeRoomCode(CustomRoomCodeFeature.RoomCode);
            if (string.IsNullOrEmpty(code))
            {
                Log.Info<CustomRoomCodeFeature>($"RoomCode 为空，未写入 Lobby（{reason}）");
                return false;
            }

            // 游戏内房间码 UI 显示的是内存值（0.1.18c UI_GameScene.cs)，写 Lobby 后同步本地显示
            return RoomLobbyData.TryApplyLobbyData<CustomRoomCodeFeature>(
                SteamLobbyManager.LOBBY_DATA_CODE_KEY, code, "房间码", reason,
                onSet: () => Managers.Network.SetInfo(code));   // public：0.1.18c NetworkManager.cs:1116
        }
    }
}