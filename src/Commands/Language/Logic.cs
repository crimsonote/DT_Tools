// 作用：解析 /lang 的子命令并读写语言表；不负责命令注册与聊天拦截。
using System;
using System.Linq;
using DT_Tools.Core;
using DT_Tools.Game;

namespace DT_Tools.Commands.Language
{
    /// <summary>
    /// <c>/lang</c> 的参数解析与执行，WebUI 命令与聊天入口共用。
    /// </summary>
    /// <remarks>
    /// 权限：设置自己任何人可用；<c>set/clear/list/room/reload</c> 只允许房主。
    /// 命令域由框架做房主门禁，聊天入口需自行判断，所以这里保留一次 <see cref="HostGuard.IsHost"/> 检查。
    /// </remarks>
    internal static class LanguageCommandLogic
    {
        /// <summary>执行一条 /lang 命令。</summary>
        public static CommandResult Run(CommandContext ctx)
        {
            string[] args = ctx.Args ?? Array.Empty<string>();
            try
            {
                if (args.Length == 0)
                    return ShowSelf(ctx);

                string head = args[0].Trim();
                switch (head.ToLowerInvariant())
                {
                    case "help":
                        return ShowHelp(ctx);
                    case "set":
                        return SetOther(ctx, args);
                    case "clear":
                        return ClearOther(ctx, args);
                    case "list":
                        return ListAll(ctx);
                    case "room":
                        return SetRoom(ctx, args);
                    case "reload":
                        return Reload(ctx);
                    default:
                        return SetSelf(ctx, head);
                }
            }
            catch (Exception ex)
            {
                Log.Warn("Language", ex, "/lang 执行失败");
                string text = $"执行失败：{ex.Message}";
                ctx.Warn(text);
                return CommandResult.Fail("failed", text);
            }
        }

        private static CommandResult ShowHelp(CommandContext ctx)
        {
            const string text =
                "用法：/lang 查看；/lang <语言> 设置自己；/lang set <玩家> <语言>；"
                + "/lang clear <玩家>；/lang list；/lang room <语言|any>；/lang reload。";
            ctx.Reply(text);
            return CommandResult.Success(new { mode = "help" });
        }

        private static CommandResult ShowSelf(CommandContext ctx)
        {
            int id = LocalId();
            string mine = id >= 0 ? LanguageRegistry.GetOrDefault(id) : null;
            string room = LanguageRegistry.RoomLanguage;
            string host = LanguageRegistry.HostLanguage;

            string text = $"本机语言：{Describe(mine)}；房间语言：{Describe(room)}；房主语言：{Describe(host)}。";
            ctx.Reply(text);
            return CommandResult.Success(new { mine, room, host });
        }

        private static CommandResult SetSelf(CommandContext ctx, string text)
        {
            if (!LanguageOptions.AllowSelfSet)
            {
                const string disabled = "当前配置不允许玩家设置自己的语言。";
                ctx.Warn(disabled);
                return CommandResult.Fail("self_set_disabled", disabled);
            }

            int id = LocalId();
            if (id < 0)
            {
                const string noSelf = "取不到本机玩家 id，无法设置。";
                ctx.Warn(noSelf);
                return CommandResult.Fail("no_local_player", noSelf);
            }

            if (!LanguageRegistry.Set(id, text, LanguageHub.SourceSelf))
            {
                string invalid = $"不支持的语言：{text}。可用：{SupportedList()}";
                ctx.Warn(invalid);
                return CommandResult.Fail("unsupported_language", invalid);
            }

            string ok = $"已把玩家 {id} 的语言设为 {Describe(LanguageRegistry.Get(id))}。";
            ctx.Reply(ok);
            return CommandResult.Success(new { playerId = id, lang = LanguageRegistry.Get(id) });
        }

        private static CommandResult SetOther(CommandContext ctx, string[] args)
        {
            if (!LanguageOptions.AllowHostOverride || !HostGuard.IsHost)
            {
                const string denied = "只有房主可以调整他人的语言。";
                ctx.Warn(denied);
                return CommandResult.Fail("host_only", denied);
            }

            if (args.Length < 3)
            {
                const string usage = "用法：/lang set <玩家> <语言>";
                ctx.Warn(usage);
                return CommandResult.Fail("missing_argument", usage);
            }

            Server.Game.Player target = ResolvePlayer(args[1]);
            if (target == null)
            {
                string miss = $"未找到玩家：{args[1]}";
                ctx.Warn(miss);
                return CommandResult.Fail("target_not_found", miss);
            }

            if (!LanguageRegistry.Set(target.PublicInfo.PlayerId, args[2], LanguageHub.SourceManual))
            {
                string invalid = $"不支持的语言：{args[2]}。可用：{SupportedList()}";
                ctx.Warn(invalid);
                return CommandResult.Fail("unsupported_language", invalid);
            }

            string ok = $"已把玩家 {target.PublicInfo.PlayerId}（{target.Name}）的语言设为 "
                        + $"{Describe(LanguageRegistry.Get(target.PublicInfo.PlayerId))}。";
            ctx.Reply(ok);
            return CommandResult.Success(new
            {
                playerId = target.PublicInfo.PlayerId,
                lang = LanguageRegistry.Get(target.PublicInfo.PlayerId),
            });
        }

