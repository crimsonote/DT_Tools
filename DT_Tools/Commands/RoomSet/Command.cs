using System;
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

        public string Name => "room_set";
        public string[] Aliases => new[] { "set_room", "房间设置", "改房间", "rs" };
        public string Usage => "room_set [name|code|visibility|mic|lang|region|state|members] [值]";
        public string Description => "查看或修改当前房间对外参数（房间名、房间码、公开状态、麦克风图标、语言、地区、状态、显示人数）。仅房主可用；无参数时列出当前值。";
        public string Author => "crimsonote";
        public FeatureTag Tags => FeatureTag.SysRoom | FeatureTag.SysHost;

        public bool RequireHost => true;

        public CommandResult Execute(CommandContext ctx)
        {
            if (ctx.Args.Length == 0)
                return Preview(ctx);

            string key = NormalizeKey(ctx.Args[0]);
            if (key == null)
            {
                ctx.Reply($"未知子键「{ctx.Args[0]}」。\n{UsageText()}");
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
        /// 归一化子键名（大小写不敏感）。
        /// </summary>
        /// <param name="raw">用户输入的子键。</param>
        /// <returns>白名单内的子键名；不在白名单时为 null。</returns>
        private static string NormalizeKey(string raw)
        {
            string key = raw?.Trim().ToLowerInvariant();
            return key != null && Array.IndexOf(Keys, key) >= 0 ? key : null;
        }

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

        /// <summary>
        /// 构造用法提示。
        /// </summary>
        /// <returns>多行中文用法说明。</returns>
        private static string UsageText()
            => "用法:\n" +
               "  room_set                              预览当前房间参数\n" +
               "  room_set name <房间名>                改房间名（可含空格）\n" +
               "  room_set code <码> | code random      改房间码（旧码立即失效）\n" +
               "  room_set visibility public|private    改公开状态（接受 公开/私密）\n" +
               "  room_set mic on|off                   改列表麦克风图标（接受 开/关）\n" +
               "  room_set lang <语言> | lang any       改语言（原版 22 项之一）\n" +
               "  room_set region <地区>                KR/JP/CN/HMT/AsiaPacific/America/Europe\n" +
               "  room_set state lobby|ingame           改状态（接受 等待/进行中）\n" +
               "  room_set members <n>                  改对外显示人数（1–16）";
    }
}