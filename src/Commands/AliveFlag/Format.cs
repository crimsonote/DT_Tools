// 作用：格式化 /set_alive 命令的回复文本；不负责命令执行与注册。
using System.Collections.Generic;
using System.Linq;
using System.Text;

namespace DT_Tools.Commands.AliveFlag
{
    internal static class AliveFlagFormat
    {
        public static string Reply(List<Server.Game.Player> targets, bool alive, bool withCorpse,
            List<Server.Game.Player> corpseTouched)
        {
            var sb = new StringBuilder();
            sb.AppendLine(alive ? "━━━ 已标记为存活 ━━━" : "━━━ 已标记为死亡 ━━━");

            foreach (var t in targets)
                sb.AppendLine($"  #{t.PublicInfo.PlayerId,-4} {t.Name}");

            sb.Append($"共 {targets.Count} 名");
            sb.Append(alive
                ? "；已回到存活名单，已重建客户端可见性。"
                : "；已脱离存活名单，已切为幽灵可见性。");

            if (withCorpse)
            {
                if (alive)
                    sb.Append(corpseTouched.Count > 0
                        ? $" 已清理 {corpseTouched.Count} 具尸体（含发现记录与庭审引用）。"
                        : " 这些目标本就没有尸体，无需清理。");
                else
                    sb.Append(corpseTouched.Count > 0
                        ? $" 已在死亡位置生成 {corpseTouched.Count} 具尸体。"
                        : " 这些目标已有尸体，未重复生成。");
            }
            else
            {
                sb.Append(" 尸体未处理（加 corpse 参数可一并处理）。");
            }
            return sb.ToString();
        }

        public static string CorpseOnly(bool alive, List<Server.Game.Player> targets,
            List<Server.Game.Player> corpseTouched)
        {
            string verb = alive ? "清理" : "生成";
            if (corpseTouched.Count == 0)
            {
                return alive
                    ? "存活状态无需变更；这些目标本就没有尸体，未清理任何东西。"
                    : "存活状态无需变更；这些目标已有尸体，未重复生成。";
            }

            var sb = new StringBuilder();
            sb.AppendLine($"━━━ 存活状态未变，已{verb}尸体 ━━━");
            foreach (var t in corpseTouched)
                sb.AppendLine($"  #{t.PublicInfo.PlayerId,-4} {t.Name}");
            sb.Append($"共 {verb} {corpseTouched.Count} 具（目标 {targets.Count} 名）。");
            return sb.ToString();
        }

        public static string Already(bool alive, string name, int playerId)
            => $"#{playerId} {name} 已经是{(alive ? "存活" : "死亡")}状态，无需变更。";

        public static object Result(bool alive, List<Server.Game.Player> targets, bool withCorpse,
            List<Server.Game.Player> corpseTouched)
            => new
            {
                alive,
                withCorpse,
                count = targets.Count,
                corpseCount = corpseTouched.Count,
                players = targets.Select(t => new
                {
                    pid = t.PublicInfo.PlayerId,
                    name = t.Name ?? string.Empty,
                }),
            };
    }
}
