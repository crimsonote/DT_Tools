// 作用：实现 translate_probe 调试命令；不负责命令注册与聊天翻译本身。
using System;
using System.Linq;
using System.Reflection;
using DT_Tools.Core;
using DT_Tools.Core.Attributes;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Commands.TranslateProbe
{
    /// <summary>
    /// 调试命令：以收件人为中心，临时设置收件人与发送者的语言，反射调用服务端
    /// <c>HostPacketHandler.RelayNormalChat</c>，随后恢复两者。
    /// </summary>
    /// <remarks>
    /// 面向没有真玩家的单人/假人房。发送者自动选：优先收件人之外第一个有 Session 的玩家，
    /// 没有别人时用收件人自己。RelayNormalChat 本身不检查 <c>IsDummy</c>
    /// （只有 Handle_C_CHAT_MESSAGE 检查）。命令文本不做翻译，只作为被转发的聊天正文。
    /// </remarks>
    internal sealed class TranslateProbeCommand : ICommand, IConditionalCommand
    {
        private const string LogTag = "cmd:translate_probe";
        private const string DefaultText = "hello";

        public string Name => "translate_probe";

        public string[] Aliases => new[] { "trp" };

        public string Usage => "translate_probe <收件人id> <收件人语言> <发送者语言> [文本]";

        public string Description =>
            "调试：临时设置收件人与发送者的语言，触发一次服务端普通聊天转发并恢复。用于验证服务端翻译链路。";

        public string Author => "crimsonote";

        public FeatureTag Tags => FeatureTag.SysDebug | FeatureTag.UiChat;

        public bool RequireHost => true;

        public bool IsAvailable => DebugCommands.EnableTranslateProbe;

        public CommandResult Execute(CommandContext ctx)
        {
            if (ctx.Args.Length < 3)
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

            string rawId = ctx.Args[0].Trim();
            if (rawId.StartsWith("#", StringComparison.Ordinal))
                rawId = rawId.Substring(1);
            if (!int.TryParse(rawId, out int recipientId))
            {
                ctx.Warn($"收件人 id 不是整数：{ctx.Args[0]}");
                return CommandResult.Fail("invalid recipient id");
            }

            Server.Game.Player recipient = room.Players.FirstOrDefault(
                p => p?.PublicInfo != null && p.PublicInfo.PlayerId == recipientId);
            if (recipient == null)
            {
                ctx.Warn($"未找到收件人：#{recipientId}");
                return CommandResult.Fail("recipient not found");
            }

            LanguageCodes.Info recipientLanguage = LanguageCodes.Find(ctx.Args[1]);
            LanguageCodes.Info senderLanguage = LanguageCodes.Find(ctx.Args[2]);
            if (recipientLanguage == null || senderLanguage == null)
            {
                string bad = recipientLanguage == null ? ctx.Args[1] : ctx.Args[2];
                ctx.Warn($"不支持的语言：{bad}");
                return CommandResult.Fail("unknown language");
            }

            // 发送者：优先收件人之外第一个有 Session 的玩家；没有别人时用收件人自己。
            Server.Game.Player sender = room.Players.FirstOrDefault(
                p => p?.PublicInfo != null && p.Session != null && p.PublicInfo.PlayerId != recipientId);
            bool selfSender = sender == null;
            if (selfSender)
                sender = recipient;
            int senderId = sender.PublicInfo.PlayerId;

            string text = ctx.Args.Length > 3 ? string.Join(" ", ctx.Args.Skip(3)) : DefaultText;
            if (string.IsNullOrWhiteSpace(text))
                text = DefaultText;

            MethodInfo relay = AccessTools.Method(typeof(Server.Game.HostPacketHandler), "RelayNormalChat");
            if (relay == null)
            {
                ctx.Warn("未找到 HostPacketHandler.RelayNormalChat。");
                return CommandResult.Fail("relay method missing");
            }

            string originalRecipient = LanguageHub.Get(recipientId);
            string originalSender = LanguageHub.Get(senderId);
            bool recipientRestored = false;
            bool senderRestored = false;
            string callError = null;

            try
            {
                LanguageRegistry.Set(recipientId, recipientLanguage.Code, LanguageHub.SourceAuto);
                // 发送者与收件人是同一人时，后一次写入覆盖前一次；回执会说明。
                LanguageRegistry.Set(senderId, senderLanguage.Code, LanguageHub.SourceAuto);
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
                recipientRestored = Restore(recipientId, originalRecipient);
                senderRestored = Restore(senderId, originalSender);
            }

            bool stateAllows = room.State == EGameState.Lobby || room.State == EGameState.PickCharacter
                || room.State == EGameState.Trial || room.State == EGameState.TotalResult;
            bool distinctPlayers = senderId != recipientId;
            bool languagesDiffer = !string.Equals(
                senderLanguage.Code, recipientLanguage.Code, StringComparison.OrdinalIgnoreCase);
            bool recipientHasSession = recipient.Session != null;
            bool groupingExpected = stateAllows && distinctPlayers && languagesDiffer && recipientHasSession;

            string summary =
                $"收件人：{recipient.Name}({recipientId})；" +
                $"发送者：{sender.Name}({senderId}){(selfSender ? "（没有其他玩家，使用收件人自己）" : "（自动选择）")}；" +
                $"临时语言：收件人 {recipientLanguage.Code}、发送者 {senderLanguage.Code}" +
                $"{(distinctPlayers ? "" : "（同一玩家，最终为发送者语言）")}；文本长度：{text.Length}；" +
                $"分组条件：{(groupingExpected ? "满足" : "不满足")}（阶段{(stateAllows ? "允许" : "不允许")}、玩家{(distinctPlayers ? "不同" : "相同")}、语言{(languagesDiffer ? "不同" : "相同")}、收件人会话{(recipientHasSession ? "存在" : "不存在")}）；" +
                $"入队：异步执行，命令侧不可直接观测；" +
                $"恢复：收件人{(recipientRestored ? "是" : "否")}、发送者{(senderRestored ? "是" : "否")}。";

            object data = new
            {
                recipientId,
                recipientName = recipient.Name,
                senderId,
                senderName = sender.Name,
                selfSender,
                recipientLanguage = recipientLanguage.Code,
                senderLanguage = senderLanguage.Code,
                length = text.Length,
                state = room.State.ToString(),
                stateAllows,
                distinctPlayers,
                languagesDiffer,
                recipientHasSession,
                groupingExpected,
                enqueueObserved = false,
                recipientRestored,
                senderRestored,
            };

            if (callError != null)
            {
                ctx.Warn($"{summary} 调用 RelayNormalChat 失败：{callError}");
                return CommandResult.Fail("relay failed", data);
            }

            ctx.Reply(summary);
            return CommandResult.Success(data);
        }

        /// <summary>
        /// 恢复共享表条目：原来没有就移除。来源无法从 API 读回，统一按 Self 记录。
        /// </summary>
        private static bool Restore(int playerId, string original)
        {
            try
            {
                if (original == null)
                    LanguageRegistry.Remove(playerId);
                else
                    LanguageRegistry.Set(playerId, original, LanguageHub.SourceSelf);
                return true;
            }
            catch (Exception ex)
            {
                Log.Warn(LogTag, ex, $"恢复玩家 {playerId} 的语言失败");
                return false;
            }
        }
    }
}
