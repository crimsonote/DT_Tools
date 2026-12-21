// 作用：维护对局统计的持久化记录、胜率与自拔刀率聚合（房主精确采集 + 客户端按结算包补记）；不负责补丁挂载与 HTTP 接口。
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using DT_Tools.Core;
using DT_Tools.Game;
using Protocol;
using Server.Game;
using UnityEngine;

namespace DT_Tools.Features.MatchStats
{
    internal sealed class MatchStatsPlayerRecord
    {
        public string SteamId = "";
        public Dictionary<string, int> Names = new Dictionary<string, int>(StringComparer.Ordinal);
        public int Rounds;
        public int Wins;
        public int WhiteRounds;
        public int WhiteWins;
        public int BlackRounds;
        public int BlackWins;
        public int SelfDrawRounds;
        public int NonMastermindRounds;
        public long FirstSeen;
        public long LastSeen;
    }

    internal sealed class MatchStatsMatchPlayer
    {
        public string SteamId = "";
        public string Name = "";
        public string Color = "";
        public bool Win;
        public bool SelfDraw;
    }

    internal sealed class MatchStatsMatchRecord
    {
        public long At;
        public string Result = "";
        public List<MatchStatsMatchPlayer> Players = new List<MatchStatsMatchPlayer>();
    }

    internal sealed class MatchStatsStore
    {
        public int Version = 1;
        public int MatchCount;
        public Dictionary<string, MatchStatsPlayerRecord> Players =
            new Dictionary<string, MatchStatsPlayerRecord>(StringComparer.Ordinal);
        public List<MatchStatsMatchRecord> Matches = new List<MatchStatsMatchRecord>();
    }

    internal sealed class MatchStatsGroupDto
    {
        public string SteamId = "";
        public string PrimaryName = "";
        public int NameCount;
        public List<MatchStatsNameDto> Names = new List<MatchStatsNameDto>();
        public int Rounds;
        public int Wins;
        public int WhiteRounds;
        public int WhiteWins;
        public int BlackRounds;
        public int BlackWins;
        public int SelfDrawRounds;
        public int NonMastermindRounds;
        public double WhiteRate;
        public double BlackRate;
        public double TotalRate;
        public double SelfDrawRate;
        public long FirstSeen;
        public long LastSeen;
    }

    internal sealed class MatchStatsNameDto
    {
        public string Name = "";
        public int Count;
    }

    internal static class MatchStatsLogic
    {
        internal static readonly object Gate = new object();

        private const float DuplicateWindowSeconds = 8f;
        private const int MaxNameLength = 64;

        private static MatchStatsStore _store;
        private static readonly HashSet<int> SelfDrawPlayerIds = new HashSet<int>();
        private static readonly HashSet<int> ClientSelfDrawIds = new HashSet<int>();
        private static float _lastRecordRealtime = -1000f;

        internal static string StorePath => DtPaths.Under("matchstats", "stats.json");

        internal static void BeginRound()
        {
            lock (Gate)
            {
                SelfDrawPlayerIds.Clear();
                ClientSelfDrawIds.Clear();
            }
        }

        internal static void MarkSelfDraw(Server.Game.Player player)
        {
            if (player?.PublicInfo == null)
                return;
            lock (Gate)
                SelfDrawPlayerIds.Add(player.PublicInfo.PlayerId);
        }

        /// <summary>客户端只能观测到「本机玩家自己拔刀」，其他玩家的转黑事件不带拔刀方式。</summary>
        internal static void MarkClientSelfDraw()
        {
            int me = Managers.Player?.MyPlayerID ?? 0;
            if (me == 0)
                return;
            lock (Gate)
                ClientSelfDrawIds.Add(me);
        }

        internal static MatchStatsStore Get()
        {
            if (_store != null)
                return _store;

            _store = Load() ?? new MatchStatsStore();
            Normalize(_store);
            return _store;
        }