        private static CommandResult ClearOther(CommandContext ctx, string[] args)
        {
            if (!LanguageOptions.AllowHostOverride || !HostGuard.IsHost)
            {
                const string denied = "只有房主可以清除他人的语言。";
                ctx.Warn(denied);
                return CommandResult.Fail("host_only", denied);
            }

            if (args.Length < 2)
            {
                const string usage = "用法：/lang clear <玩家>";
                ctx.Warn(usage);
                return CommandResult.Fail("missing_argument", usage);
            }

            Server.Game.Player target = ResolvePlayer(args[1]);
            if (target == null)
            {
                string miss = $"未找到玩家：{args[1]}";
                ctx.Warn(miss);
                return CommandResult.Fail("target_not_found", miss);
            }

            LanguageRegistry.Remove(target.PublicInfo.PlayerId);
            string ok = $"已清除玩家 {target.PublicInfo.PlayerId}（{target.Name}）的语言。";
            ctx.Reply(ok);
            return CommandResult.Success(new { playerId = target.PublicInfo.PlayerId });
        }

        private static CommandResult ListAll(CommandContext ctx)
        {
            var rows = LanguageRegistry.Snapshot();
            if (rows.Count == 0)
            {
                ctx.Reply("语言表为空。");
                return CommandResult.Success(Array.Empty<object>());
            }

            var data = rows
                .OrderBy(pair => pair.Key)
                .Select(pair => new { playerId = pair.Key, lang = pair.Value })
                .ToArray();
            ctx.Reply(string.Join("；", data.Select(x => $"{x.playerId}={Describe(x.lang)}")));
            return CommandResult.Success(data);
        }

        private static CommandResult SetRoom(CommandContext ctx, string[] args)
        {
            if (!HostGuard.IsHost)
            {
                const string denied = "只有房主可以修改房间语言。";
                ctx.Warn(denied);
                return CommandResult.Fail("host_only", denied);
            }

            if (args.Length < 2)
            {
                const string usage = "用法：/lang room <语言|any>";
                ctx.Warn(usage);
                return CommandResult.Fail("missing_argument", usage);
            }

            string raw = args[1].Trim();
            string value;
            if (string.Equals(raw, "any", StringComparison.OrdinalIgnoreCase))
            {
                value = "ANY";
            }
            else
            {
                var info = LanguageCodes.Find(raw);
                if (info == null)
                {
                    string invalid = $"不支持的语言：{raw}。可用：{SupportedList()}";
                    ctx.Warn(invalid);
                    return CommandResult.Fail("unsupported_language", invalid);
                }
                value = info.Display;
            }

            if (!RoomLobbyData.TryWrite(
                    "lang", value, "房间语言", "language command", "Language", null, out string error))
            {
                string fail = $"写入房间语言失败：{error}";
                ctx.Warn(fail);
                return CommandResult.Fail("write_failed", fail);
            }

            LanguageRegistry.Set(LocalId(), LanguageCodes.Normalize(value) ?? value, LanguageHub.SourceRoom);
            ctx.Reply($"房间语言已设为 {value}。");
            return CommandResult.Success(new { lang = value });
        }

        private static CommandResult Reload(CommandContext ctx)
        {
            string room = LanguageRegistry.RoomLanguage;
            ctx.Reply($"当前房间语言：{Describe(room)}。");
            return CommandResult.Success(new { room });
        }

        private static int LocalId()
        {
            var my = Managers.Player?.MyPlayer;
            return my?.PublicInfo?.PlayerId ?? -1;
        }

        private static Server.Game.Player ResolvePlayer(string arg)
        {
            var room = Server.Game.GameRoom.Instance;
            if (room == null || room.Players == null || string.IsNullOrWhiteSpace(arg))
                return null;

            string text = arg.Trim();
            if (int.TryParse(text, out int id))
                return room.Players.FirstOrDefault(p => p.PublicInfo.PlayerId == id);

            return room.Players.FirstOrDefault(
                       p => string.Equals(p.Name, text, StringComparison.OrdinalIgnoreCase))
                   ?? room.Players.FirstOrDefault(
                       p => !string.IsNullOrEmpty(p.Name)
                            && p.Name.IndexOf(text, StringComparison.OrdinalIgnoreCase) >= 0);
        }

        private static string Describe(string code)
        {
            if (string.IsNullOrEmpty(code))
                return "未设置";
            var info = LanguageCodes.Find(code);
            return info == null ? code : $"{info.Code}（{info.Display}）";
        }

        private static string SupportedList()
            => string.Join("、", LanguageCodes.All.Select(x => $"{x.Code}（{x.Display}）"));
    }
}
