// 作用：读取房间大厅数据；不负责功能开关、配置与补丁挂载。
using System;
using System.Collections.Generic;
using System.Text;
using DT_Tools.Core;
using Steamworks;

namespace DT_Tools.Game
{
    /// <summary>
    /// Steam 大厅自定义数据骨架：配置热改订阅、房主写入、房间名/码清洗的唯一实现。
    /// </summary>
    /// <remarks>
    /// 房间码与房间名两域同构的「配置热改订阅 + 房主写 Lobby」收口于此（AGENTS.md §4：≥2 处才上浮）。
    /// CustomRoomCode / CustomRoomName 两个功能与 /room_set 命令共用这里的写入与清洗，
    /// 禁止在别处再写第二份清洗链。
    /// 统一门闩语义：功能未开启时静默返回 false（原先两域一个静默、一个打日志，不一致）。
    /// </remarks>
    public static class RoomLobbyData
    {
        /// <summary>
        /// 房间名最大字符数。
        /// </summary>
        /// <remarks>
        /// 原版建房输入框的既有上限，CustomRoomName 一直按 64 截断。
        /// </remarks>
        public const int RoomNameMaxLength = 64;

        /// <summary>
        /// 房间码最大字符数。
        /// </summary>
        /// <remarks>
        /// 原版随机码长度为 7 位（0.1.18c Util.GenerateRandomRoomCode；0.2.0 同名同签名，Cecil 已核对）。
        /// </remarks>
        public const int RoomCodeMaxLength = 7;

        /// <summary>
        /// 已挂接的「段/字段」订阅键，防止重复订阅（TryGetEntry 失败时不入集，可重试）。
        /// </summary>
        private static readonly HashSet<string> Wired = new HashSet<string>();

        /// <summary>
        /// 订阅字符串配置项变更（功能字段是裸 string，底层 BepInEx ConfigEntry 经
        /// Engine.Config 查回）。
        /// </summary>
        /// <remarks>
        /// 变更且功能开启时以「字段名.Changed」原因回调 apply。幂等。
        /// </remarks>
        /// <param name="fieldName">配置字段名（用 nameof 传入，不要写字面量）。</param>
        /// <param name="apply">变更回调，入参为触发原因。</param>
        public static void WireChanged<TFeature>(string fieldName, Action<string> apply)
        {
            string key = Engine.SectionOf<TFeature>() + $"/{fieldName}";
            if (Wired.Contains(key))
                return;
            if (!Engine.Config.TryGetEntry<string>(
                    Engine.SectionOf<TFeature>(), fieldName, out var entry))
                return;

            entry.SettingChanged += (_, __) =>
            {
                if (Engine.Enabled<TFeature>())
                    apply($"{fieldName}.Changed");
            };
            Wired.Add(key);
        }

        /// <summary>
        /// 功能门闩 + 写库：功能开启时把已清洗的值写入当前 Steam Lobby。
        /// </summary>
        /// <remarks>
        /// 门闩由本方法统一执（功能未开启静默返回 false），调用方不要再判 Enabled。
        /// 空值语义各域不同（码=放行原版随机码、名=不写），因此空值由调用方先判。
        /// </remarks>
        /// <param name="dataKey">Steam Lobby 数据键（用 SteamLobbyManager.LOBBY_DATA_*_KEY）。</param>
        /// <param name="value">已清洗的值，不应为空。</param>
        /// <param name="label">中文标签，用于日志。</param>
        /// <param name="reason">触发原因，用于日志。</param>
        /// <param name="onSet">SetLobbyData 调用后必调（无论成败），用于同步本地显示等跟随动作。</param>
        /// <returns>写入成功时为 true；功能未开启、无 Lobby、非房主或写入失败时为 false。</returns>
        public static bool TryApplyLobbyData<TFeature>(
            string dataKey, string value, string label, string reason, Action onSet = null)
        {
            if (!Engine.Enabled<TFeature>())
                return false;

            return TryWrite(
                dataKey, value, label, reason, Engine.SectionOf<TFeature>(), onSet, out _);
        }

