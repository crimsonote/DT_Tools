// 作用：实现自定义房间名的运行时逻辑；不负责补丁挂载与配置声明。
using DT_Tools.Core;
using DT_Tools.Game;
using DummyClient;
using Steamworks;

namespace DT_Tools.Features.CustomRoomName
{
    /// <summary>
    /// 房间名写入 Steam Lobby 的业务逻辑（配置热改与各补丁点共用；骨架见 Game/RoomLobbyData）。
    /// </summary>
    internal static class CustomRoomNameLogic
    {
        public static void WireRoomNameChanged()
            => RoomLobbyData.WireChanged<CustomRoomNameFeature>(
                nameof(CustomRoomNameFeature.RoomName), reason => TryApplyRoomName(reason));

        public static bool TryApplyRoomName(string reason)
        {
            if (!Engine.Enabled<CustomRoomNameFeature>())
                return false;

            // 清洗链（trim→去富文本→trim→64 截断）唯一实现在 Game/RoomLobbyData，
            // 命令域 /room_set 与建房前缀复用同一份，这里不要再写第二份
            string name = RoomLobbyData.SanitizeRoomName(CustomRoomNameFeature.RoomName);
            if (string.IsNullOrEmpty(name))
            {
                Log.Warn<CustomRoomNameFeature>("RoomName 为空，未写入 Lobby");
                return false;
            }

            return RoomLobbyData.TryApplyLobbyData<CustomRoomNameFeature>(
                SteamLobbyManager.LOBBY_DATA_NAME_KEY, name, "房间名", reason,
                onSet: () => Managers.Network.SetRoomName(name));
        }
    }
}