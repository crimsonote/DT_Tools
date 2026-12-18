using System;
using System.Collections.Generic;
using DT_Tools.Core;
using DT_Tools.Features.LobbyMaxPlayers;
using DT_Tools.Game;
using DummyClient;
using Steamworks;

namespace DT_Tools.Commands.RoomSet
{
    /// <summary>
    /// /room_set 业务：房间参数读取、子键校验与写入。
    /// </summary>
    /// <remarks>
    /// 只改 Steam Lobby 元数据（房间列表读的那些键），不碰对局逻辑。
    /// 写入统一走 <see cref="RoomLobbyData.TryWrite"/>（与 CustomRoomCode / CustomRoomName 同一实现），
    /// 房间名与房间码的清洗复用 <see cref="RoomLobbyData.SanitizeRoomName"/> / <see cref="RoomLobbyData.SanitizeRoomCode"/>。
    /// </remarks>
    internal static class RoomSetLogic
    {
        /// <summary>
        /// 日志 tag，与命令执行上下文一致（WebUI 控制台按会话过滤）。
        /// </summary>
        private const string Tag = "cmd:room_set";

        /// <summary>
        /// 对外显示人数的上限。
        /// </summary>
        /// <remarks>
        /// 取 Steam 大厅容器上限（原版常量 16），对外显示值不应超过容器容量。
        /// </remarks>
        private const int MaxDisplayMembers = 16;

        /// <summary>
        /// 原版房间语言白名单（0.1.18c UI_LobbyScene.ROOM_LANGUAGES；0.2.0 的 22 项逐字相同，已从其 .cctor 取真值核对）。
        /// </summary>
        internal static readonly string[] Languages =
        {
            "한국어", "English", "日本語", "简体中文", "繁體中文", "Русский", "Français", "Polski", "Deutsch", "ไทย",
            "Português", "Português (Brasil)", "Bahasa Indonesia", "Filipino", "Italiano", "Svenska", "Español",
            "Nederlands", "Türkçe", "Tiếng Việt", "Bahasa Melayu", "Dansk",
        };

        /// <summary>
        /// 语言短码（ISO 639 风格），降低 22 项全名的记忆成本。
        /// </summary>
        /// <remarks>
        /// 值与 <see cref="Languages"/> 逐字一致，播放时由 NormalizeLanguage 返回原版字符串；
        /// 大小写不敏感（zh-TW / ZH-TW 等价）。
        /// </remarks>
        private static readonly Dictionary<string, string> LanguageCodes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { "ko", "한국어" },
            { "en", "English" },
            { "ja", "日本語" },
            { "jp", "日本語" },
            { "zh", "简体中文" },
            { "zh-cn", "简体中文" },
            { "zh-tw", "繁體中文" },
            { "zh-hant", "繁體中文" },
            { "ru", "Русский" },
            { "fr", "Français" },
            { "pl", "Polski" },
            { "de", "Deutsch" },
            { "th", "ไทย" },
            { "pt", "Português" },
            { "pt-br", "Português (Brasil)" },
            { "id", "Bahasa Indonesia" },
            { "fil", "Filipino" },
            { "it", "Italiano" },
            { "sv", "Svenska" },
            { "es", "Español" },
            { "nl", "Nederlands" },
            { "tr", "Türkçe" },
            { "vi", "Tiếng Việt" },
            { "ms", "Bahasa Melayu" },
            { "da", "Dansk" },
        };

        /// <summary>
        /// 读取当前房间的全部可改参数。
        /// </summary>
        /// <param name="snapshot">读取结果；失败时为 null。</param>
        /// <param name="errCode">失败错误码（小写英文短词）；成功时为 null。</param>
        /// <param name="errText">失败中文提示；成功时为 null。</param>
        /// <returns>位于某个 Steam 大厅内时为 true。</returns>
        public static bool TryReadAll(out RoomSetSnapshot snapshot, out string errCode, out string errText)
        {
            snapshot = null;

            var lobby = Managers.Network?.Lobby;
            if (lobby == null || lobby.LobbyId == CSteamID.Nil)
            {
                errCode = "not in room";
                errText = "当前不在任何房间（还没有 Steam 大厅）。先 /create_room 或 /join。";
                return false;
            }

            string Read(string key) => SteamMatchmaking.GetLobbyData(lobby.LobbyId, key) ?? "";

            snapshot = new RoomSetSnapshot
            {
                Name = Read(SteamLobbyManager.LOBBY_DATA_NAME_KEY),
                Code = Read(SteamLobbyManager.LOBBY_DATA_CODE_KEY),
                Visibility = Read(SteamLobbyManager.LOBBY_DATA_VISIBILITY_KEY),
                Mic = Read(SteamLobbyManager.LOBBY_DATA_MIC_KEY),
                Lang = Read(SteamLobbyManager.LOBBY_DATA_LANG_KEY),
                Region = Read(SteamLobbyManager.LOBBY_DATA_REGION_KEY),
                State = Read(SteamLobbyManager.LOBBY_DATA_STATE_KEY),
                MembersRaw = Read(SteamLobbyManager.LOBBY_DATA_MEMBERS_KEY),
                MaxUser = Engine.Enabled<LobbyMaxPlayersFeature>()
                    ? LobbyMaxPlayersFeature.MaxMembers
                    : SteamLobbyManager.MaxMembers,
                SteamMembers = lobby.GetMembers().Count,
                RoomBuild = Read(SteamLobbyManager.LOBBY_DATA_BUILD_KEY),
                LocalBuild = SteamLobbyManager.GetMyBuildId(),
            };
            errCode = null;
            errText = null;
            return true;
        }

