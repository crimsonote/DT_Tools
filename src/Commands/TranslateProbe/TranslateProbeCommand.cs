// 作用：实现 translate_probe 调试命令；不负责命令注册与聊天翻译本身。
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using DT_Tools.Core;
using DT_Tools.Core.Attributes;
using DT_Tools.Features.ChatTranslateServer;
using DT_Tools.Game;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Commands.TranslateProbe
{
    /// <summary>
    /// 调试命令：分别指定收件人与发送者，按需临时写入两者的语言后反射调用服务端
    /// <c>HostPacketHandler.RelayNormalChat</c>，最后恢复被改动的条目。
    /// </summary>
    /// <remarks>
    /// 面向没有真玩家的单人/假人房。收件人 <c>all</c> 覆盖所有有 Session 的玩家，
    /// 与 <c>/say all</c> 的普通聊天语义一致。语言参数为 <c>-</c>/<c>auto</c> 或无效值时
    /// 不写共享表，直接沿用该玩家当前解析语言（<see cref="LanguageRegistry.GetOrDefault"/>）。
    /// RelayNormalChat 本身不检查 <c>IsDummy</c>（只有 Handle_C_CHAT_MESSAGE 检查）。
    /// </remarks>
    internal sealed class TranslateProbeCommand : ICommand, IConditionalCommand
    {
        private const string LogTag = "cmd:translate_probe";
        private const string DefaultText = "hello";

        public string Name => "translate_probe";

        public string[] Aliases => new[] { "trp" };

        public string Usage =>
            "translate_probe <收件人id|all> <收件人语言|-> <发送者id|-> <发送者语言|-> [文本]";

        public string Description =>
            "调试：分别指定收件人与发送者，按需临时设置双方语言并触发一次服务端普通聊天转发，然后恢复。语言写 -/auto 或无效值时沿用当前语言。";

        public string Author => "花语";

        public FeatureTag Tags => FeatureTag.SysDebug | FeatureTag.UiChat;

        public bool RequireHost => true;

        public bool IsAvailable => ChatTranslateServerFeature.EnableTranslateProbe;

        public CommandResult Execute(CommandContext ctx)
        {
            if (ctx.Args.Length < 4)
            {
                ctx.Reply($"用法：{Usage}");
                return CommandResult.Fail("invalid args");
            }

            Server.Game.GameRoom room = Server.Game.GameRoom.Instance;
            if (room?.Players == null)
            {
                ctx.Warn("当前不在房间中（GameRoom 未初始化）。");
                return CommandResult.Fail("room not ready");
            }

            LanguageCodes.Info recipientLanguage = ParseLanguage(ctx.Args[1]);
            LanguageCodes.Info senderLanguage = ParseLanguage(ctx.Args[3]);
            var notes = new List<string>();
            if (recipientLanguage == null && !IsPlaceholder(ctx.Args[1]))
                notes.Add($"收件人语言「{ctx.Args[1]}」无效，已回退为沿用当前语言。");
            if (senderLanguage == null && !IsPlaceholder(ctx.Args[3]))
                notes.Add($"发送者语言「{ctx.Args[3]}」无效，已回退为沿用当前语言。");

            bool allRecipients = string.Equals(ctx.Args[0], "all", StringComparison.OrdinalIgnoreCase);
            var recipients = new List<Server.Game.Player>();
            if (allRecipients)
            {
                recipients.AddRange(room.Players.Where(p => p?.PublicInfo != null && p.Session != null));
                if (recipients.Count == 0)
                {
                    ctx.Warn("没有带 Session 的玩家可作为收件人。");
                    return CommandResult.Fail("recipient not found");
                }
            }
            else
            {
                if (!TryParseId(ctx.Args[0], out int recipientId))
                {
                    ctx.Warn($"收件人 id 不是整数：{ctx.Args[0]}");
                    return CommandResult.Fail("invalid recipient id");
                }
                Server.Game.Player one = PlayerQuery.FindById(room, recipientId);
                if (one == null)
                {
                    ctx.Warn($"未找到收件人：#{recipientId}");
                    return CommandResult.Fail("recipient not found");
                }
                recipients.Add(one);
            }

            bool senderAuto = string.Equals(ctx.Args[2], "-", StringComparison.Ordinal);
            Server.Game.Player sender;
            if (senderAuto)
            {
                sender = room.Players.FirstOrDefault(
                    p => p?.PublicInfo != null
                         && p.Session != null
                         && !recipients.Any(r => r.PublicInfo.PlayerId == p.PublicInfo.PlayerId));
                if (sender == null)
                    sender = recipients[0];
            }
            else
            {
                if (!TryParseId(ctx.Args[2], out int senderId))
                {
                    ctx.Warn($"发送者 id 不是整数：{ctx.Args[2]}");
                    return CommandResult.Fail("invalid sender id");
                }
                sender = PlayerQuery.FindById(room, senderId);
                if (sender == null)
                {
                    ctx.Warn($"未找到发送者：#{senderId}");
                    return CommandResult.Fail("sender not found");
                }
            }

            int senderPid = sender.PublicInfo.PlayerId;
            string text = ctx.Args.Length > 4 ? string.Join(" ", ctx.Args.Skip(4)) : DefaultText;
            if (string.IsNullOrWhiteSpace(text))
                text = DefaultText;

            MethodInfo relay = AccessTools.Method(typeof(Server.Game.HostPacketHandler), "RelayNormalChat");
            if (relay == null)
            {
                ctx.Warn("未找到 HostPacketHandler.RelayNormalChat。");
                return CommandResult.Fail("relay method missing");
            }

            // 当前解析语言必须在任何临时写入之前取，否则同一 id 会读到刚写入的值。
            var involved = new HashSet<int>(recipients.Select(r => r.PublicInfo.PlayerId)) { senderPid };
            var current = new Dictionary<int, string>();
            foreach (int id in involved)
                current[id] = LanguageRegistry.GetOrDefault(id);

            // 只有有效语言才写入；发送者最后写，同一 id 时以发送者为准。
            var writes = new Dictionary<int, string>();
            if (recipientLanguage != null)
            {
                foreach (Server.Game.Player recipient in recipients)
                    writes[recipient.PublicInfo.PlayerId] = recipientLanguage.Code;
            }
            if (senderLanguage != null)
                writes[senderPid] = senderLanguage.Code;

            var originals = new Dictionary<int, string>();
            foreach (int id in writes.Keys)
                Remember(originals, id);

            var applied = new Dictionary<int, string>();
            var restored = new Dictionary<int, bool>();
            string callError = null;

            try
            {
                foreach (KeyValuePair<int, string> pair in writes)
                    LanguageRegistry.Set(pair.Key, pair.Value, LanguageHub.SourceAuto);
                foreach (int id in writes.Keys)
                    applied[id] = LanguageHub.Get(id);

                relay.Invoke(null, new object[] { room, sender, text });
            }
            catch (TargetInvocationException ex)
            {
                callError = ex.InnerException?.Message ?? ex.Message;
            }
            catch (Exception ex)
            {
                callError = ex.Message;
            }
            finally
            {
                foreach (KeyValuePair<int, string> pair in originals)
                    restored[pair.Key] = Restore(pair.Key, pair.Value);
            }

            bool stateAllows = room.State == EGameState.Lobby || room.State == EGameState.PickCharacter
                || room.State == EGameState.Trial || room.State == EGameState.TotalResult;

            string Effective(int id)
            {
                if (writes.ContainsKey(id)
                    && applied.TryGetValue(id, out string written)
                    && !string.IsNullOrEmpty(written))
                    return written;
                return current.TryGetValue(id, out string now) ? now : null;
            }

            string Status(int id, bool roleWrote)
            {
                if (!writes.ContainsKey(id))
                    return "沿用当前语言";
                if (!applied.TryGetValue(id, out string written) || string.IsNullOrEmpty(written))
                    return "沿用当前语言（临时写入未生效）";
                return roleWrote ? "临时设置" : "临时设置（由另一项写入）";
            }

            bool RestoredOk(int id)
                => !originals.ContainsKey(id) || (restored.TryGetValue(id, out bool ok) && ok);

            bool languagesDiffer = recipients.Any(r =>
                r.PublicInfo.PlayerId != senderPid
                && !string.Equals(Effective(r.PublicInfo.PlayerId), Effective(senderPid), StringComparison.OrdinalIgnoreCase));
            bool groupingExpected = stateAllows && recipients.Any(r =>
            {
                int id = r.PublicInfo.PlayerId;
                return id != senderPid
                       && r.Session != null
                       && !string.Equals(Effective(id), Effective(senderPid), StringComparison.OrdinalIgnoreCase);
            });

            string recipientText = string.Join("、", recipients.Select(r =>
            {
                int id = r.PublicInfo.PlayerId;
                return $"#{id} {r.Name}={Effective(id) ?? "（无）"}（{Status(id, recipientLanguage != null)}，恢复{(RestoredOk(id) ? "是" : "否")}）";
            }));

            bool senderRoleWrote = senderLanguage != null;
            bool senderRestored = RestoredOk(senderPid);
            string senderText =
                $"#{senderPid} {sender.Name}={Effective(senderPid) ?? "（无）"}（{Status(senderPid, senderRoleWrote)}，恢复{(senderRestored ? "是" : "否")}{(senderAuto ? "，自动选择" : "")}）";

            bool senderIsRecipient = recipients.Any(r => r.PublicInfo.PlayerId == senderPid);
            if (senderIsRecipient && writes.ContainsKey(senderPid))
                notes.Add("发送者与收件人为同一 id，语言以最后写入为准。");

            bool hasSessionRecipient = recipients.Any(r => r.PublicInfo.PlayerId != senderPid && r.Session != null);
            string summary =
                $"收件人：{recipientText}；发送者：{senderText}；" +
                $"文本长度：{text.Length}；" +
                $"分组条件：{(groupingExpected ? "满足" : "不满足")}（阶段{(stateAllows ? "允许" : "不允许")}、非发送者收件人会话{(hasSessionRecipient ? "存在" : "不存在")}、语言{(languagesDiffer ? "不同" : "相同")}）；" +
                "入队：异步执行，命令侧不可直接观测。" +
                (notes.Count > 0 ? $" 备注：{string.Join(" ", notes)}" : "");

            object data = new
            {
                recipients = recipients.Select(r =>
                {
                    int id = r.PublicInfo.PlayerId;
                    return new
                    {
                        id,
                        name = r.Name,
                        language = Effective(id),
                        mode = Status(id, recipientLanguage != null),
                        hasSession = r.Session != null,
                        restored = RestoredOk(id),
                    };
                }).ToArray(),
                sender = new
                {
                    id = senderPid,
                    name = sender.Name,
                    language = Effective(senderPid),
                    mode = Status(senderPid, senderRoleWrote),
                    auto = senderAuto,
                    restored = senderRestored,
                },
                textLength = text.Length,
                state = room.State.ToString(),
                stateAllows,
                languagesDiffer,
                groupingExpected,
                enqueueObserved = false,
                notes = notes.ToArray(),
            };

            if (callError != null)
            {
                ctx.Warn($"{summary} 调用 RelayNormalChat 失败：{callError}");
                return CommandResult.Fail("relay failed", data);
            }

            ctx.Reply(summary);
            return CommandResult.Success(data);
        }

        private static LanguageCodes.Info ParseLanguage(string text)
        {
            if (IsPlaceholder(text))
                return null;
            return LanguageCodes.Find(text);
        }

        private static bool IsPlaceholder(string text)
        {
            string value = (text ?? string.Empty).Trim();
            return string.Equals(value, "-", StringComparison.Ordinal)
                   || string.Equals(value, "auto", StringComparison.OrdinalIgnoreCase);
        }

        private static bool TryParseId(string raw, out int id)
        {
            string text = (raw ?? string.Empty).Trim();
            if (text.StartsWith("#", StringComparison.Ordinal))
                text = text.Substring(1);
            return int.TryParse(text, out id);
        }

        private static void Remember(Dictionary<int, string> originals, int playerId)
        {
            if (!originals.ContainsKey(playerId))
                originals[playerId] = LanguageHub.Get(playerId);
        }

        /// <summary>
        /// 恢复共享表条目：原来没有就移除，并按读回值确认；来源无法从 API 读回，统一按 Self 记录。
        /// </summary>
        private static bool Restore(int playerId, string original)
        {
            try
            {
                if (original == null)
                    LanguageRegistry.Remove(playerId);
                else
                    LanguageRegistry.Set(playerId, original, LanguageHub.SourceSelf);

                string now = LanguageHub.Get(playerId);
                return original == null
                    ? now == null
                    : string.Equals(now, original, StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception ex)
            {
                Log.Warn(LogTag, ex, $"恢复玩家 {playerId} 的语言失败");
                return false;
            }
        }
    }
}