        private static MatchStatsStore Load()
        {
            try
            {
                string path = StorePath;
                if (!File.Exists(path))
                    return null;
                string text = File.ReadAllText(path);
                if (Json.TryFrom<MatchStatsStore>(text, out var loaded) && loaded != null)
                    return loaded;
                if (!string.IsNullOrWhiteSpace(text))
                {
                    Log.Warn<MatchStatsFeature>("统计文件无法解析，已备份为 stats.json.broken 并按空统计处理");
                    File.WriteAllText($"{path}.broken", text);
                }
            }
            catch (Exception ex)
            {
                Log.Warn<MatchStatsFeature>($"统计读取失败，按空统计处理：{ex.Message}");
            }
            return null;
        }

        private static void Normalize(MatchStatsStore store)
        {
            if (store.Players == null)
                store.Players = new Dictionary<string, MatchStatsPlayerRecord>(StringComparer.Ordinal);
            if (store.Matches == null)
                store.Matches = new List<MatchStatsMatchRecord>();

            foreach (var record in store.Players.Values)
            {
                if (record.Names == null)
                    record.Names = new Dictionary<string, int>(StringComparer.Ordinal);
            }
        }

        internal static void Save()
        {
            try
            {
                DtPaths.EnsureParentOf(StorePath);
                File.WriteAllText(StorePath, Json.To(Get()));
            }
            catch (Exception ex)
            {
                Log.Warn<MatchStatsFeature>($"统计保存失败：{ex.Message}");
            }
        }

        // ---------------- 房主侧：对局结束精确采集 ----------------

        internal static void RecordMatch(Server.Game.GameRoom room)
        {
            if (room == null || !HostGuard.IsHost)
                return;
            if (Time.realtimeSinceStartup - _lastRecordRealtime < DuplicateWindowSeconds)
                return;

            lock (Gate)
            {
                var store = Get();
                long now = Now();
                var rows = new List<MatchStatsMatchPlayer>();

                foreach (var player in room.Players)
                {
                    if (player?.PublicInfo == null || player.IsSpectator)
                        continue;
                    if (MatchStatsFeature.IgnoreDummies && player.IsDummy)
                        continue;

                    string steamId = ResolveSteamId(player.PublicInfo.PlayerId, player.AccountID);
                    if (string.IsNullOrEmpty(steamId))
                        continue;

                    string color = ColorName(player.Color);
                    bool win = player.ResultType == Define.EPlayerResultType.Winner;
                    bool selfDraw = color == "Black" && SelfDrawPlayerIds.Contains(player.PublicInfo.PlayerId);

                    var record = GetOrCreate(store, steamId, now);
                    Apply(record, player.Name, color, win, selfDraw, observeSelfDraw: true, now);

                    rows.Add(new MatchStatsMatchPlayer
                    {
                        SteamId = steamId,
                        Name = CleanName(player.Name),
                        Color = color,
                        Win = win,
                        SelfDraw = selfDraw,
                    });
                }

                Persist(store, rows, room.ResultType.ToString(), now);
            }
        }

        // ---------------- 客户端：按结算包补记 ----------------

        internal static void RecordClientMatch(S_SEND_TOTAL_RESULT pkt)
        {
            if (pkt == null)
                return;
            if (Time.realtimeSinceStartup - _lastRecordRealtime < DuplicateWindowSeconds)
                return;

            lock (Gate)
            {
                var store = Get();
                long now = Now();
                var rows = new List<MatchStatsMatchPlayer>();
                int me = Managers.Player?.MyPlayerID ?? 0;
                bool whiteWin = pkt.Type == EResultType.WhiteWin;
                var mirror = SnapshotAwardMirror();

                foreach (var info in pkt.WinPlayers)
                    AppendClientRow(rows, store, info.PlayerId, info.AwardIds, mirror, pkt.MastermindId, win: true, whiteWin: whiteWin, me: me, now: now);
                foreach (var info in pkt.LosePlayers)
                    AppendClientRow(rows, store, info.PlayerId, info.AwardIds, mirror, pkt.MastermindId, win: false, whiteWin: whiteWin, me: me, now: now);

                Persist(store, rows, pkt.Type.ToString(), now);
            }
        }