        /// <summary>
        /// 校验并写入一个子键。
        /// </summary>
        /// <remarks>
        /// 只有 Steam 大厅所有者（房主）能写 Lobby 元数据；框架门禁校验的是游戏主机身份，
        /// 主机迁移窗口内两者可能短暂不一致，故这里再判一次 <c>lobby.IsHost</c>。
        /// </remarks>
        /// <param name="key">子键名（name/code/visibility/mic/lang/region/state/members）。</param>
        /// <param name="rawValue">命令层给出的原始值（name 已按空格拼回）。</param>
        /// <param name="normalized">写入数据库的规范化值；失败时为 null。</param>
        /// <param name="errCode">失败错误码；成功时为 null。</param>
        /// <param name="errText">失败中文提示；成功时为 null。</param>
        /// <returns>写入成功时为 true。</returns>
        public static bool TryApply(
            string key, string rawValue, out string normalized, out string errCode, out string errText)
        {
            normalized = null;

            var lobby = Managers.Network?.Lobby;
            if (lobby == null || lobby.LobbyId == CSteamID.Nil)
            {
                errCode = "not in room";
                errText = "当前不在任何房间（还没有 Steam 大厅）。先 /create_room 或 /join。";
                return false;
            }

            // 只有 Steam 大厅所有者能改元数据；与框架门禁（游戏主机身份）互补，不算重复门禁
            if (!lobby.IsHost)
            {
                errCode = "host only";
                errText = "当前不是房主（只有 Steam 大厅所有者能改房间参数）。";
                return false;
            }

            switch (key)
            {
                case "name":
                {
                    string value = RoomLobbyData.SanitizeRoomName(rawValue);
                    if (value.Length == 0)
                    {
                        errCode = "invalid value";
                        errText = "房间名不能为空（去掉富文本标签后为空）。";
                        return false;
                    }
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_NAME_KEY, value, "房间名",
                        () => Managers.Network.SetRoomName(value), out errCode, out errText);
                }

                case "code":
                {
                    string value = IsRandomCode(rawValue)
                        ? Util.GenerateRandomRoomCode()
                        : RoomLobbyData.SanitizeRoomCode(rawValue);
                    if (value.Length == 0)
                    {
                        errCode = "invalid value";
                        errText = $"房间码只允许 A–Z 与 0–9，长度 1–{RoomLobbyData.RoomCodeMaxLength}。用「code random」生成随机码。";
                        return false;
                    }
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_CODE_KEY, value, "房间码",
                        () => Managers.Network.SetInfo(value), out errCode, out errText);
                }

