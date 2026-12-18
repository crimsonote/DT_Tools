using System.Text;

namespace DT_Tools.Commands.RoomSet
{
    /// <summary>
    /// /room_set 的输出格式化：房间参数预览文本、单键确认文案、JSON 结果 DTO。
    /// </summary>
    internal static class RoomSetFormat
    {
        /// <summary>
        /// 预览文本：当前房间全部可改参数 + 只读的版本行。
        /// </summary>
        /// <param name="s">从 Steam Lobby 读到的当前参数快照。</param>
        /// <returns>多行人类可读文本，供 <c>ctx.Reply</c> 输出。</returns>
        public static string Reply(RoomSetSnapshot s)
        {
            var text = new StringBuilder();
            text.AppendLine("━━━ 房间参数 ━━━");
            text.AppendLine($"  房间名:    {Or(s.Name, "（空）")}");
            text.AppendLine($"  房间码:    {Or(s.Code, "（空）")}");
            text.AppendLine($"  对外可见:  {VisibilityText(s.Visibility)}");
            text.AppendLine($"  麦克风:    {MicText(s.Mic)}");
            text.AppendLine($"  语言:      {Or(s.Lang, "（空）")}");
            text.AppendLine($"  地区:      {Or(s.Region, "（空）")}");
            text.AppendLine($"  状态:      {StateText(s.State)}");
            text.AppendLine($"  显示人数:  {Or(s.MembersRaw, "（空）")} / {s.MaxUser}（Steam 成员 {s.SteamMembers} 人）");
            text.Append($"  房间版本:  {Or(s.RoomBuild, "（空）")}");
            text.Append($"\n  本机版本:  {Or(s.LocalBuild, "（空）")}");

            if (!string.IsNullOrEmpty(s.RoomBuild) &&
                !string.IsNullOrEmpty(s.LocalBuild) &&
                s.RoomBuild != s.LocalBuild)
            {
                text.Append("\n  ⚠ 版本不一致：其他客户端按「房间版本」过滤，可能搜不到本房间。" +
                            "跨版本联机请让房主与本机填相同的 CompatBuildId（见「跨版本联机」配置）。");
            }

            return text.ToString();
        }

        /// <summary>
        /// 单键修改后的确认文案。
        /// </summary>
        /// <param name="key">子键名（name/code/visibility/mic/lang/region/state/members）。</param>
        /// <param name="value">写入后的规范化值。</param>
        /// <returns>含该字段边界说明的中文文本。</returns>
        public static string ReplyOne(string key, string value)
        {
            switch (key)
            {
                case "name":
                    return $"房间名已改为「{value}」。对方刷新房间列表后可见；房内其他玩家的 HUD 房间名不会跟着变。";
                case "code":
                    return $"房间码已改为 {value}。旧码立即失效；房内其他玩家本地的房间码仍是旧值，重进时要用新码。";
                case "visibility":
                    return value == "private"
                        ? "已设为「私密」：不再出现在公开房间列表，仍可凭房间码加入，Steam 邀请照常可用。"
                        : "已设为「公开」：对方刷新房间列表后即可看到。";
                case "mic":
                    return $"麦克风图标已设为「{(value == "on" ? "开" : "关")}」。这只改房间列表图标，不改变语音开关。";
                case "lang":
                    return $"房间语言已设为「{value}」。";
                case "region":
                    return $"房间地区已设为「{value}」。只影响列表显示与同区优先排序，不影响匹配。";
                case "state":
                    return value == "ingame"
                        ? "房间状态已设为「进行中」。从列表或房间码进入的玩家会先看到观战确认；开局时该值会被原版覆盖。"
                        : "房间状态已设为「等待中」。";
                case "members":
                    return $"对外显示人数已设为 {value}。只影响列表显示；下次有人进出房间时会被原版人数覆盖。";
                default:
                    return $"{key} 已写入: {value}";
            }
        }

        /// <summary>
        /// 机器通道结果：完整快照。
        /// </summary>
        /// <param name="s">当前参数快照。</param>
        /// <returns>匿名对象，经 Newtonsoft 序列化为 camelCase JSON。</returns>
        public static object Result(RoomSetSnapshot s)
            => new
            {
                name = s.Name,
                code = s.Code,
                visibility = s.Visibility,
                mic = s.Mic,
                lang = s.Lang,
                region = s.Region,
                state = s.State,
                members = s.MembersRaw,
                max = s.MaxUser,
                steamMembers = s.SteamMembers,
                build = s.RoomBuild,
                localBuild = s.LocalBuild,
            };

        /// <summary>
        /// 机器通道结果：单键修改。
        /// </summary>
        /// <param name="key">被修改的子键。</param>
        /// <param name="value">写入后的规范化值。</param>
        /// <param name="build">房间当前的 build（只读，随结果回带便于诊断）。</param>
        /// <param name="localBuild">本机生效的 build。</param>
        /// <returns>匿名对象，经 Newtonsoft 序列化为 camelCase JSON。</returns>
        public static object ResultOne(string key, string value, string build, string localBuild)
            => new
            {
                key,
                value,
                build,
                localBuild,
            };

        private static string Or(string value, string fallback)
            => string.IsNullOrEmpty(value) ? fallback : value;

        private static string VisibilityText(string value)
            => value == "private" ? "私密（列表不显示，仍可凭码加入）" : "公开";

        private static string MicText(string value)
            => value == "on" ? "开（仅列表图标）" : "关（仅列表图标）";

        private static string StateText(string value)
            => value == "ingame" ? "进行中" : "等待中";
    }
}