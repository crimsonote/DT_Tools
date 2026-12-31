// 作用：保留 AI 过去视抓拍入口；0.2.6 光照与时间线迁移完成前明确报告不可用。
using System.Collections.Generic;
using AiPlayer = Server.Game.Player;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// 0.2.6 重构了 TimelinePastView 并删除了 PlayerLight；旧过去视 staging 实现尚未迁移。
    /// 为避免生成不可信的历史画面，入口保留并返回失败。
    /// </summary>
    internal static class AiPastPhotoRenderer
    {
        public static bool TryCapture(AiPlayer ai, AiTimelineFrame frame, bool lost, IEnumerable<int> erasedFigures, bool forge,
            out byte[] jpeg, out AiPoint pos, out int roomId, out string error)
        {
            jpeg = null;
            pos = null;
            roomId = 0;
            error = "0.2.6 光照与时间线迁移未完成，过去视抓拍暂不可用";
            return false;
        }
    }
}