                case "visibility":
                {
                    string value = NormalizeVisibility(rawValue);
                    if (value == null)
                    {
                        errCode = "invalid value";
                        errText = "对外可见性只接受 public/pub/p/公开 或 private/pri/私密（也接受 1/0、on/off）。";
                        return false;
                    }
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_VISIBILITY_KEY, value, "对外可见性",
                        null, out errCode, out errText);
                }

                case "mic":
                {
                    string value = NormalizeMic(rawValue);
                    if (value == null)
                    {
                        errCode = "invalid value";
                        errText = "麦克风只接受 on/开/1 或 off/关/0。";
                        return false;
                    }
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_MIC_KEY, value, "麦克风图标",
                        null, out errCode, out errText);
                }

                case "lang":
                {
                    string value = NormalizeLanguage(rawValue);
                    if (value == null)
                    {
                        errCode = "invalid value";
                        errText = "语言不在原版白名单内。可用短码 zh/zh-tw/en/ja/ko/ru/fr/de/es/pt…，或全名（any=任意）。可用值：" +
                                  string.Join(" / ", Languages) + " / any。";
                        return false;
                    }
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_LANG_KEY, value, "语言",
                        null, out errCode, out errText);
                }

                case "region":
                {
                    string value = NormalizeRegion(rawValue);
                    if (value == null)
                    {
                        errCode = "invalid value";
                        errText = "地区只接受 KR/JP/CN/HMT/AsiaPacific/America/Europe（短码 kr/jp/cn/hmt/ap/am/eu）。";
                        return false;
                    }
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_REGION_KEY, value, "地区",
                        null, out errCode, out errText);
                }

                case "state":
                {
                    string value = NormalizeState(rawValue);
                    if (value == null)
                    {
                        errCode = "invalid value";
                        errText = "状态只接受 lobby/wait/等待 或 ingame/play/进行中。";
                        return false;
                    }
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_STATE_KEY, value, "房间状态",
                        null, out errCode, out errText);
                }

                case "members":
                {
                    string text = (rawValue ?? "").Trim();
                    int count;
                    if (string.Equals(text, "max", StringComparison.OrdinalIgnoreCase) ||
                        text == "上限" || text == "满")
                    {
                        count = Engine.Enabled<LobbyMaxPlayersFeature>()
                            ? LobbyMaxPlayersFeature.MaxMembers
                            : SteamLobbyManager.MaxMembers;
                        count = Math.Min(count, MaxDisplayMembers);   // 对外显示不超 Steam 容器上限
                    }
                    else if (!int.TryParse(text, out count) ||
                             count < 1 || count > MaxDisplayMembers)
                    {
                        errCode = "invalid value";
                        errText = $"对外显示人数需要 1–{MaxDisplayMembers} 的整数（或 max）。";
                        return false;
                    }
                    string value = count.ToString();
                    normalized = value;
                    return Write(SteamLobbyManager.LOBBY_DATA_MEMBERS_KEY, value, "对外显示人数",
                        null, out errCode, out errText);
                }

                default:
                    errCode = "usage";
                    errText = "未知子键。可用：name(n) / code(c) / visibility(v) / mic(mi) / members(me) / lang(l) / region(r) / state(s)。";
                    return false;
            }
        }

        /// <summary>
        /// 写一个 Lobby 键并统一填充错误码。
        /// </summary>
        /// <param name="lobbyKey">Steam Lobby 数据键。</param>
        /// <param name="value">已规范化的值。</param>
        /// <param name="label">中文标签，用于日志。</param>
        /// <param name="onSet">写入后同步本地显示的动作，可为 null。</param>
        /// <param name="errCode">失败错误码；成功时为 null。</param>
        /// <param name="errText">失败中文提示；成功时为 null。</param>
        /// <returns>写入成功时为 true。</returns>
        private static bool Write(
            string lobbyKey, string value, string label, Action onSet,
            out string errCode, out string errText)
        {
            if (RoomLobbyData.TryWrite(lobbyKey, value, label, "命令", Tag, onSet, out string error))
            {
                errCode = null;
                errText = null;
                return true;
            }

            errCode = "lobby write failed";
            errText = $"写入{label}失败：{error}";
            return false;
        }

        /// <summary>
        /// 判断是否要求生成随机房间码。
        /// </summary>
        /// <param name="raw">用户输入的原始值。</param>
        /// <returns>输入为 random 或 随机 时为 true。</returns>
        private static bool IsRandomCode(string raw)
            => string.Equals(raw, "random", StringComparison.OrdinalIgnoreCase)
               || string.Equals(raw, "随机", StringComparison.Ordinal);

        /// <summary>
        /// 规范化对外可见性。
        /// </summary>
        /// <remarks>
        /// 接受 public/pub/p/公开/1/on 与 private/pri/pr/私/私密/0/off；on/off 与布尔数字是
        /// 为「一个值就能记住」准备的，语义与公开/私密一致。
        /// </remarks>
        /// <param name="raw">原始输入。</param>
        /// <returns>public 或 private；非法值为 null。</returns>
        private static string NormalizeVisibility(string raw)
        {
            switch ((raw ?? "").Trim().ToLowerInvariant())
            {
                case "public":
                case "pub":
                case "p":
                case "公开":
                case "1":
                case "on":
                    return SteamLobbyManager.LOBBY_VIS_PUBLIC;
                case "private":
                case "pri":
                case "pr":
                case "私":
                case "私密":
                case "0":
                case "off":
                    return SteamLobbyManager.LOBBY_VIS_PRIVATE;
                default:
                    return null;
            }
        }

        /// <summary>
        /// 规范化麦克风图标开关。
        /// </summary>
        /// <param name="raw">原始输入。</param>
        /// <returns>on 或 off；非法值为 null。</returns>
        private static string NormalizeMic(string raw)
        {
            switch ((raw ?? "").Trim().ToLowerInvariant())
            {
                case "on":
                case "开":
                case "1":
                case "true":
                case "y":
                    return "on";
                case "off":
                case "关":
                case "0":
                case "false":
                case "n":
                    return "off";
                default:
                    return null;
            }
        }

        /// <summary>
        /// 规范化状态。
        /// </summary>
        /// <param name="raw">原始输入。</param>
        /// <returns>lobby 或 ingame；非法值为 null。</returns>
        private static string NormalizeState(string raw)
        {
            switch ((raw ?? "").Trim().ToLowerInvariant())
            {
                case "lobby":
                case "l":
                case "wait":
                case "等待":
                case "等待中":
                    return SteamLobbyManager.LOBBY_STATE_LOBBY;
                case "ingame":
                case "i":
                case "play":
                case "进行中":
                    return SteamLobbyManager.LOBBY_STATE_INGAME;
                default:
                    return null;
            }
        }

        /// <summary>
        /// 规范化语言：短码（zh/zh-tw/en…）→ 白名单全名；any/auto/任意 归一为原版的 ANY。
        /// </summary>
        /// <param name="raw">原始输入。</param>
        /// <returns>白名单内的语言名或 ANY；非法值为 null。</returns>
        private static string NormalizeLanguage(string raw)
        {
            string text = (raw ?? "").Trim();
            if (text.Length == 0)
                return null;
            if (string.Equals(text, "any", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(text, "auto", StringComparison.OrdinalIgnoreCase) ||
                text == "任意" || text == "任意语言")
                return "ANY";

            if (LanguageCodes.TryGetValue(text, out string shortValue))
                return shortValue;

            foreach (string language in Languages)
            {
                if (string.Equals(language, text, StringComparison.OrdinalIgnoreCase))
                    return language;
            }
            return null;
        }

        /// <summary>
        /// 规范化地区：短码（ap/am/eu…）优先，再按 <c>Define.ERegion</c> 枚举名解析，最后转成 Lobby 元数据字符串。
        /// </summary>
        /// <param name="raw">原始输入（短码或枚举名，大小写不敏感）。</param>
        /// <returns>Lobby 元数据字符串；非法值为 null。</returns>
        private static string NormalizeRegion(string raw)
        {
            string text = (raw ?? "").Trim();
            if (text.Length == 0)
                return null;
            if (IsRegionShort(text, "ap", "asia", "asiapacific"))
                return RegionUtil.ToMetadataString(Define.ERegion.AsiaPacific);
            if (IsRegionShort(text, "am", "america", "us"))
                return RegionUtil.ToMetadataString(Define.ERegion.America);
            if (IsRegionShort(text, "eu", "europe"))
                return RegionUtil.ToMetadataString(Define.ERegion.Europe);

            if (!Enum.TryParse(text, ignoreCase: true, out Define.ERegion region))
                return null;
            if (!Enum.IsDefined(typeof(Define.ERegion), region))
                return null;

            return RegionUtil.ToMetadataString(region);
        }

        /// <summary>
        /// 判断输入是否命中某个地区短码（大小写不敏感）。
        /// </summary>
        /// <param name="text">已去空白的输入。</param>
        /// <param name="codes">该地区可接受的短码/别名。</param>
        /// <returns>命中任何一个短码时为 true。</returns>
        private static bool IsRegionShort(string text, params string[] codes)
        {
            foreach (string code in codes)
            {
                if (string.Equals(text, code, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }
    }

    /// <summary>
    /// 房间参数快照：<c>/room_set</c> 预览与机器通道的数据源。
    /// </summary>
    internal sealed class RoomSetSnapshot
    {
        /// <summary>房间名（Lobby 键 name）。</summary>
        public string Name;

        /// <summary>房间码（Lobby 键 code）。</summary>
        public string Code;

        /// <summary>对外可见性（public / private）。</summary>
        public string Visibility;

        /// <summary>麦克风图标（on / off）。</summary>
        public string Mic;

        /// <summary>语言名（原版白名单或 ANY）。</summary>
        public string Lang;

        /// <summary>地区（Lobby 元数据字符串）。</summary>
        public string Region;

        /// <summary>房间状态（lobby / ingame）。</summary>
        public string State;

        /// <summary>对外显示人数的原始值（Lobby 键 members）。</summary>
        public string MembersRaw;

        /// <summary>生效的进房人数上限。</summary>
        public int MaxUser;

        /// <summary>Steam 大厅实际成员数（与对外显示值可能不同）。</summary>
        public int SteamMembers;

        /// <summary>房间 build（Lobby 键 build，只读）。</summary>
        public string RoomBuild;

        /// <summary>本机生效的 build（GetMyBuildId，含跨版本联机的改写）。</summary>
        public string LocalBuild;
    }
}