// 作用：提供语言表的读取、回退与房间语言入口；不负责命令解析与界面显示。
using System;
using System.Collections.Generic;
using Steamworks;

namespace DT_Tools.Core
{
    /// <summary>
    /// 语言表门面：合并玩家登记、其它模组来源、房间语言与房主语言。
    /// </summary>
    /// <remarks>
    /// 回退顺序：玩家报名（含模组来源）→ 原版房间语言 → 房主本机语言 → 配置默认值。
    /// 房间语言是 Steam 大厅数据键 <c>lang</c>，值是显示名（如「简体中文」），需经 <see cref="LanguageCodes"/> 解析。
    /// 所有方法都不抛异常；失败时返回 null 或 false，由调用方决定怎么提示。
    /// </remarks>
    public static class LanguageRegistry
    {
        /// <summary>读取玩家登记的语言代码；未登记返回 null。</summary>
        public static string Get(int playerId)
            => LanguageHub.Get(playerId) ?? LanguageHub.ProviderFor(playerId);

        /// <summary>按回退顺序取玩家语言，保证返回一个可用代码。</summary>
        public static string GetOrDefault(int playerId)
        {
            string code = Get(playerId);
            if (!string.IsNullOrEmpty(code))
                return code;

            string room = RoomLanguage;
            if (!string.IsNullOrEmpty(room))
                return room;

            string host = HostLanguage;
            if (!string.IsNullOrEmpty(host))
                return host;

            return LanguageCodes.Normalize(LanguageOptions.DefaultLanguage) ?? "en";
        }

        /// <summary>房主本机语言；取不到返回 null。</summary>
        public static string HostLanguage
        {
            get
            {
                var info = LanguageCodes.FromELanguage(Managers.Language);
                return info?.Code;
            }
        }

        /// <summary>原版房间语言（已规范化）；不在大厅、值为 ANY 或无法识别时返回 null。</summary>
        public static string RoomLanguage
        {
            get
            {
                if (!LanguageOptions.UseRoomLanguage)
                    return null;

                try
                {
                    var lobby = Managers.Network?.Lobby;
                    if (lobby == null || lobby.LobbyId == CSteamID.Nil)
                        return null;

                    string raw = SteamMatchmaking.GetLobbyData(lobby.LobbyId, "lang") ?? "";
                    return string.Equals(raw, "ANY", StringComparison.OrdinalIgnoreCase)
                        ? null
                        : LanguageCodes.Normalize(raw);
                }
                catch (Exception ex)
                {
                    Log.Warn("Language", ex, "读取房间语言失败");
                    return null;
                }
            }
        }

        /// <summary>登记玩家语言；<paramref name="text"/> 无法识别时返回 false。</summary>
        public static bool Set(int playerId, string text, string source)
        {
            var info = LanguageCodes.Find(text);
            if (info == null)
                return false;

            LanguageHub.Set(playerId, info.Code, source);
            return true;
        }

        /// <summary>移除玩家条目。</summary>
        public static void Remove(int playerId) => LanguageHub.Remove(playerId);

        /// <summary>注册语言来源。</summary>
        public static void RegisterProvider(string modId, Func<int, string> provider)
            => LanguageHub.RegisterProvider(modId, provider);

        /// <summary>订阅语言变更。</summary>
        public static void Subscribe(Action<int, string> handler) => LanguageHub.Subscribe(handler);

        /// <summary>当前表的只读快照。</summary>
        public static IReadOnlyList<KeyValuePair<int, string>> Snapshot() => LanguageHub.Snapshot();

        /// <summary>命令去重。</summary>
        public static bool TryClaim(string token, string modId) => LanguageHub.TryClaim(token, modId);
    }
}