        private static void AppendClientRow(
            List<MatchStatsMatchPlayer> rows,
            MatchStatsStore store,
            int playerId,
            IList<int> awardIds,
            Dictionary<int, AwardMirror.Record> mirror,
            int mastermindId,
            bool win,
            bool whiteWin,
            int me,
            long now)
        {
            if (playerId == 0)
                return;

            var cache = Managers.Player?.GetPlayerCache(playerId);
            if (cache != null && (cache.IsSpectator || (MatchStatsFeature.IgnoreDummies && cache.IsDummy)))
                return;

            string steamId = ResolveSteamId(playerId, null);
            if (string.IsNullOrEmpty(steamId))
                return;

            string color = ClientColor(playerId, mastermindId, win, whiteWin);
            bool selfDraw = color == "Black" && ClientSelfDrawOf(playerId, awardIds, mirror, me);
            string name = cache?.DisplayName;

            var record = GetOrCreate(store, steamId, now);
            Apply(record, name, color, win, selfDraw, observeSelfDraw: true, now);

            rows.Add(new MatchStatsMatchPlayer
            {
                SteamId = steamId,
                Name = CleanName(name),
                Color = color,
                Win = win,
                SelfDraw = selfDraw,
            });
        }

        /// <summary>取本局成就镜像快照（服务端每局开始会广播 S_AWARD_CLEAR 清空，故此时即本局数据）。</summary>
        private static Dictionary<int, AwardMirror.Record> SnapshotAwardMirror()
        {
            try
            {
                var all = AwardMirror.GetAll();
                if (all == null)
                    return null;
                var copy = new Dictionary<int, AwardMirror.Record>(all.Count);
                foreach (var pair in all)
                    copy[pair.Key] = pair.Value;
                return copy;
            }
            catch (Exception ex)
            {
                Log.Warn<MatchStatsFeature>($"读取成就镜像失败：{ex.Message}");
                return null;
            }
        }

        /// <summary>
        /// 客户端判「该玩家本局自拔刀」。三个信号都只在自拔刀时成立，取并集不会误报：
        /// 1) WeaponPickupCount：服务端 Armory.AcquireWeapon 自拔后 OnWeaponPickup 广播，与房主口径一致；
        /// 2) 成就「积极性」：自拔刀并用刀杀过人（Initiative 的发放条件），作丢包兜底；
        /// 3) 本机玩家自己转黑且 byHand=false（SetBlackIntroInfo）。
        /// 黑幕从武器架取刀也会累加 WeaponPickupCount，故调用方限定 color == Black 后再采信。
        /// </summary>
        private static bool ClientSelfDrawOf(
            int playerId,
            IList<int> awardIds,
            Dictionary<int, AwardMirror.Record> mirror,
            int me)
        {
            if (mirror != null && mirror.TryGetValue(playerId, out var rec) && rec.WeaponPickupCount > 0)
                return true;
            if (awardIds != null && awardIds.Contains((int)Define.EBonusAward.Initiative))
                return true;
            return playerId == me && ClientSelfDrawIds.Contains(playerId);
        }

        /// <summary>客户端按结算包 + 黑幕 ID 还原阵营，与游戏自身 AwardHistory.JudgeColor 同源。</summary>
        private static string ClientColor(int playerId, int mastermindId, bool win, bool whiteWin)
        {
            if (mastermindId != 0 && playerId == mastermindId)
                return "Dark";
            if (win)
                return whiteWin ? "White" : "Black";
            if (whiteWin)
                return "Black"; // 白方胜时的败者必为黑方（黑刀或黑幕）
            return IsKnownBlackOnClient(playerId) ? "Black" : "White"; // 超时判负的黑刀
        }