        /// <summary>
        /// 把值写入当前 Steam Lobby（需房主），失败原因经 <paramref name="error"/> 返回。
        /// </summary>
        /// <remarks>
        /// 与 <see cref="TryApplyLobbyData{TFeature}"/> 的区别：本方法不带功能门闩，
        /// 供命令域等没有配置段的调用方使用。三种失败各有独立原因，调用方据此给文案。
        /// </remarks>
        /// <param name="dataKey">Steam Lobby 数据键。</param>
        /// <param name="value">要写入的值。</param>
        /// <param name="label">中文标签，用于日志。</param>
        /// <param name="reason">触发原因，用于日志。</param>
        /// <param name="tag">日志 tag（命令域传命令 tag，功能域传段名）。</param>
        /// <param name="onSet">SetLobbyData 调用后必调（无论成败），可为 null。</param>
        /// <param name="error">失败原因（中文），成功时为 null。</param>
        /// <returns>写入成功时为 true。</returns>
        public static bool TryWrite(
            string dataKey, string value, string label, string reason, string tag,
            Action onSet, out string error)
        {
            error = null;

            var lobby = Managers.Network?.Lobby;
            if (lobby == null || lobby.LobbyId == CSteamID.Nil)
            {
                error = "当前不在任何 Steam 大厅中";
                Log.Info(tag, $"尚无 Lobby（{reason}），待建房/进房后再写");
                return false;
            }
            if (!lobby.IsHost)
            {
                error = "当前不是房主";
                Log.Warn(tag, $"非房主，无法写入{label}");
                return false;
            }

            bool ok = SteamMatchmaking.SetLobbyData(lobby.LobbyId, dataKey, value);
            onSet?.Invoke();
            if (ok)
            {
                Log.Info(tag, $"{label}已写入: {value}（{reason}）");
                return true;
            }

            error = "Steam 拒绝写入（SetLobbyData 返回 false）";
            Log.Warn(tag, $"SetLobbyData 失败: {value}（{reason}）");
            return false;
        }

        /// <summary>
        /// 读取当前 Steam Lobby 的一个数据键。
        /// </summary>
        /// <remarks>
        /// 不在大厅时返回 false；键不存在时 <paramref name="value"/> 为空串（Steam 对缺失键返回 null）。
        /// </remarks>
        /// <param name="key">Steam Lobby 数据键。</param>
        /// <param name="value">读取到的值，缺失时为空串。</param>
        /// <returns>位于某个 Steam 大厅内时为 true。</returns>
        public static bool TryReadLobbyValue(string key, out string value)
        {
            value = "";
            var lobby = Managers.Network?.Lobby;
            if (lobby == null || lobby.LobbyId == CSteamID.Nil)
                return false;

            value = SteamMatchmaking.GetLobbyData(lobby.LobbyId, key) ?? "";
            return true;
        }

        /// <summary>
        /// 房间名清洗的唯一实现：trim → 去富文本 → trim → 截断到 <see cref="RoomNameMaxLength"/>。
        /// </summary>
        /// <remarks>
        /// 去富文本用原版 <c>Util.NeutralizeRichText</c>（TMP 标签注入防护）。
        /// 64 字符截断常量只在本类出现，所有调用方一律复用本方法。
        /// </remarks>
        /// <param name="raw">原始房间名，可为 null。</param>
        /// <returns>清洗后的房间名；输入为空或全空白时返回空串。</returns>
        public static string SanitizeRoomName(string raw)
        {
            string name = raw?.Trim() ?? "";
            if (string.IsNullOrEmpty(name))
                return "";

            name = Util.NeutralizeRichText(name).Trim();
            return name.Length > RoomNameMaxLength ? name.Substring(0, RoomNameMaxLength) : name;
        }

        /// <summary>
        /// 房间码清洗的唯一实现：trim → 大写 → 仅保留 A–Z / 0–9 → 截断到 <see cref="RoomCodeMaxLength"/>。
        /// </summary>
        /// <remarks>
        /// 字符集与原版输入校验 OnValidateRoomCodeChar 一致；截断长度等于原版随机码长度。
        /// 清洗后为空表示放行原版随机码，由调用方判断。
        /// </remarks>
        /// <param name="raw">原始房间码，可为 null。</param>
        /// <returns>清洗后的房间码；无有效字符时返回空串。</returns>
        public static string SanitizeRoomCode(string raw)
        {
            string code = raw?.Trim().ToUpperInvariant() ?? "";
            var sb = new StringBuilder(code.Length);
            foreach (char c in code)
            {
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))
                    sb.Append(c);
                if (sb.Length == RoomCodeMaxLength)
                    break;
            }
            return sb.ToString();
        }
    }
}
