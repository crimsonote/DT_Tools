// 作用：在 AppDomain 数据槽中维护跨模组的玩家语言表与命令去重；不负责命令解析与显示。
using System;
using System.Collections.Generic;

namespace DT_Tools.Core
{
    /// <summary>
    /// 跨模组共享的语言表。数据放在 <see cref="AppDomain"/> 数据槽里，只用 BCL 类型，
    /// 因此其它模组无需引用本程序集也能读写同一份数据。
    /// </summary>
    /// <remarks>
    /// 先到者创建、后到者复用；约定版本不匹配时只读，不覆盖别人建的表。
    /// 表内每一行是 <c>[代码, 来源, 更新时刻, SteamId]</c>，由 <see cref="LanguageRegistry"/> 解释。
    /// 写入在主线程，读取可能来自 HTTP 线程，所以全部访问都在同一把锁内，回调在锁外执行。
    /// </remarks>
    public static class LanguageHub
    {
        public const string SourceManual = "Manual";
        public const string SourceSelf = "Self";
        public const string SourceAuto = "Auto";
        public const string SourceRoom = "Room";
        public const string SourceHostLocal = "HostLocal";
        public const string SourceDefault = "Default";

        private const string SlotKey = "DT.LanguageHub";
        private const int ContractVersion = 1;
        private const int HandledTtlSeconds = 30;
        private const int HandledCleanupAt = 512;

        private static Dictionary<string, object> _hub;
        private static Dictionary<int, string[]> _table;
        private static List<Action<int, string>> _changed;
        private static Dictionary<string, string> _handled;
        private static Dictionary<string, Func<int, string>> _providers;
        private static object _gate;
        private static bool _readOnly;

        /// <summary>是否已接入共享表。</summary>
        public static bool Ready { get; private set; }

        /// <summary>取得或创建共享表；失败时只影响语言功能。</summary>
        public static bool Ensure()
        {
            if (Ready)
                return true;

            try
            {
                _hub = AppDomain.CurrentDomain.GetData(SlotKey) as Dictionary<string, object>;
                if (_hub == null)
                {
                    _hub = new Dictionary<string, object>(StringComparer.Ordinal)
                    {
                        ["version"] = ContractVersion,
                        ["gate"] = new object(),
                        ["table"] = new Dictionary<int, string[]>(),
                        ["changed"] = new List<Action<int, string>>(),
                        ["handled"] = new Dictionary<string, string>(StringComparer.Ordinal),
                        ["providers"] = new Dictionary<string, Func<int, string>>(StringComparer.Ordinal),
                    };
                    AppDomain.CurrentDomain.SetData(SlotKey, _hub);
                }

                _gate = _hub["gate"] as object ?? new object();
                _table = _hub["table"] as Dictionary<int, string[]>;
                _changed = _hub["changed"] as List<Action<int, string>>;
                _handled = _hub["handled"] as Dictionary<string, string>;
                _providers = _hub["providers"] as Dictionary<string, Func<int, string>>;

                int version = _hub["version"] is int v ? v : 0;
                _readOnly = version != ContractVersion || _table == null || _changed == null
                            || _handled == null || _providers == null;
                if (_readOnly)
                    Log.Warn("Language", $"共享语言表版本 {version} 与约定 {ContractVersion} 不一致，只读使用。");

                Ready = true;
                return true;
            }
            catch (Exception ex)
            {
                Log.Warn("Language", ex, "初始化共享语言表失败");
                return false;
            }
        }

        /// <summary>读取玩家登记的语言；未登记返回 null。</summary>
        public static string Get(int playerId)
        {
            if (!Ensure())
                return null;
            lock (_gate)
            {
                return _table.TryGetValue(playerId, out var row) && row.Length > 0 ? row[0] : null;
            }
        }

        /// <summary>登记语言；相同玩家覆盖旧值，并通知订阅者。</summary>
        public static void Set(int playerId, string code, string source)
        {
            if (!Ensure() || _readOnly || string.IsNullOrEmpty(code))
                return;

            List<Action<int, string>> listeners;
            lock (_gate)
            {
                _table[playerId] = new[]
                {
                    code,
                    source ?? "",
                    DateTime.UtcNow.Ticks.ToString(),
                    "",
                };
                listeners = new List<Action<int, string>>(_changed);
            }

            foreach (var listener in listeners)
            {
                try
                {
                    listener(playerId, code);
                }
                catch (Exception ex)
                {
                    Log.Warn("Language", ex, "语言变更回调失败");
                }
            }
        }

        /// <summary>移除玩家条目。</summary>
        public static void Remove(int playerId)
        {
            if (!Ensure())
                return;
            lock (_gate)
                _table.Remove(playerId);
        }

        /// <summary>注册语言来源；同一模组重复注册时后者覆盖。</summary>
        public static void RegisterProvider(string modId, Func<int, string> provider)
        {
            if (!Ensure() || _readOnly || string.IsNullOrEmpty(modId) || provider == null)
                return;
            lock (_gate)
                _providers[modId] = provider;
        }

        /// <summary>取第一个能给出语言的来源。</summary>
        public static string ProviderFor(int playerId)
        {
            if (!Ensure())
                return null;

            List<Func<int, string>> providers;
            lock (_gate)
                providers = new List<Func<int, string>>(_providers.Values);

            foreach (var provider in providers)
            {
                try
                {
                    string code = provider(playerId);
                    if (!string.IsNullOrEmpty(code))
                        return code;
                }
                catch (Exception ex)
                {
                    Log.Warn("Language", ex, "语言来源回调失败");
                }
            }
            return null;
        }

        /// <summary>订阅语言变更。</summary>
        public static void Subscribe(Action<int, string> handler)
        {
            if (!Ensure() || handler == null)
                return;
            lock (_gate)
                _changed.Add(handler);
        }

        /// <summary>命令去重：同一 token 只允许一个模组认领，30 秒后过期。</summary>
        public static bool TryClaim(string token, string modId)
        {
            if (!Ensure() || string.IsNullOrEmpty(token))
                return true;

            long now = DateTime.UtcNow.Ticks;
            lock (_gate)
            {
                if (_handled.TryGetValue(token, out string owner))
                {
                    string[] parts = owner.Split('|');
                    long at = parts.Length > 1 && long.TryParse(parts[1], out long parsed) ? parsed : 0;
                    if (now - at < TimeSpan.FromSeconds(HandledTtlSeconds).Ticks)
                        return parts[0] == modId;
                }

                _handled[token] = modId + "|" + now;
                if (_handled.Count > HandledCleanupAt)
                    CleanupHandled(now);
                return true;
            }
        }

        /// <summary>当前表的只读快照。</summary>
        public static IReadOnlyList<KeyValuePair<int, string>> Snapshot()
        {
            var list = new List<KeyValuePair<int, string>>();
            if (!Ensure())
                return list;

            lock (_gate)
            {
                foreach (var pair in _table)
                {
                    if (pair.Value.Length > 0 && !string.IsNullOrEmpty(pair.Value[0]))
                        list.Add(new KeyValuePair<int, string>(pair.Key, pair.Value[0]));
                }
            }
            return list;
        }

        private static void CleanupHandled(long now)
        {
            long ttl = TimeSpan.FromSeconds(HandledTtlSeconds).Ticks;
            var expired = new List<string>();
            foreach (var pair in _handled)
            {
                string[] parts = pair.Value.Split('|');
                long at = parts.Length > 1 && long.TryParse(parts[1], out long parsed) ? parsed : 0;
                if (now - at >= ttl)
                    expired.Add(pair.Key);
            }
            foreach (var key in expired)
                _handled.Remove(key);
        }
    }
}