        private static bool IsKnownBlackOnClient(int playerId)
        {
            try
            {
                if (Managers.Player?.KnownBlackIds != null && Managers.Player.KnownBlackIds.Contains(playerId))
                    return true;
                var myPlayer = Managers.Player?.MyPlayer;
                return myPlayer != null && myPlayer.PublicInfo.PlayerId == playerId && myPlayer.Color == EPlayerColor.Black;
            }
            catch (Exception ex)
            {
                Log.Warn<MatchStatsFeature>($"客户端阵营推断失败（pid={playerId}）：{ex.Message}");
                return false;
            }
        }

        // ---------------- 公共写入 ----------------

        private static void Apply(
            MatchStatsPlayerRecord record,
            string name,
            string color,
            bool win,
            bool selfDraw,
            bool observeSelfDraw,
            long now)
        {
            record.Rounds++;
            if (win)
                record.Wins++;

            if (color == "White")
            {
                record.WhiteRounds++;
                if (win)
                    record.WhiteWins++;
            }
            else if (color == "Black" || color == "Dark")
            {
                record.BlackRounds++;
                if (win)
                    record.BlackWins++;
            }

            if (color != "Dark" && (observeSelfDraw || selfDraw))
                record.NonMastermindRounds++;
            if (selfDraw)
                record.SelfDrawRounds++;

            string clean = CleanName(name);
            record.Names.TryGetValue(clean, out int used);
            record.Names[clean] = used + 1;
            record.LastSeen = now;
        }

        private static void Persist(MatchStatsStore store, List<MatchStatsMatchPlayer> rows, string result, long now)
        {
            if (rows.Count == 0)
            {
                Log.Info<MatchStatsFeature>("对局结束但没有可统计的参与者，已跳过");
                return;
            }

            store.MatchCount++;
            store.Matches.Add(new MatchStatsMatchRecord
            {
                At = now,
                Result = result,
                Players = rows,
            });

            int limit = Mathf.Clamp(MatchStatsFeature.RecentLimit, 0, 2000);
            if (limit <= 0)
                store.Matches.Clear();
            else if (store.Matches.Count > limit)
                store.Matches.RemoveRange(0, store.Matches.Count - limit);

            _lastRecordRealtime = Time.realtimeSinceStartup;
            SelfDrawPlayerIds.Clear();
            ClientSelfDrawIds.Clear();
            Save();
            Log.Info<MatchStatsFeature>($"已记录第 {store.MatchCount} 局对局统计（{rows.Count} 名参与者，累计 {store.Players.Count} 名玩家）");
        }

        private static MatchStatsPlayerRecord GetOrCreate(MatchStatsStore store, string steamId, long now)
        {
            if (store.Players.TryGetValue(steamId, out var record))
                return record;

            record = new MatchStatsPlayerRecord
            {
                SteamId = steamId,
                FirstSeen = now,
                LastSeen = now,
            };
            store.Players[steamId] = record;
            return record;
        }

        private static long Now() => DateTimeOffset.UtcNow.ToUnixTimeSeconds();

        private static string ResolveSteamId(int playerId, string fallbackAccount)
        {
            try
            {
                ulong rosterId = Managers.Player?.GetRosterSteamId(playerId) ?? 0UL;
                if (rosterId != 0UL)
                    return rosterId.ToString();
            }
            catch (Exception ex)
            {
                Log.Warn<MatchStatsFeature>($"读取 SteamId 失败（pid={playerId}）：{ex.Message}");
            }

            return string.IsNullOrWhiteSpace(fallbackAccount) ? null : fallbackAccount.Trim();
        }

        private static string ColorName(EPlayerColor color) => color switch
        {
            EPlayerColor.White => "White",
            EPlayerColor.Black => "Black",
            EPlayerColor.Dark => "Dark",
            _ => color.ToString(),
        };

        private static string CleanName(string name)
        {
            string clean = (name ?? "").Trim();
            if (clean.Length == 0)
                return "未知昵称";
            return clean.Length <= MaxNameLength ? clean : clean.Substring(0, MaxNameLength);
        }

