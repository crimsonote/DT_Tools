using System;
using System.Linq;
using DT_Tools.Commands;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Commands.RoomSet
{
    /// <summary>
    /// /room_set — 查看或修改当前房间对外参数（房间列表里能看到的内容）。
    /// </summary>
    /// <remarks>
    /// 只改 Steam Lobby 元数据，不碰对局逻辑：
    /// name = 房间名（同时同步本机 HUD）、code = 房间码（旧码立即失效）、
    /// visibility = 是否出现在公开列表、mic = 列表麦克风图标（不控制语音）、
    /// lang / region = 列表文字与排序、state = 等待中/进行中、members = 对外显示人数。
    /// build 只读展示（改了会让未同步的客户端无法加入）。
    /// </remarks>
    internal sealed class RoomSetCommand : ICommand
    {
        /// <summary>
        /// 可用子键（顺序即用法提示顺序）。
        /// </summary>
        private static readonly string[] Keys =
        {
            "name", "code", "visibility", "mic", "lang", "region", "state", "members",
        };

        /// <summary>
        /// 中文子键别名（零记忆入口；「公开」留给值，避免与子键混淆）。
        /// </summary>
        private static readonly (string Alias, string Key)[] ChineseKeys =
        {
            ("名", "name"), ("名字", "name"), ("房间名", "name"),
            ("码", "code"), ("房间码", "code"),
            ("可见", "visibility"), ("可见性", "visibility"),
            ("麦", "mic"), ("麦克风", "mic"),
            ("语", "lang"), ("语言", "lang"),
            ("区", "region"), ("地区", "region"),
            ("态", "state"), ("状态", "state"),
            ("人", "members"), ("人数", "members"),
        };

        public string Name => "room_set";
        public string[] Aliases => new[] { "set_room", "房间设置", "改房间", "rs" };
        public string Usage => "room_set [子键] [值]（子键可写首字母；help 看全表）";
        public string Description => "查看或修改当前房间对外参数（房间名、房间码、公开状态、麦克风图标、语言、地区、状态、显示人数）。仅房主可用；无参数时列出当前值。子键可用首字母（mi/me 区分麦克风与人数）。";
        public string Author => "crimsonote";
        public FeatureTag Tags => FeatureTag.SysRoom | FeatureTag.SysHost;

        public bool RequireHost => true;

        public CommandResult Execute(CommandContext ctx)
        {
            if (ctx.Args.Length == 0)
                return Preview(ctx);

            if (IsHelp(ctx.Args[0]))
            {
                ctx.Reply(UsageText());
                return CommandResult.Success(new { help = true });
            }

            string key = NormalizeKey(ctx.Args[0], out bool ambiguous, out string hint);
            if (key == null)
            {
                ctx.Reply(ambiguous
                    ? $"子键「{ctx.Args[0]}」有歧义：{hint}。\n{UsageText()}"
                    : $"未知子键「{ctx.Args[0]}」。\n{UsageText()}");
                return CommandResult.Fail("usage");
            }

            if (ctx.Args.Length < 2)
            {
                ctx.Reply($"缺少值。\n{UsageText()}");
                return CommandResult.Fail("usage");
            }

            string rawValue = BuildValue(key, ctx, out bool tooManyArgs);
            if (tooManyArgs)
            {
                ctx.Reply($"「{key}」只接受一个值；含空格的值请用引号包起来。\n{UsageText()}");
                return CommandResult.Fail("usage");
            }

            if (!RoomSetLogic.TryApply(
                    key, rawValue, out string value, out string errCode, out string errText))
            {
                ctx.Reply(errText);
                return CommandResult.Fail(errCode, new { key });
            }

            // 回带 build，便于诊断跨版本加入问题
            RoomSetLogic.TryReadAll(out RoomSetSnapshot snapshot, out _, out _);
            ctx.Reply(RoomSetFormat.ReplyOne(key, value));
            return CommandResult.Success(
                RoomSetFormat.ResultOne(key, value, snapshot?.RoomBuild, snapshot?.LocalBuild));
        }

        /// <summary>
        /// 无参数：列出当前房间全部可改参数。
        /// </summary>
        /// <param name="ctx">命令上下文。</param>
        /// <returns>成功信封携带完整快照；不在房间时为 not in room。</returns>
        private static CommandResult Preview(CommandContext ctx)
        {
            if (!RoomSetLogic.TryReadAll(out RoomSetSnapshot snapshot, out string errCode, out string errText))
            {
                ctx.Reply(errText);
                return CommandResult.Fail(errCode);
            }

            ctx.Reply(RoomSetFormat.Reply(snapshot));
            return CommandResult.Success(RoomSetFormat.Result(snapshot));
        }

        /// <summary>
        /// 子键归一化：英文全名 → 中文别名 → 英文唯一前缀。
        /// </summary>
        /// <param name="raw">用户输入的子键。</param>
        /// <param name="ambiguous">前缀命中多个子键时为 true。</param>
        /// <param name="hint">歧义时给出候选（用 / 分隔）；无歧义时为 null。</param>
        /// <returns>白名单内的子键名；未知或歧义时为 null。</returns>
        private static string NormalizeKey(string raw, out bool ambiguous, out string hint)
        {
            ambiguous = false;
            hint = null;
            string text = raw?.Trim() ?? "";
            if (text.Length == 0)
                return null;

            string lower = text.ToLowerInvariant();
            if (Array.IndexOf(Keys, lower) >= 0)
                return lower;   // 英文全名仍原样可用

            foreach (var pair in ChineseKeys)
            {
                if (text == pair.Alias)
                    return pair.Key;
            }

            string[] matches = Keys.Where(k => k.StartsWith(lower, StringComparison.Ordinal)).ToArray();
            if (matches.Length == 1)
                return matches[0];
            if (matches.Length > 1)
            {
                ambiguous = true;
                hint = string.Join(" / ", matches);
                return null;
            }
            return null;
        }

        /// <summary>
        /// 是否为帮助请求（help / ? / -h / --help）。
        /// </summary>
        /// <param name="raw">用户输入的第一个参数。</param>
        /// <returns>命中帮助词时为 true。</returns>
        private static bool IsHelp(string raw)
        {
            string text = raw?.Trim().ToLowerInvariant();
            return text == "help" || text == "?" || text == "-h" || text == "--help";
        }

        /// <summary>
        /// 构造用法提示（精简表：每个子键一行，附最常用的值写法）。
        /// </summary>
        /// <returns>多行中文用法说明。</returns>
        private static string UsageText()
            => "用法:\n" +
               "  room_set                    预览当前房间参数\n" +
               "  room_set <子键> <值>        修改一项（子键可写首字母）\n" +
               "  room_set help               显示本说明\n" +
               "\n子键（首字母可用）:\n" +
               "  n  name       房间名       n 我的房间\n" +
               "  c  code       房间码       c ABCD / c 随机\n" +
               "  v  visibility 公开状态     v pub|pri（公开/私密）\n" +
               "  mi mic        列表麦克风   mi on|off（开/关）\n" +
               "  me members    显示人数     me 4 / me max\n" +
               "  l  lang       语言         l zh|en|ja…（any=任意）\n" +
               "  r  region     地区         r cn|jp|kr|hmt|ap|am|eu\n" +
               "  s  state      房间状态     s lobby|ingame（等待/进行中）\n" +
               "  m                          有歧义，请写 mi 或 me";

        /// <summary>
        /// 拼接子键的值。
        /// </summary>
        /// <remarks>
        /// 只有房间名允许空格（剩余参数全部拼回）；其余子键只接受一个值，
        /// 多余参数按用法错误处理，避免「mic on 其它」这类输入被静默吞掉。
        /// </remarks>
        /// <param name="key">已归一化的子键。</param>
        /// <param name="ctx">命令上下文。</param>
        /// <param name="tooManyArgs">多余参数时为 true。</param>
        /// <returns>子键的原始值。</returns>
        private static string BuildValue(string key, CommandContext ctx, out bool tooManyArgs)
        {
            tooManyArgs = false;
            if (key == "name")
                return string.Join(" ", ctx.Args, 1, ctx.Args.Length - 1);

            tooManyArgs = ctx.Args.Length > 2;
            return ctx.Args[1];
        }
    }
}