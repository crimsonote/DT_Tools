// 作用：实现封神榜的 HTTP 接口；不负责名单下载、缓存与路由注册。
using System;
using System.Linq;
using System.Net;
using DT_Tools.Core;
using DT_Tools.Features.BanBoard;

namespace DT_Tools.WebConsole.Api
{
    public static class BanBoardApi
    {
        public static void HandleState(HttpListenerContext ctx)
        {
            try
            {
                ulong selfId = 0;
                try
                {
                    if (Managers.Steam != null && Managers.Steam.IsInitialized)
                        selfId = Managers.Steam.SteamID.m_SteamID;
                }
                catch
                {
                    // Steam 未就绪时照常返回名单缓存
                }

                bool selfListed = false;
                long selfExpiresAt = 0;
                if (selfId != 0 && BanBoardLogic.TryGetExpiry(selfId, out long exp))
                {
                    selfExpiresAt = exp;
                    selfListed = exp > DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                }

                HttpServer.WriteJson(ctx.Response, new
                {
                    ok = true,
                    enabled = Engine.Enabled<BanBoardFeature>(),
                    refreshing = BanBoardLogic.Busy,
                    error = BanBoardLogic.LastError,
                    total = BanBoardLogic.TotalCount,
                    lastUpdated = BanBoardLogic.LastUpdated,
                    steamId = selfId,
                    selfListed,
                    selfExpiresAt,
                    entries = BanBoardLogic
                        .Snapshot(BanBoardFeature.DisplayLimit)
                        .Select(e => new
                        {
                            steamId = e.SteamId,
                            expiresAt = e.ExpiresAt,
                            expired = e.Expired,
                        }),
                });
            }
            catch (Exception ex)
            {
                Log.Warn("BanBoard", $"封神榜查询失败：{ex.Message}");
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "banboard read failed" });
            }
        }
    }
}