        // ---------------- 查询与维护 ----------------

        internal static List<MatchStatsGroupDto> Query(string keyword)
        {
            string key = (keyword ?? "").Trim();
            var result = new List<MatchStatsGroupDto>();

            lock (Gate)
            {
                var store = Get();
                foreach (var record in store.Players.Values)
                {
                    var dto = Build(record);
                    if (key.Length > 0 && !Matches(dto, record, key))
                        continue;
                    result.Add(dto);
                }
            }

            return result
                .OrderByDescending(d => d.Rounds)
                .ThenByDescending(d => d.LastSeen)
                .ThenBy(d => d.PrimaryName, StringComparer.Ordinal)
                .ToList();
        }

        private static bool Matches(MatchStatsGroupDto dto, MatchStatsPlayerRecord record, string key)
        {
            foreach (string name in record.Names.Keys)
            {
                if (name.IndexOf(key, StringComparison.OrdinalIgnoreCase) >= 0)
                    return true;
            }
            return dto.SteamId.IndexOf(key, StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static MatchStatsGroupDto Build(MatchStatsPlayerRecord record)
        {
            var names = record.Names
                .OrderByDescending(kv => kv.Value)
                .ThenBy(kv => kv.Key, StringComparer.Ordinal)
                .Select(kv => new MatchStatsNameDto { Name = kv.Key, Count = kv.Value })
                .ToList();

            return new MatchStatsGroupDto
            {
                SteamId = record.SteamId,
                PrimaryName = names.Count > 0 ? names[0].Name : record.SteamId,
                NameCount = names.Count,
                Names = names,
                Rounds = record.Rounds,
                Wins = record.Wins,
                WhiteRounds = record.WhiteRounds,
                WhiteWins = record.WhiteWins,
                BlackRounds = record.BlackRounds,
                BlackWins = record.BlackWins,
                SelfDrawRounds = record.SelfDrawRounds,
                NonMastermindRounds = record.NonMastermindRounds,
                WhiteRate = Rate(record.WhiteWins, record.WhiteRounds),
                BlackRate = Rate(record.BlackWins, record.BlackRounds),
                TotalRate = Rate(record.Wins, record.Rounds),
                SelfDrawRate = Rate(record.SelfDrawRounds, record.NonMastermindRounds),
                FirstSeen = record.FirstSeen,
                LastSeen = record.LastSeen,
            };
        }

        private static double Rate(int numerator, int denominator)
            => denominator <= 0 ? 0d : (double)numerator / denominator;

        internal static int MatchCount()
        {
            lock (Gate)
                return Get().MatchCount;
        }

        internal static List<MatchStatsMatchRecord> RecentMatches(int limit)
        {
            lock (Gate)
            {
                var store = Get();
                if (limit <= 0)
                    return new List<MatchStatsMatchRecord>();
                return store.Matches
                    .Skip(Math.Max(0, store.Matches.Count - limit))
                    .Reverse()
                    .ToList();
            }
        }

        internal static void Clear()
        {
            lock (Gate)
            {
                _store = new MatchStatsStore();
                SelfDrawPlayerIds.Clear();
                ClientSelfDrawIds.Clear();
                _lastRecordRealtime = -1000f;
                Save();
            }
            Log.Info<MatchStatsFeature>("对局统计已清空");
        }

        internal static bool Remove(string steamId)
        {
            string key = (steamId ?? "").Trim();
            if (key.Length == 0)
                return false;

            lock (Gate)
            {
                var store = Get();
                if (!store.Players.Remove(key))
                    return false;

                foreach (var match in store.Matches)
                    match.Players.RemoveAll(p => p.SteamId == key);
                store.Matches.RemoveAll(m => m.Players.Count == 0);

                Save();
            }
            Log.Info<MatchStatsFeature>($"已删除玩家统计 SteamId={key}");
            return true;
        }
    }
}
