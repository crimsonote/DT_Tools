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
        /// <summary>
        /// 订阅 RoomName 配置项变更（订阅骨架在 Game/RoomLobbyData）。
        /// </summary>
        /// <remarks>
        /// 变更即尝试写入当前房间，WebUI 经 ConfigApi 改配置后无需额外特判即可生效。
        /// </remarks>
        public static void WireRoomNameChanged()
            => RoomLobbyData.WireChanged<CustomRoomNameFeature>(
                nameof(CustomRoomNameFeature.RoomName), reason => TryApplyRoomName(reason));

        /// <summary>
        /// 把配置中的房间名清洗后写入当前 Steam Lobby（需房主）。
        /// </summary>
        /// <param name="reason">触发原因，用于日志。</param>
        /// <returns>写入成功时为 true。</returns>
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

            // 0.1.18c 官方房间名链路：游戏内 HUD 房间名读 NetworkManager.RoomName
            //（SetRoomName：0.1.18c NetworkManager.cs:1121）。建房回调里原版会用输入框
            // 原名 SetRoomName，把本机显示盖回 UI 名；onSet 仅在房主写库后触发，
            // 落在原版回调之后（OnLobbyCreated 体末才 invoke 回调，Postfix 更晚），
            // 顺势把本机显示一并同步为自定义名。
            return RoomLobbyData.TryApplyLobbyData<CustomRoomNameFeature>(
                SteamLobbyManager.LOBBY_DATA_NAME_KEY, name, "房间名", reason,
                onSet: () => Managers.Network.SetRoomName(name));
        }
    }
}