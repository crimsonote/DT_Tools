// 作用：暴露 AI 玩家的 HTTP 控制、观察、照片与时间线接口；不实现游戏动作与队列逻辑。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net;
using DT_Tools.Automation.AutoPickCharacter;
using DT_Tools.Commands;
using DT_Tools.Game;
using DT_Tools.Game.AiPlayers;
using Newtonsoft.Json.Linq;
using Protocol;
using Server.Game;

namespace DT_Tools.WebConsole.Api
{
    /// <summary>AI 玩家模组侧的 HTTP 面。状态读取走锁内快照，写操作统一进主线程队列。</summary>
    public static class AiApi
    {
        public static void HandleState(HttpListenerContext ctx)
        {
            string sinceRaw = ctx.Request.QueryString["since"];
            bool includeEvents = !string.IsNullOrEmpty(sinceRaw);
            long since = ParseLong(sinceRaw, 0);
            string aiId = NullIfEmpty(ctx.Request.QueryString["aiId"]);
            AiStateResponse resp;
            try
            {
                resp = AiRuntime.Snapshot(since, includeEvents, aiId);
            }
            catch (Exception ex)
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = $"读取 AI 状态失败：{ex.Message}" });
                return;
            }
            HttpServer.WriteJson(ctx.Response, resp);
        }

        public static void HandleEvents(HttpListenerContext ctx)
        {
            long since = ParseLong(ctx.Request.QueryString["since"], 0);
            string aiId = NullIfEmpty(ctx.Request.QueryString["aiId"]);
            try
            {
                HttpServer.WriteJson(ctx.Response, AiRuntime.EventsSince(since, aiId));
            }
            catch (Exception ex)
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = $"读取 AI 事件失败：{ex.Message}" });
            }
        }

        public static void HandleMeta(HttpListenerContext ctx)
            => WriteOnMain(ctx, () => new
            {
                ok = true,
                name = "DT_Tools AI Players",
                version = AiProtocol.Version,
                enabled = AiPlayersConfig.Enabled,
                phase = AiRuntime.Hub.Phase,
                aiIds = AiRuntime.Hub.AiIds(),
                maxAiPlayers = AiPlayersConfig.MaxAiPlayers,
                roomCapacity = ResolveRoomCapacity(),
                startSlots = Managers.Data?.MapData?.StartPosList?.Count ?? 0,
                remainingSlots = Math.Max(0, (Managers.Data?.MapData?.StartPosList?.Count ?? 0) - (Server.Game.GameRoom.Instance?.Players?.Count ?? 0)),
                speedFactor = AiPlayersConfig.SpeedFactor,
                speedJitter = AiPlayersConfig.SpeedJitter,
                autoCompletePacket = AiPlayersConfig.AutoCompletePacket,
                autoPickCharacter = AiPlayersConfig.AutoPickCharacter,
                autoPickRandom = AiPlayersConfig.AutoPickRandom,
                executionMode = AiPlayersConfig.ExecutionMode.ToString(),
                actions = new[]
                {
                    "moveTo", "wait", "stop", "say", "emote", "ready", "pickCharacter", "interact", "press", "tablet", "repair",
                    "scan", "report", "discover", "carryCorpse", "putCorpse", "destroyEvidence", "eraseSilhouette",
                    "attack", "useSkill", "vote", "skip", "photo", "screenPhoto", "screenStatement", "screenTime",
                },
                characters = AutoPickCharacterLogic.ListAll(includeRandom: true)
                    .Select(c => new { id = c.DataId, label = c.DisplayName }).ToArray(),
            });

        public static void HandleControl(HttpListenerContext ctx)
        {
            var body = ApiUtil.ParseBody(ctx);
            if (body == null)
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "invalid body" });
                return;
            }
            string action = (body.Value<string>("action") ?? "").Trim().ToLowerInvariant();
            if (action == "add")
            {
                string name = body.Value<string>("name");
                if (string.IsNullOrWhiteSpace(name))
                {
                    HttpServer.WriteJson(ctx.Response, new { ok = false, error = "缺少 name" });
                    return;
                }
                int characterId = ReadInt(body, "characterId", 0);
                string requestedId = body.Value<string>("aiId");
                WriteOnMain(ctx, () =>
                {
                    bool ok = AiRuntime.TryAdd(requestedId, name, characterId, ResolveRoomCapacity(),
                        out string aiId, out string error, out string text);
                    return new { ok, error, text, aiId = ok ? aiId : null };
                });
                return;
            }
            if (action == "remove")
            {
                WriteOnMain(ctx, () =>
                {
                    string aiId = body.Value<string>("aiId");
                    if (string.IsNullOrEmpty(aiId))
                    {
                        int playerId = ReadInt(body, "playerId", 0);
                        aiId = playerId > 0 ? AiSession.FindByPlayerId(playerId)?.AiId : null;
                    }
                    if (string.IsNullOrEmpty(aiId))
                        return new { ok = false, error = "缺少 aiId/playerId" };
                    bool ok = AiRuntime.TryRemove(aiId, out string error, out string text);
                    return new { ok, error, text, aiId };
                });
                return;
            }
            if (action == "removeall")
            {
                WriteOnMain(ctx, () =>
                {
                    int removed = AiRuntime.RemoveAll(out _);
                    return new
                    {
                        ok = true, removed,
                        text = removed > 0 ? $"已移出 {removed} 个 AI 玩家。" :
                            (GameRoom.Instance != null && GameRoom.Instance.State != Protocol.EGameState.Lobby && GameRoom.Instance.State != Protocol.EGameState.TotalResult
                                ? "只能在大厅或结算阶段移除 AI 玩家。"
                                : "没有 AI 玩家。"),
                    };
                });
                return;
            }
            if (action == "stop" || action == "pause" || action == "resume")
            {
                string aiId = body.Value<string>("aiId");
                WriteOnMain(ctx, () =>
                {
                    bool ok;
                    string error = null;
                    if (action == "stop")
                        ok = aiId == "all" ? StopAll(out error) : AiRuntime.TryStop(aiId, out error);
                    else if (action == "pause")
                        ok = aiId == "all" ? PauseAll(true, out error) : AiRuntime.TryPause(aiId, true, out error);
                    else
                        ok = aiId == "all" ? PauseAll(false, out error) : AiRuntime.TryPause(aiId, false, out error);
                    return new { ok, error, aiId };
                });
                return;
            }
            if (action == "heartbeat")
            {
                AiRuntime.ControllerHeartbeat();
                HttpServer.WriteJson(ctx.Response, new { ok = true });
                return;
            }
            if (action == "safehold")
            {
                WriteOnMain(ctx, () => new { ok = true, paused = AiRuntime.SafeHold() });
                return;
            }
            HttpServer.WriteJson(ctx.Response, new { ok = false, error = $"未知控制动作 {action}" });
        }

        public static void HandleValidatePoint(HttpListenerContext ctx)
        {
            var body = ApiUtil.ParseBody(ctx);
            if (body == null)
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "invalid body" });
                return;
            }
            string aiId = body.Value<string>("aiId");
            if (string.IsNullOrWhiteSpace(aiId))
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "缺少 aiId" });
                return;
            }
            float x = ReadFloat(body, "x", float.NaN);
            float y = ReadFloat(body, "y", float.NaN);
            if (float.IsNaN(x) || float.IsNaN(y))
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "缺少有效 x/y" });
                return;
            }
            float radius = ReadFloat(body, "radius", 0f);
            float tolerance = Math.Max(0f, ReadFloat(body, "tolerance", 0f));
            bool checkReachability = ReadBool(body, "checkReachability", false);
            WriteOnMain(ctx, () => AiPointValidator.Validate(aiId, x, y, radius, tolerance, checkReachability));
        }

        public static void HandleIntent(HttpListenerContext ctx)
        {
            var body = ApiUtil.ParseBody(ctx);
            if (body == null)
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "invalid body" });
                return;
            }
            string topAi = body.Value<string>("aiId");
            var raw = new List<JObject>();
            if (body["intents"] is JArray arr)
            {
                foreach (var token in arr)
                {
                    if (token is JObject obj) raw.Add(obj);
                }
            }
            else raw.Add(body);
            if (raw.Count == 0)
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "没有意图" });
                return;
            }

            WriteOnMain(ctx, () =>
            {
                var accepted = new List<object>();
                var rejected = new List<object>();
                foreach (var obj in raw)
                {
                    string aiId = obj.Value<string>("aiId") ?? topAi;
                    string t = obj.Value<string>("t") ?? obj.Value<string>("type");
                    string id = obj.Value<string>("id");
                    JObject data = obj["data"] as JObject;
                    if (data == null && obj["args"] is JObject args) data = args;
                    var intent = new AiIntent { Id = id, AiId = aiId, T = t?.Trim(), Data = data ?? new JObject() };
                    if (string.IsNullOrEmpty(aiId))
                        rejected.Add(new { id, t, reason = "缺少 aiId" });
                    else if (AiRuntime.TryEnqueue(aiId, intent, out string err))
                        accepted.Add(new { id = intent.Id, t = intent.T, aiId });
                    else
                        rejected.Add(new { id, t, aiId, reason = err });
                }
                return new { ok = rejected.Count == 0, accepted, rejected };
            });
        }

        public static void HandlePhoto(HttpListenerContext ctx)
        {
            string aiId = NullIfEmpty(ctx.Request.QueryString["aiId"]);
            string photoIdRaw = ctx.Request.QueryString["photoId"] ?? ctx.Request.QueryString["shotId"];
            if (string.IsNullOrEmpty(aiId) ||
                !int.TryParse(photoIdRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out int photoId))
            {
                HttpServer.WriteText(ctx.Response, 400, "bad aiId or photoId");
                return;
            }
            if (!AiRuntime.Hub.TryGetPhoto(aiId, photoId, out byte[] bytes, out AiPhotoInfo info))
            {
                HttpServer.WriteText(ctx.Response, 404, "not found");
                return;
            }
            if (bytes == null)
            {
                HttpServer.WriteText(ctx.Response, 404, "photo data not available");
                return;
            }
            HttpListenerResponse resp = ctx.Response;
            resp.StatusCode = 200;
            resp.ContentType = "image/jpeg";
            resp.Headers["Cache-Control"] = "no-cache";
            resp.ContentLength64 = bytes.Length;
            resp.OutputStream.Write(bytes, 0, bytes.Length);
            resp.OutputStream.Close();
        }

        /// <summary>为某个 AI 构建导航图快照：只读房主端地图/设备与 Hub 中该 AI 的观察，不注入动作。</summary>
        public static void HandleNav(HttpListenerContext ctx)
        {
            string aiId = NullIfEmpty(ctx.Request.QueryString["aiId"]);
            if (string.IsNullOrEmpty(aiId))
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "缺少 aiId" });
                return;
            }
            WriteOnMain(ctx, () =>
            {
                if (!AiRuntime.Hub.TryGetSelf(aiId, out AiSelfInfo self) || self == null)
                    return (object)new { ok = false, error = $"AI {aiId} 不存在或未收到自身状态" };
                var data = Managers.Data;
                if (data?.MapArray == null || data.MapArray.Count == 0 || data.MapData == null)
                    return (object)new { ok = false, error = "地图数据尚未加载" };
                // MissionManager 是 internal 类型（0.2.4 Server.Game/MissionManager.cs:30 AllClear），经程序集反射只读公开属性。
                bool? allClear = null;
                try
                {
                    var mmType = typeof(Server.Game.GameRoom).Assembly.GetType("Server.Game.MissionManager");
                    var mm = mmType?.GetProperty("Instance", System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Static)?.GetValue(null);
                    var ac = mmType?.GetProperty("AllClear", System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)?.GetValue(mm);
                    if (ac is bool b) allClear = b;
                }
                catch { allClear = null; }
                float moveSpeed = Math.Max(1f, self.Speed * AiPlayersConfig.SpeedFactor);
                var snapshot = new AiNavSnapshot
                {
                    Map = data.MapArray,
                    MapOffsetX = data.MapData.MapOffset?.X ?? 0f,
                    MapOffsetY = data.MapData.MapOffset?.Y ?? 0f,
                    MoveSpeed = moveSpeed,
                    Context = new AiNavContext
                    {
                        Phase = AiRuntime.Hub.Phase,
                        IsAlive = self.Alive && !self.Ghost && !self.IsSpectator,
                        AllClear = allClear,
                        CharacterId = self.CharacterId,
                        PlayerState = self.State,
                        // 当前柜子 ID 未知时不猜，调用方/后续状态可补；柜子传送边会据此保守跳过。
                    },
                    Devices = AiNavGraph.DevicesFromServer(),
                };
                return AiNavGraph.Build(snapshot);
            });
        }

        public static void HandleTimeline(HttpListenerContext ctx)
        {
            string aiId = NullIfEmpty(ctx.Request.QueryString["aiId"]);
            if (!int.TryParse(ctx.Request.QueryString["time"], NumberStyles.Integer, CultureInfo.InvariantCulture, out int time))
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = "缺少 time" });
                return;
            }
            if (!AiRuntime.Hub.TryGetTimeline(aiId, time, out AiTimelineFrame frame))
            {
                HttpServer.WriteJson(ctx.Response, new { ok = false, error = $"没有时间线帧 {time}" });
                return;
            }
            HttpServer.WriteJson(ctx.Response, new { ok = true, frame });
        }

        // ---- 辅助 ----

        private static bool StopAll(out string error)
        {
            error = null;
            foreach (var id in AiRuntime.Hub.AiIds()) AiRuntime.TryStop(id, out _);
            return true;
        }

        private static bool PauseAll(bool paused, out string error)
        {
            error = null;
            foreach (var id in AiRuntime.Hub.AiIds()) AiRuntime.TryPause(id, paused, out _);
            return true;
        }

        private static int ResolveRoomCapacity()
        {
            try
            {
                return DT_Tools.Features.LobbyMaxPlayers.LobbyMaxPlayersFeature.MaxMembers;
            }
            catch (Exception ex)
            {
                Log.Warn("AiPlayer", ex, "解析房间人数上限失败，回退原生上限");
                return Define.MAX_PLAYER_COUNT;
            }
        }

        private static void WriteOnMain(HttpListenerContext ctx, Func<object> work)
        {
            object result = null;
            string failure = null;
            var r = WebConsole.RunOnMain(() =>
            {
                try
                {
                    result = work();
                    return CommandResult.Success();
                }
                catch (Exception ex)
                {
                    failure = ex.Message;
                    return CommandResult.Fail("action error");
                }
            });
            if (result == null)
            {
                string error = failure ?? r.Error ?? "timeout";
                HttpServer.WriteJson(ctx.Response, new { ok = false, error });
                return;
            }
            HttpServer.WriteJson(ctx.Response, result);
        }

        private static long ParseLong(string raw, long fallback)
            => long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out long v) ? v : fallback;

        private static string NullIfEmpty(string s) => string.IsNullOrEmpty(s) ? null : s;

        private static int ReadInt(JObject body, string key, int fallback)
        {
            var token = body[key];
            if (token == null || token.Type == JTokenType.Null) return fallback;
            try { return token.Value<int>(); }
            catch { return fallback; }
        }

        private static float ReadFloat(JObject body, string key, float fallback)
        {
            var token = body[key];
            if (token == null || token.Type == JTokenType.Null) return fallback;
            try { return token.Value<float>(); }
            catch { return fallback; }
        }

        private static bool ReadBool(JObject body, string key, bool fallback)
        {
            var token = body[key];
            if (token == null || token.Type == JTokenType.Null) return fallback;
            try { return token.Value<bool>(); }
            catch { return fallback; }
        }
    }
}
