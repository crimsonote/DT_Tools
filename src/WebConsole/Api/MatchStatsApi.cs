// 作用：实现对局统计的 HTTP 接口；不负责路由注册与统计写入。
using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using DT_Tools.Core;
using DT_Tools.Features.MatchStats;

namespace DT_Tools.WebConsole.Api
{
    public static class MatchStatsApi
    {
        public static void HandleState(HttpListenerContext ctx)
        {
            try
            {
                string keyword = ctx.Request.QueryString["query"] ?? "";
                var groups = MatchStatsLogic.Query(keyword);
                var recent = ctx.Request.QueryString["recent"] == "0"
                    ? new List<MatchStatsMatchRecord>()
                    : MatchStatsLogic.RecentMatches(30);

                HttpServer.WriteJson(ctx.Response, new
                {
                    ok = true,
                    enabled = Engine.Enabled<MatchStatsFeature>(),
                    isHost = DT_Tools.Game.HostGuard.IsHost,
                    matchCount = MatchStatsLogic.MatchCount(),
                    playerCount = groups.Count,
                    storePath = MatchStatsLogic.StorePath,
                    players = groups.Select(d => new
                    {
                        steamId = d.SteamId,
                        primaryName = d.PrimaryName,
                        nameCount = d.NameCount,
                        names = d.Names.Select(n => new { name = n.Name, count = n.Count }),
                        rounds = d.Rounds,
                        wins = d.Wins,
                        whiteRounds = d.WhiteRounds,
                        whiteWins = d.WhiteWins,
                        blackRounds = d.BlackRounds,
                        blackWins = d.BlackWins,
                        selfDrawRounds = d.SelfDrawRounds,
                        nonMastermindRounds = d.NonMastermindRounds,
                        whiteRate = d.WhiteRate,
                        blackRate = d.BlackRate,
                        totalRate = d.TotalRate,
                        selfDrawRate = d.SelfDrawRate,
                        firstSeen = d.FirstSeen,
                        lastSeen = d.LastSeen,
                    }),
                    recent = recent.Select(m => new
                    {
                        at = m.At,
                        result = m.Result,
                        players = m.Players.Select(p => new
                        {
                            steamId = p.SteamId,
                            name = p.Name,
                            color = p.Color,
                            win = p.Win,
                            selfDraw = p.SelfDraw,
                        }),
                    }),
                });
            }
            catch (Exception ex)
            {
                Log.Warn("MatchStats", $"统计查询失败：{ex.Message}");
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "stats read failed" });
            }
        }

        public static void HandleClear(HttpListenerContext ctx)
        {
            if (ctx.Request.HttpMethod != "POST")
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "method not allowed" });
                return;
            }

            try
            {
                MatchStatsLogic.Clear();
                HttpServer.WriteJson(ctx.Response, new { ok = true, matchCount = 0, playerCount = 0 });
            }
            catch (Exception ex)
            {
                Log.Warn("MatchStats", $"统计清空失败：{ex.Message}");
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "clear failed" });
            }
        }

        public static void HandleRemove(HttpListenerContext ctx)
        {
            if (ctx.Request.HttpMethod != "POST")
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "method not allowed" });
                return;
            }

            var body = ApiUtil.ParseBody(ctx);
            string steamId = body == null ? null : ApiUtil.NormalizeRaw(body["steamId"]);
            if (string.IsNullOrWhiteSpace(steamId))
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "missing steamId" });
                return;
            }

            try
            {
                bool removed = MatchStatsLogic.Remove(steamId);
                HttpServer.WriteJson(ctx.Response, new { ok = removed, error = removed ? null : "not found" });
            }
            catch (Exception ex)
            {
                Log.Warn("MatchStats", $"统计条目删除失败：{ex.Message}");
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "remove failed" });
            }
        }
    }
}
