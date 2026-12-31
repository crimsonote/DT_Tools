// 作用：保留 AI 当前视野抓拍入口；0.2.6 光照迁移完成前明确报告不可用。
using AiPlayer = Server.Game.Player;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// 0.2.6 删除了 PlayerLight，世界光照改由 RoomLights/WorldLighting 按观察者计算。
    /// 当前视野抓拍尚未迁移到新光照，不生成可能与真人视角不一致的照片；入口保留并返回失败。
    /// </summary>
    internal static class AiPhotoCapture
    {
        public static bool TryCapture(AiPlayer ai, out byte[] jpeg, out AiPoint pos, out int roomId, out string error)
        {
            jpeg = null;
            pos = null;
            roomId = 0;
            error = "0.2.6 光照与拍照迁移未完成，当前视野抓拍暂不可用";
            return false;
        }
    }
}
