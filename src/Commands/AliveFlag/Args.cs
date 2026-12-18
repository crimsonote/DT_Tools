// 作用：解析 /set_alive 命令的目标与存活标记；不负责命令执行与注册。
using DT_Tools.Game;

namespace DT_Tools.Commands.AliveFlag
{
    internal sealed class AliveFlagArgs
    {
        public bool All { get; private set; }

        public int PlayerId { get; private set; }

        public bool Alive { get; private set; }

        public bool WithCorpse { get; private set; }

        public static bool TryParse(string[] raw, out AliveFlagArgs args, out string error)
        {
            args = new AliveFlagArgs();
            if (raw == null || raw.Length < 2)
            {
                error = "缺少参数";
                return false;
            }

            string target = raw[0];
            if (TargetSpec.IsAll(target))
            {
                args.All = true;
            }
            else if (TargetSpec.TryParseId(target, out int id))
            {
                args.PlayerId = id;
            }
            else
            {
                error = $"无效的目标: {target}（应为 all 或 #数字 / 纯数字）";
                return false;
            }

            if (TryParseFlag(raw[1], out bool alive))
            {
                args.Alive = alive;
            }
            else
            {
                error = $"无效的存活标记: {raw[1]}（应为 1/true 或 0/false）";
                return false;
            }

            if (raw.Length > 2)
            {
                string option = (raw[2] ?? string.Empty).Trim().ToLowerInvariant();
                switch (option)
                {
                    case "corpse":
                    case "body":
                    case "c":
                    case "尸体":
                        args.WithCorpse = true;
                        break;
                    default:
                        error = $"无效的附加参数: {raw[2]}（可选 corpse / body / 尸体）";
                        return false;
                }
            }

            if (raw.Length > 3)
            {
                error = "参数过多，最多三个：<all|#id> <0|1> [corpse]";
                return false;
            }

            error = null;
            return true;
        }

        private static bool TryParseFlag(string raw, out bool alive)
        {
            switch ((raw ?? string.Empty).Trim().ToLowerInvariant())
            {
                case "1":
                case "true":
                case "on":
                case "yes":
                    alive = true;
                    return true;
                case "0":
                case "false":
                case "off":
                case "no":
                    alive = false;
                    return true;
                default:
                    alive = false;
                    return false;
            }
        }
    }
}
