// 作用：从 Steam 排行榜 BanList 下载并缓存官方封禁名单；不负责配置声明、补丁挂载与 HTTP 接口。
// 口径与官方 SteamBanGuard 一致：FindLeaderboard("BanList") → 分页 DownloadLeaderboardEntries，
// 条目 score > Steam 服务器当前时间视为生效封禁，score 过期即代表名单到头（排行榜按分数降序）。
using System;
using System.Collections.Generic;
using System.Linq;
using DT_Tools.Core;
using Steamworks;
using UnityEngine;

namespace DT_Tools.Features.BanBoard
{
    internal static class BanBoardLogic
    {
        private const string ListName = "BanList";
        private const int PageSize = 1000;
        private const float RetrySeconds = 60f;
        private const float TimeoutSeconds = 60f;

        public sealed class Entry
        {
            public ulong SteamId;
            public long ExpiresAt;
            public bool Expired;
        }

        private static readonly object Gate = new object();
        private static Dictionary<ulong, long> _entries = new Dictionary<ulong, long>();
        private static Dictionary<ulong, long> _incoming = new Dictionary<ulong, long>();

        private static CallResult<LeaderboardFindResult_t> _found;
        private static CallResult<LeaderboardScoresDownloaded_t> _downloaded;
        private static SteamLeaderboard_t _list;
        private static int _received;
        private static bool _busy;
        private static float _nextAt = -1f;
        private static float _startedAt;
        private static long _lastUpdated;
        private static string _lastError;

        private static bool SteamReady
        {
            get
            {
                try
                {
                    return Managers.Steam != null && Managers.Steam.IsInitialized;
                }
                catch
                {
                    return false;
                }
            }
        }

        public static void ResetSchedule()
        {
            _nextAt = -1f;
        }

        public static void Tick()
        {
            if (!Engine.Enabled<BanBoardFeature>() || !SteamReady)
                return;
            try
            {
                float now = Time.unscaledTime;
                if (_busy)
                {
                    if (now - _startedAt > TimeoutSeconds)
                        Fail("名单刷新超时（保留旧名单）");
                    return;
                }
                if (_nextAt < 0f || now >= _nextAt)
                    StartList(now);
            }
            catch (Exception ex)
            {
                Fail("名单刷新异常：" + ex.Message);
            }
        }

        private static void StartList(float now)
        {
            _busy = true;
            _startedAt = now;
            _received = 0;
            _incoming = new Dictionary<ulong, long>();
            if (_found == null)
            {
                _found = CallResult<LeaderboardFindResult_t>.Create(OnFound);
                _downloaded = CallResult<LeaderboardScoresDownloaded_t>.Create(OnDownloaded);
            }
            if (_list.m_SteamLeaderboard == 0L)
            {
                _found.Set(SteamUserStats.FindLeaderboard(ListName));
            }
            else
            {
                RequestPage();
            }
        }

        private static void OnFound(LeaderboardFindResult_t cb, bool ioFailure)
        {
            if (ioFailure || cb.m_bLeaderboardFound == 0)
            {
                Fail(ioFailure ? "排行榜查找网络错误（稍后重试）" : "未找到排行榜 BanList（官方可能已调整）");
                return;
            }
            _list = cb.m_hSteamLeaderboard;
            RequestPage();
        }

        private static void RequestPage()
        {
            _downloaded.Set(SteamUserStats.DownloadLeaderboardEntries(
                _list,
                ELeaderboardDataRequest.k_ELeaderboardDataRequestGlobal,
                _received + 1,
                _received + PageSize));
        }

        private static void OnDownloaded(LeaderboardScoresDownloaded_t cb, bool ioFailure)
        {
            if (ioFailure)
            {
                Fail("名单分页下载失败（保留旧名单）");
                return;
            }

            uint serverNow = SteamUtils.GetServerRealTime();
            bool continuePaging = cb.m_cEntryCount > 0;
            for (int i = 0; i < cb.m_cEntryCount; i++)
            {
                if (!SteamUserStats.GetDownloadedLeaderboardEntry(
                        cb.m_hSteamLeaderboardEntries, i,
                        out LeaderboardEntry_t entry, null, 0))
                    continue;
                if (entry.m_nScore > serverNow)
                    _incoming[entry.m_steamIDUser.m_SteamID] = entry.m_nScore;
                else
                    continuePaging = false;
            }
            _received += (int)cb.m_cEntryCount;

            if (continuePaging)
            {
                RequestPage();
                return;
            }

            lock (Gate)
            {
                if (_incoming.Count != _entries.Count)
                    Log.Info("BanBoard", $"封神榜更新：{_entries.Count} 人 → {_incoming.Count} 人");
                _entries = _incoming;
            }
            _incoming = new Dictionary<ulong, long>();
            _busy = false;
            _lastUpdated = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            _lastError = null;
            _nextAt = Time.unscaledTime + Mathf.Clamp(BanBoardFeature.RefreshInterval, 60, 3600);
        }

        private static void Fail(string message)
        {
            _busy = false;
            _lastError = message;
            _nextAt = Time.unscaledTime + RetrySeconds;
            Log.Warn("BanBoard", message);
        }

        public static List<Entry> Snapshot(int limit)
        {
            long now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            lock (Gate)
            {
                return _entries
                    .OrderBy(kv => kv.Value)
                    .ThenBy(kv => kv.Key)
                    .Take(Math.Max(1, limit))
                    .Select(kv => new Entry
                    {
                        SteamId = kv.Key,
                        ExpiresAt = kv.Value,
                        Expired = kv.Value <= now,
                    })
                    .ToList();
            }
        }

        public static bool TryGetExpiry(ulong steamId, out long expiresAt)
        {
            lock (Gate)
            {
                return _entries.TryGetValue(steamId, out expiresAt);
            }
        }

        public static int TotalCount
        {
            get { lock (Gate) return _entries.Count; }
        }

        public static bool Busy => _busy;

        public static long LastUpdated => _lastUpdated;

        public static string LastError => _lastError;
    }
}
