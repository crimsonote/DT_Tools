// 作用：拦截房主聊天包实现 /lang 聊天入口；不负责功能声明与语言表存储。
using System;
using System.Linq;
using DT_Tools.Core;
using DT_Tools.Game;
using DummyClient;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Features.LanguageChat
{
    /// <summary>
    /// 拦截 <see cref="Server.Game.HostPacketHandler.Handle_C_CHAT_MESSAGE"/>，处理聊天里的 <c>/lang</c> 指令。
    /// </summary>
    /// <remarks>
    /// 发送者解析与反编译源码一致：<c>session as HostPeerSession</c> 后取 <c>Player</c>
    /// （0.1.21a Assembly-CSharp.decompiled.cs:177661）。
    /// 多个模组可能同时拦截同一条聊天，处理前经共享语言表认领；被其它模组认领时放行。
    /// </remarks>
    [HarmonyPatch(typeof(Server.Game.HostPacketHandler), nameof(Server.Game.HostPacketHandler.Handle_C_CHAT_MESSAGE))]
    internal static class LanguageChatPatch
    {
        private const string Command = "/lang";
        private const string ModId = "DT_Tools";

        /// <summary>
        /// 解析并执行聊天 <c>/lang</c> 指令。
        /// </summary>
        /// <param name="session">聊天包来源会话；反编译源码据此解析发送者。</param>
        /// <param name="packet">协议包；<c>Pkt</c> 不是 <see cref="C_CHAT_MESSAGE"/> 时放行。</param>
        /// <returns>true 放行原版聊天逻辑；false 吞掉这条聊天。</returns>
        private static bool Prefix(IPacketSink session, Packet packet)
        {
            if (!Engine.Enabled<LanguageChatFeature>())
                return true;

            try
            {
                if (!(packet?.Pkt is C_CHAT_MESSAGE chat) || string.IsNullOrWhiteSpace(chat.Text))
                    return true;

                string raw = chat.Text;
                string[] parts = raw.Trim().Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length == 0 || !string.Equals(parts[0], Command, StringComparison.OrdinalIgnoreCase))
                    return true;

                var hostSession = session as Server.Game.HostPeerSession;
                Server.Game.Player sender = hostSession?.Player;
                if (sender?.PublicInfo == null)
                {
                    Log.Warn<LanguageChatFeature>("/lang 聊天指令找不到发送者，已放行。");
                    return true;
                }

                int senderId = sender.PublicInfo.PlayerId;
                if (!LanguageRegistry.TryClaim($"{senderId}:{raw}", ModId))
                    return true;

                Handle(sender, parts.Skip(1).ToArray());
                return false;
            }
            catch (Exception ex)
            {
                Log.Warn<LanguageChatFeature>(ex, "/lang 聊天指令处理失败（放行原逻辑）");
                return true;
            }
        }

        /// <summary>
        /// 按子命令分发。
        /// </summary>
        /// <param name="sender">指令发送者。</param>
        /// <param name="args">去掉 <c>/lang</c> 后的参数；空数组表示无参。</param>
        private static void Handle(Server.Game.Player sender, string[] args)
        {
            if (args.Length == 0)
            {
                Show(sender);
                return;
            }

            string head = args[0];
            switch (head.ToLowerInvariant())
            {
                case "set":
                    SetOther(sender, args);
                    return;
                case "help":
                    Reply(sender,
                        "用法：/lang 查看；/lang <语言> 设置自己；/lang set <玩家> <语言>（房主）；/lang help。");
                    return;
                case "clear":
                case "list":
                case "room":
                case "reload":
                case "cd":
                case "hs":
                    Reply(sender, $"未知子命令：{head}。用法见 /lang help。");
                    return;
                default:
                    SetSelf(sender, head);
                    return;
            }
        }

        /// <summary>
        /// 无参：显示发送者语言与房间、房主语言。
        /// </summary>
        /// <param name="sender">指令发送者。</param>
        private static void Show(Server.Game.Player sender)
        {
            int id = sender.PublicInfo.PlayerId;
            Reply(
                sender,
                $"你的语言：{Describe(LanguageRegistry.GetOrDefault(id))}；房间语言：{Describe(LanguageRegistry.RoomLanguage)}；房主语言：{Describe(LanguageRegistry.HostLanguage)}。");
        }

        /// <summary>
        /// <c>/lang &lt;语言&gt;</c>：设置发送者自己的语言。
        /// </summary>
        /// <param name="sender">指令发送者。</param>
        /// <param name="text">语言代码、显示名或别名。</param>
        private static void SetSelf(Server.Game.Player sender, string text)
        {
            if (!LanguageOptions.AllowSelfSet)
            {
                Reply(sender, "当前配置不允许玩家设置自己的语言。");
                return;
            }

            int id = sender.PublicInfo.PlayerId;
            if (!LanguageRegistry.Set(id, text, LanguageHub.SourceSelf))
            {
                Reply(sender, $"不支持的语言：{text}。可用：{SupportedList()}");
                return;
            }

            Reply(sender, $"已把你的语言设为 {Describe(LanguageRegistry.Get(id))}。");
        }

        /// <summary>
        /// <c>/lang set &lt;玩家&gt; &lt;语言&gt;</c>：房主调整他人的语言。
        /// </summary>
        /// <param name="sender">指令发送者。</param>
        /// <param name="args">完整参数，至少 3 项。</param>
        private static void SetOther(Server.Game.Player sender, string[] args)
        {
            var room = Server.Game.GameRoom.Instance;
            bool senderIsHost = room?.Host != null
                                && room.Host.PublicInfo?.PlayerId == sender.PublicInfo.PlayerId;
            if (!LanguageOptions.AllowHostOverride || !senderIsHost)
            {
                Reply(sender, "只有房主可以调整他人的语言。");
                return;
            }

            if (args.Length < 3)
            {
                Reply(sender, "用法：/lang set <玩家> <语言>");
                return;
            }

            Server.Game.Player target = ResolvePlayer(args[1]);
            if (target?.PublicInfo == null)
            {
                Reply(sender, $"未找到玩家：{args[1]}");
                return;
            }

            int targetId = target.PublicInfo.PlayerId;
            if (!LanguageRegistry.Set(targetId, args[2], LanguageHub.SourceManual))
            {
                Reply(sender, $"不支持的语言：{args[2]}。可用：{SupportedList()}");
                return;
            }

            Reply(sender, $"已把玩家 {targetId}（{target.Name}）的语言设为 {Describe(LanguageRegistry.Get(targetId))}。");
        }

        /// <summary>
        /// 按玩家 id、完整名或名字片段查找。
        /// </summary>
        /// <param name="arg">玩家 id 或名字。</param>
        /// <returns>命中的玩家；找不到返回 null。</returns>
        private static Server.Game.Player ResolvePlayer(string arg)
        {
            var room = Server.Game.GameRoom.Instance;
            if (room?.Players == null || string.IsNullOrWhiteSpace(arg))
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

        /// <summary>
        /// 给发送者回一条普通聊天气泡。
        /// </summary>
        /// <param name="sender">收件玩家。</param>
        /// <param name="text">回包文本。</param>
        private static void Reply(Server.Game.Player sender, string text)
        {
            if (sender?.Session == null)
                return;

            // 聊天条目最多两行；WebUI 终端与 MCP 的完整文本不受此限制。
            sender.Session.Send(new S_CHAT_MESSAGE
            {
                Type = EChatType.NormalChat,
                Text = DT_Tools.Game.ChatText.Wrap(text),
                PlayerId = sender.PublicInfo.PlayerId,
                IsDead = false,
            });
        }

        /// <summary>
        /// 格式化语言代码用于显示。
        /// </summary>
        /// <param name="code">语言代码；null 或空表示未设置。</param>
        /// <returns>「代码（显示名）」；无法识别时原样返回代码。</returns>
        private static string Describe(string code)
        {
            if (string.IsNullOrEmpty(code))
                return "未设置";
            var info = LanguageCodes.Find(code);
            return info == null ? code : $"{info.Code}（{info.Display}）";
        }

        /// <summary>
        /// 列出支持的语言。
        /// </summary>
        /// <returns>以顿号分隔的「代码（显示名）」。</returns>
        private static string SupportedList()
            => string.Join("、", LanguageCodes.All.Select(x => $"{x.Code}（{x.Display}）"));
    }
}
