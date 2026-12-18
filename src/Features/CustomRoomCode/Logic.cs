// 作用：实现自定义房间码的运行时逻辑；不负责补丁挂载与配置声明。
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

            return RoomLobbyData.TryApplyLobbyData<CustomRoomCodeFeature>(
                SteamLobbyManager.LOBBY_DATA_CODE_KEY, code, "房间码", reason,
                onSet: () => Managers.Network.SetInfo(code));
        }
    }
}