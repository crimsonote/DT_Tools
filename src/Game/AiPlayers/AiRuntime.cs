// 作用：驱动 AI 玩家的意图队列、类人移动、动作注入与生命周期；不提供 HTTP 路由。
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using DT_Tools.Core;
using DummyClient;
using Google.Protobuf;
using Newtonsoft.Json.Linq;
using Protocol;
using Server.Game;
using UnityEngine;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>AI 玩家运行时。命令与 HTTP 接口都只在主线程调用写操作。</summary>
    internal static class AiRuntime
    {
        public static readonly AiHub Hub = new AiHub(AiPlayersConfig.EventCapacity);
        public static readonly AiGuard Guard = new AiGuard(AiPlayersConfig.InteractGapSeconds);
        private static readonly ConcurrentDictionary<string, Client> Clients = new ConcurrentDictionary<string, Client>(StringComparer.Ordinal);
        private static bool _started;
        private static string _lastPhase = "NoneState";
        private static long _controllerHeartbeatAt;
        private static bool _controllerLeaseArmed;
        private static bool _controllerLeaseTripped;
        // 0.2.4 Define.cs:832 ITEM_SMAHO=4001；Inventory.cs:162-177 RefreshTabletHand 用 4001/-1 表示平板手持。
        private const int TabletHandItemId = 4001;
        // 0.2.4 PlayerLight.cs:24：玩家光照外半径 234。
        private const float DarkVisionRadius = 234f;
        // DeviceBase.Scan 使用 StartScanning(2f)（0.2.4 DeviceBase.cs:669-675）。
        private const double PressScanDelaySeconds = 2.0;
        // moveTo 到达校验容差：服务端位置与目标点的允许偏差（世界单位）。
        private const float ArriveTolerance = 150f;

        private enum Outcome { Done, Deferred, Failed }

        public static void Init()
        {
            if (_started) return;
            _started = true;
            AiPromptScope.Init();
            CoroutineHost.Start(Loop());
        }

        private static IEnumerator Loop()
        {
            while (true)
            {
                yield return null;
                try
                {
                    Tick(Time.realtimeSinceStartup);
                }
                catch (Exception ex)
                {
                    Log.Exception<AiPlayersConfig>(ex, "AI 玩家运行时 Tick 失败");
                }
            }
        }

        private static void Tick(double now)
        {
            if (Clients.Count == 0) return;
            if (EnforceControllerLease())
            {
                foreach (var client in Clients.Values.ToList())
                {
                    if (client == null) continue;
                    AbortClient(client, "外部控制器心跳超时", sendStop: true);
                    client.Paused = true;
                    client.ControllerHeld = true;
                }
            }
            else if (_controllerLeaseArmed)
            {
                foreach (var client in Clients.Values.ToList())
                {
                    if (client == null || !client.ControllerHeld) continue;
                    client.Paused = false;
                    client.ControllerHeld = false;
                }
            }
            string phase = Hub.Phase;
            if (!string.Equals(phase, _lastPhase, StringComparison.Ordinal))
            {
                _lastPhase = phase;
                foreach (var client in Clients.Values.ToList())
                {
                    if (client == null) continue;
                    CancelPendingPress(client, $"阶段切换至 {phase}，取消延迟按键");
                    CloseTablet(client);
                }
                if (phase == "Trial" || phase == "TotalResult" || phase == "PickCharacter")
                {
                    foreach (var client in Clients.Values.ToList())
                        if (client != null) AbortClient(client, $"阶段切换至 {phase}，中止移动与排队意图", sendStop: false);
                }
                if (phase == "Detective")
                {
                    int photoLimit = GameRoom.Instance != null && GameRoom.Instance.PhotoLimit > 0
                        ? GameRoom.Instance.PhotoLimit : 3;
                    foreach (var c0 in Clients.Values.ToList())
                        if (c0 != null && c0.Handle != null) Hub.ResetLocalPhotos(c0.Handle.AiId, photoLimit);
                }
                if (phase == "Trial" || phase == "TotalResult" || phase == "PickCharacter")
                {
                    // 实体属于游戏场景；离开场景阶段时销毁，避免跨场景残留。
                    foreach (var client in Clients.Values.ToList())
                    {
                        if (client == null) continue;
                        AiClientEntity.Destroy(client.Handle);
                        client.EntityDrivesMove = false;
                    }
                }
                foreach (var client in Clients.Values.ToList())
                    if (client != null) client.AutoPickAt = -1;
            }
            // 阶段未变化时新注册的 AI 也要立即补建物理实体；不能只在阶段切换那一帧创建。
            if (AiPlayersConfig.UseClientEntity &&
                (phase == "Lobby" || phase == "Survive" || phase == "Detective"))
            {
                foreach (var client in Clients.Values.ToList())
                {
                    if (client?.Handle == null || client.Handle.ClientEntity != null) continue;
                    if (AiClientEntity.TryCreate(client.Handle, out string entityError))
                        AiClientEntity.SyncFromServer(client.Handle);
                    else
                        Log.Warn<AiPlayersConfig>($"AI「{client.Handle.AiId}」客户端实体创建失败：{entityError}");
                }
            }
            if ((AiPlayersConfig.AutoPickRandom || AiPlayersConfig.AutoPickCharacter) && phase == "PickCharacter")
            {
                foreach (var c0 in Clients.Values.ToList())
                    if (c0 != null && c0.AutoPickAt < 0) c0.AutoPickAt = now + 0.4 + c0.Rng.NextDouble() * 0.6;
            }
            foreach (var c in Clients.Values.ToList())
            {
                if (c == null || c.Handle == null) continue;
                if (c.Handle.Player == null || GameRoom.Instance == null || !GameRoom.Instance.Players.Contains(c.Handle.Player))
                {
                    AiClientEntity.Destroy(c.Handle);
                    Clients.TryRemove(c.Handle.AiId, out _);
                    Guard.Forget(c.Handle.AiId);
                    AiSession.Forget(c.Handle.AiId);
                    Hub.Unregister(c.Handle.AiId);
                    continue;
                }
                Hub.SetSelfReady(c.Handle.AiId, c.Handle.Player.Ready);
                // 服务端会在进入 Survive 时把玩家传送到原版出生点（以及柜子/传送等）。
                // 待机时必须让本地物理替身跟随服务端确认位置，否则下一次 moveTo 会从
                // 旧位置做 A*/物理驱动，看起来像瞬移或穿墙。移动中不拉回，避免覆盖刚体解算。
                if (c.Move == null && c.Handle.ClientEntity != null &&
                    TryGetConfirmedPosition(c, out var confirmedPos))
                {
                    var local = c.Handle.ClientEntity.transform.position;
                    float sdx = local.x - confirmedPos.X, sdy = local.y - confirmedPos.Y;
                    if (sdx * sdx + sdy * sdy > 1f)
                        AiClientEntity.SyncFromServer(c.Handle);
                }
                try
                {
                    if (c.PendingPress != null)
                    {
                        if (c.Current == null || c.Current.T != "press")
                            c.PendingPress = null;
                        else if (now >= c.PendingPress.DueAt)
                        {
                            var pending = c.PendingPress;
                            c.PendingPress = null;
                            if (c.Handle.Player == null || !c.Handle.Player.IsAlive || c.Handle.Player.PublicInfo.IsGhost || c.Handle.Player.IsSpectator)
                                Finish(c, false, "延迟扫描期间 AI 死亡或成为旁观者，已取消发送");
                            else if (Inject(c.Handle, pending.Message, out string pendingError))
                                Finish(c, true, pending.Reason);
                            else
                                Finish(c, false, pendingError);
                        }
                    }
                    if (phase == "PickCharacter" && (AiPlayersConfig.AutoPickRandom || AiPlayersConfig.AutoPickCharacter))
                    {
                        bool pickDone = Hub.TryGetPick(c.Handle.AiId, out var pick) && pick != null &&
                                        (pick.Picked || pick.RandomReserved);
                        if (pickDone)
                        {
                            c.AutoPickAt = 0;
                        }
                        else if (c.AutoPickAt > 0 && now >= c.AutoPickAt)
                        {
                            if (AiPlayersConfig.AutoPickRandom)
                            {
                                // 选人阶段刚开始时服务端可能还没置 _pickReady；每隔 0.5 秒重发，
                                // 直到 Hub 收到 S_PICK_CHARACTER 确认随机预留或实际角色。
                                Inject(c.Handle, new C_PICK_CHARACTER { CharacterId = -2 }, out _);
                            }
                            else
                            {
                                int pickId = c.Handle.Player.CharacterId;
                                if (pickId > 0) Inject(c.Handle, new C_PICK_CHARACTER { CharacterId = pickId }, out _);
                            }
                            c.AutoPickAt = now + 0.5;
                        }
                    }
                    if (AiPlayersConfig.AutoCompletePacket && Hub.TakeDueAck(c.Handle.AiId, now))
                    {
                        Inject(c.Handle, new C_COMPLETE_PACKET(), out _);
                    }
                    if (c.TabletOpen && (!IsTabletPhase(phase) || !c.Handle.Player.IsAlive || c.Handle.Player.IsSpectator))
                        CloseTablet(c);
                    UpdateClientVisibility(c, phase);
                    UpdateClientGates(c, now);
                    TickMove(c, now);
                    if (!c.Paused)
                        ProcessQueue(c, now);
                }
                catch (Exception ex)
                {
                    Log.Warn("AiPlayer", ex, $"AI「{c.Handle.Name}」Tick 失败");
                    AbortClient(c, "运行时异常中止", sendStop: false);
                }
            }
        }

        // ---- 控制面 ----

        private static void UpdateClientGates(Client c, double now)
        {
            var player = c?.Handle?.Player;
            var room = GameRoom.Instance;
            if (player == null || room == null) return;
            int scanLimit = room.ScanLimit + (player.BuffComponent.HasBuff(EBuffType.ScanUp) ? 3 : 0);
            int scanUsed = player.InvestigatedDeviceIds.Count;
            var trial = TrialManager.Instance;
            int photoSubmitted = trial != null ? trial.SubmittedPhotoCount(player.PublicInfo.PlayerId) : 0;
            Hub.ExpirePendingLocalPhoto(c.Handle.AiId, now, 15.0);
            int photoFilm = Hub.GetLocalPhotoFilm(c.Handle.AiId);
            Hub.SetClientGates(c.Handle.AiId, new AiGatesInfo
            {
                ScanLimit = scanLimit,
                ScanUsed = scanUsed,
                ScanRemaining = Math.Max(0, scanLimit - scanUsed),
                CanScan = player.IsAlive && scanUsed < scanLimit,
                ScannedDeviceIds = player.InvestigatedDeviceIds.ToList(),
                PhotoLimit = room.PhotoLimit,
                PhotoFilm = photoFilm,
                CanCapturePhoto = player.IsAlive && room.State == EGameState.Detective && photoFilm > 0,
                PhotosSubmitted = photoSubmitted,
                CanSubmitPhoto = player.IsAlive && room.State == EGameState.Trial && trial != null &&
                                 trial.State == ETrialState.Discuss && photoSubmitted < 1,
                IsAlive = player.IsAlive,
            });
        }

        public static bool TryAdd(string aiId, string name, int characterId, int capacity,
            out string createdAiId, out string error, out string text)
        {
            createdAiId = null;
            error = null;
            text = null;
            Init();
            if (!AiPlayersConfig.Enabled)
            {
                error = "disabled";
                text = "AI 玩家功能已在配置中关闭。";
                return false;
            }
            if (string.IsNullOrWhiteSpace(aiId))
                aiId = $"ai-{Guid.NewGuid():N}".Substring(0, 11);
            aiId = aiId.Trim();
            Hub.Register(aiId, name);
            if (!AiSession.TryCreate(Hub, aiId, name, characterId, capacity, out var handle, out error, out text))
            {
                Hub.Unregister(aiId);
                return false;
            }
            var client = new Client(handle, SpeedScaleFor(aiId));
            Clients[aiId] = client;
            Seed(client);
            createdAiId = aiId;
            return true;
        }

        public static bool TryRemove(string aiId, out string error, out string text)
        {
            error = null;
            text = null;
            var handle = AiSession.Find(aiId);
            if (handle == null)
            {
                error = "unknown ai";
                text = $"找不到 AI 玩家「{aiId}」。";
                return false;
            }
            if (Clients.TryGetValue(aiId, out var c) && c != null)
                AbortClient(c, "remove", sendStop: true);
            AiClientEntity.Destroy(handle);
            bool ok = AiSession.TryRemove(aiId, out error, out text);
            if (ok)
            {
                Clients.TryRemove(aiId, out _);
                Guard.Forget(aiId);
                Hub.Unregister(aiId);
            }
            return ok;
        }

        public static int RemoveAll(out int hubEntries)
        {
            hubEntries = 0;
            var room = GameRoom.Instance;
            if (room != null && room.State != EGameState.Lobby && room.State != EGameState.TotalResult)
                return 0;
            foreach (var c in Clients.Values.ToList())
                if (c != null) AbortClient(c, "removeAll", sendStop: true);
            int removed = AiSession.RemoveAll();
            foreach (var id in Clients.Keys.ToList())
            {
                Guard.Forget(id);
                Hub.Unregister(id);
            }
            Clients.Clear();
            hubEntries = removed;
            return removed;
        }

        public static bool TryStop(string aiId, out string error)
        {
            error = null;
            if (!Clients.TryGetValue(aiId, out var c))
            {
                error = "unknown ai";
                return false;
            }
            AbortClient(c, "stop", sendStop: true);
            return true;
        }

        public static bool TryPause(string aiId, bool paused, out string error)
        {
            error = null;
            if (!Clients.TryGetValue(aiId, out var c))
            {
                error = "unknown ai";
                return false;
            }
            c.Paused = paused;
            if (paused) AbortClient(c, "pause", sendStop: true);
            return true;
        }

        /// <summary>记录外部控制器心跳；可在 HTTP 线程调用。</summary>
        public static void ControllerHeartbeat()
        {
            Interlocked.Exchange(ref _controllerHeartbeatAt, Environment.TickCount);
            _controllerLeaseArmed = true;
            _controllerLeaseTripped = false;
        }

        /// <summary>暂停全部 AI 并停止移动，但保留合成玩家会话等待控制器重连。</summary>
        public static int SafeHold()
        {
            int count = 0;
            _controllerLeaseArmed = true;
            _controllerLeaseTripped = true;
            foreach (var client in Clients.Values.ToList())
            {
                if (client == null) continue;
                AbortClient(client, "控制器安全停机", sendStop: true);
                client.Paused = true;
                client.ControllerHeld = true;
                count++;
            }
            return count;
        }

        private static bool EnforceControllerLease()
        {
            if (!_controllerLeaseArmed || _controllerLeaseTripped || AiPlayersConfig.ControllerLeaseSeconds <= 0f)
                return false;
            long last = Interlocked.Read(ref _controllerHeartbeatAt);
            if (last == 0) return false;
            uint elapsed = unchecked((uint)Environment.TickCount - (uint)last);
            if (elapsed <= (uint)(AiPlayersConfig.ControllerLeaseSeconds * 1000f))
                return false;
            _controllerLeaseTripped = true;
            Log.Warn<AiPlayersConfig>("外部控制器心跳超时，已安全停止移动并暂停 AI 会话。");
            return true;
        }

        public static bool TryEnqueue(string aiId, AiIntent intent, out string error)
        {
            error = null;
            if (intent == null || string.IsNullOrWhiteSpace(intent.T))
            {
                error = "缺少意图类型";
                return false;
            }
            if (!AiPlayersConfig.Enabled)
            {
                error = "AI 玩家功能已关闭";
                return false;
            }
            if (!Clients.TryGetValue(aiId, out var c) || c == null)
            {
                error = $"找不到 AI「{aiId}」";
                return false;
            }
            if (c.Paused)
            {
                error = "AI 已暂停";
                return false;
            }
            if (string.Equals(intent.T, "stop", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(intent.T, "cancel", StringComparison.OrdinalIgnoreCase))
            {
                AbortClient(c, "stop", sendStop: true);
                Hub.AppendEvent(aiId, AiProtocol.EvIntent, new { id = intent.Id, t = intent.T, ok = true, reason = "已中止当前与排队意图" });
                return true;
            }
            if (string.Equals(intent.T, "moveTo", StringComparison.OrdinalIgnoreCase))
            {
                float tx = ReadFloat(intent.Data, "x", float.NaN);
                float ty = ReadFloat(intent.Data, "y", float.NaN);
                if (float.IsNaN(tx) || float.IsNaN(ty) || float.IsInfinity(tx) || float.IsInfinity(ty))
                {
                    error = "moveTo 缺少有效的 x/y";
                    return false;
                }
                AiGrid checkGrid = AiNavigator.Grid;
                if (checkGrid != null && !checkGrid.WorldToCell(tx, ty, out _, out _))
                {
                    error = "目标不在当前地图范围内";
                    return false;
                }
                // 控制器重连或持续移动重发时，同一目标幂等，新目标覆盖旧目标；不允许堆积移动队列。
                RemoveQueuedMoveTo(c);
                if (c.Current != null && string.Equals(c.Current.T, "moveTo", StringComparison.OrdinalIgnoreCase))
                {
                    if (c.Move != null && IsSameMoveTarget(c.Move, intent.Data)) return true;
                    var nonMoveQueue = new List<AiIntent>(c.Queue);
                    AbortClient(c, "移动目标已更新，覆盖旧移动", sendStop: c.Move != null);
                    for (int i = 0; i < nonMoveQueue.Count; i++) c.Queue.Enqueue(nonMoveQueue[i]);
                }
            }
            if (c.Queue.Count >= 128)
            {
                error = "意图队列已满";
                return false;
            }
            if (string.IsNullOrWhiteSpace(intent.Id))
                intent.Id = $"i{++c.IntentSeq}";
            c.Queue.Enqueue(intent);
            return true;
        }

        private static void RemoveQueuedMoveTo(Client client)
        {
            if (client == null || client.Queue.Count == 0) return;
            var keep = new List<AiIntent>();
            while (client.Queue.Count > 0)
            {
                AiIntent queued = client.Queue.Dequeue();
                if (queued != null && !string.Equals(queued.T, "moveTo", StringComparison.OrdinalIgnoreCase))
                    keep.Add(queued);
            }
            for (int i = 0; i < keep.Count; i++) client.Queue.Enqueue(keep[i]);
        }

        private static bool IsSameMoveTarget(MoveState move, JObject data)
        {
            if (move?.Destination == null) return false;
            float x = ReadFloat(data, "x", float.NaN);
            float y = ReadFloat(data, "y", float.NaN);
            if (float.IsNaN(x) || float.IsNaN(y)) return false;
            float dx = move.Destination.X - x;
            float dy = move.Destination.Y - y;
            return dx * dx + dy * dy < 4f;
        }

        public static AiStateResponse Snapshot(long since, bool includeEvents, string aiId)
        {
            var resp = Hub.Snapshot(since, aiId, includeEvents);
            foreach (var e in resp.Ais)
            {
                if (Clients.TryGetValue(e.AiId, out var c))
                    e.Paused = c.Paused;
            }
            return resp;
        }

        public static AiEventsResponse EventsSince(long since, string aiId) => Hub.EventsSince(since, aiId);

        public static bool TryCheckPhysicalReachable(string aiId, AiPoint target, out string error)
        {
            error = null;
            if (!Clients.TryGetValue(aiId, out Client client) || client?.Handle?.ClientEntity == null)
            {
                error = $"AI「{aiId}」没有可用于物理可达性校验的客户端实体";
                return false;
            }
            Vector3 position = client.Handle.ClientEntity.transform.position;
            return AiPhysicalNavigator.TryFindPath(
                client.Handle.ClientEntity, new AiPoint(position.x, position.y), target, out _, out error);
        }

        // ---- 初始化播种 ----

        private static void Seed(Client c)
        {
            var h = c.Handle;
            if (GameRoom.Instance != null)
                Hub.SeedPhase(GameRoom.Instance.State.ToString());
            var self = new AiSelfInfo
            {
                PlayerId = h.PlayerId,
                Name = h.Name,
                Color = "White",
                CharacterId = h.Player.CharacterId,
                Alive = h.Player.IsAlive,
                Ready = h.Player.Ready,
                Ghost = h.Player.PublicInfo.IsGhost,
                IsSpectator = h.Player.IsSpectator,
                CanUseItem = true,
                CanAttack = false,
                CanUseSkill = false,
                Speed = h.Player.PrivateInfo != null && h.Player.PrivateInfo.Speed > 0f ? h.Player.PrivateInfo.Speed : 560f,
                Pos = new AiPoint(h.Player.PublicInfo.Pos?.X ?? 0f, h.Player.PublicInfo.Pos?.Y ?? 0f),
                HandItemId = h.Player.PublicInfo.HandItemId,
                State = h.Player.PublicInfo.State.ToString(),
                EraseStack = h.Player.EraseStack,
                EraseSlotLimit = GameRoom.Instance.EraseSlotLimit,
                CanDestroyEvidence = h.Player.CanDestroyEvidence,
                Team = "white",
            };
            var players = new List<AiPlayerInfo>();
            var room = GameRoom.Instance;
            if (room != null)
            {
                foreach (var p in room.Players)
                {
                    if (p == null || p.PublicInfo == null) continue;
                    players.Add(new AiPlayerInfo
                    {
                        PlayerId = p.PublicInfo.PlayerId,
                        Name = p.Name,
                        CharacterId = p.CharacterId,
                        Alive = p.IsAlive,
                        Ghost = p.PublicInfo.IsGhost,
                        IsSpectator = p.IsSpectator,
                        IsDummy = p.IsDummy,
                        Visible = p.PublicInfo.PlayerId == h.PlayerId,
                        Pos = p.PublicInfo.PlayerId == h.PlayerId
                            ? new AiPoint(p.PublicInfo.Pos?.X ?? 0f, p.PublicInfo.Pos?.Y ?? 0f)
                            : null,
                        State = p.PublicInfo.State.ToString(),
                        HandItemId = p.PublicInfo.HandItemId,
                        LookLeft = p.PublicInfo.LookLeft,
                    });
                }
            }
            Hub.SeedSelf(h.AiId, self, players);
        }

        private static float SpeedScaleFor(string aiId)
        {
            var rng = new System.Random(aiId.GetHashCode());
            float jitter = (float)(rng.NextDouble() * 2.0 - 1.0) * Math.Max(0f, AiPlayersConfig.SpeedJitter);
            return Math.Max(0.5f, Math.Min(1f, AiPlayersConfig.SpeedFactor + jitter));
        }

        // ---- 队列与移动 ----

        private static void ProcessQueue(Client c, double now)
        {
            if (c.PendingPress != null) return;
            if (c.Current == null)
            {
                if (c.Queue.Count == 0) return;
                c.Current = c.Queue.Dequeue();
                c.WaitUntil = 0;
            }
            if (c.WaitUntil > now) return;
            var intent = c.Current;
            switch (intent.T)
            {
                case "moveTo":
                {
                    if (c.Move != null) return;
                    if (!TryStartMove(c, intent.Data, now, out string err))
                        Finish(c, false, err);
                    else if (c.Move == null)
                        Finish(c, true, null);
                    break;
                }
                case "wait":
                {
                    int ms = ReadInt(intent.Data, "ms", 300);
                    ms = Math.Max(0, Math.Min(ms, 600000));
                    if (c.WaitUntil <= 0)
                    {
                        c.WaitUntil = now + ms / 1000.0;
                        return;
                    }
                    Finish(c, true, null);
                    break;
                }
                default:
                {
                    var outcome = ExecuteOneShot(c, intent, now, out string reason);
                    if (outcome == Outcome.Deferred) return;
                    Finish(c, outcome == Outcome.Done, reason);
                    break;
                }
            }
        }

        private static void Finish(Client c, bool ok, string reason)
        {
            var intent = c.Current;
            c.Current = null;
            c.PendingPress = null;
            c.WaitUntil = 0;
            if (intent == null) return;
            if (!ok || !string.IsNullOrEmpty(reason))
            {
                Hub.AppendEvent(c.Handle.AiId, AiProtocol.EvIntent,
                    new { id = intent.Id, t = intent.T, ok, reason });
            }
            else
            {
                Hub.AppendEvent(c.Handle.AiId, AiProtocol.EvIntent,
                    new { id = intent.Id, t = intent.T, ok = true });
            }
        }

        private static void AbortClient(Client c, string reason, bool sendStop)
        {
            if (c == null) return;
            if (c.Move != null && sendStop)
            {
                try
                {
                    var entity = c.Handle?.ClientEntity;
                    var rb = entity?.Rigidbody;
                    if (rb != null) rb.linearVelocity = Vector2.zero;
                    AiPoint stopPos = new AiPoint(c.Move.Pos.X, c.Move.Pos.Y);
                    if (entity != null)
                    {
                        var pos = entity.transform.position;
                        stopPos = new AiPoint(pos.x, pos.y);
                    }
                    SendMove(c, stopPos, 0f, false, c.Move.LookLeft);
                }
                catch { }
            }
            CloseTablet(c);
            CancelPendingPress(c, reason);
            if (c.Current != null)
            {
                Hub.AppendEvent(c.Handle.AiId, AiProtocol.EvIntent,
                    new { id = c.Current.Id, t = c.Current.T, ok = false, reason });
            }
            c.Move = null;
            c.Current = null;
            c.Queue.Clear();
            c.WaitUntil = 0;
        }

        private static void CancelPendingPress(Client c, string reason)
        {
            if (c == null || c.PendingPress == null) return;
            c.PendingPress = null;
            if (c.Current != null && c.Current.T == "press")
                Finish(c, false, reason);
        }

        // ---- press 上下文（E=Interact，Q=Special；0.2.4 KeyBindings.cs:13-14 默认键） ----

        private static string SelfState(Client c)
        {
            if (c != null && Hub.TryGetSelf(c.Handle.AiId, out var self) && !string.IsNullOrEmpty(self.State))
                return self.State;
            var player = c?.Handle?.Player;
            return player?.PublicInfo != null ? player.PublicInfo.State.ToString() : "";
        }

        private static string DevState(AiDeviceInfo dev)
            => dev?.StateList != null && dev.StateList.Count > 0 ? $"{dev.StateList[0]}" : "?";

        private static Outcome PressInject(Client c, IMessage message, out string reason)
            => Inject(c.Handle, message, out reason) ? Outcome.Done : Outcome.Failed;

        private static Outcome SchedulePendingPress(Client c, double now, IMessage message, string label, out string reason)
            => SchedulePendingPress(c, now, message, PressScanDelaySeconds, label, out reason);

        private static Outcome SchedulePendingPress(Client c, double now, IMessage message,
            double delaySeconds, string label, out string reason)
        {
            reason = null;
            double due = now + Math.Max(0.05, delaySeconds);
            c.PendingPress = new PendingPress { Message = message, DueAt = due, Reason = label };
            c.WaitUntil = due;
            return Outcome.Deferred;
        }

        /// <summary>侦探阶段普通设备扫描门禁：存活/非旁观、该设备尚未扫描、仍有扫描次数（0.2.4 Device.cs:95-116）。</summary>
        private static bool CanPressScan(Client c, int deviceId, out string reason)
        {
            reason = null;
            var player = c.Handle.Player;
            if (!player.IsAlive || player.PublicInfo.IsGhost || player.IsSpectator)
            {
                reason = "只有存活且非旁观的 AI 可以扫描设备";
                return false;
            }
            if (player.InvestigatedDeviceIds.Contains(deviceId))
            {
                reason = $"设备 #{deviceId} 已经扫描过";
                return false;
            }
            var room = GameRoom.Instance;
            int limit = (room != null ? room.ScanLimit : 0) +
                        (player.BuffComponent != null && player.BuffComponent.HasBuff(EBuffType.ScanUp) ? 3 : 0);
            if (player.InvestigatedDeviceIds.Count >= limit)
            {
                reason = $"本局扫描次数已用尽（{player.InvestigatedDeviceIds.Count}/{limit}）";
                return false;
            }
            return true;
        }

        private static Outcome TryExecutePress(Client c, JObject d, double now, out string reason)
        {
            reason = null;
            if (c?.Handle?.Player?.PublicInfo == null) { reason = "AI 玩家不存在"; return Outcome.Failed; }
            string key = (ReadString(d, "key") ?? "").Trim().ToUpperInvariant();
            if (key != "E" && key != "Q") { reason = "press.key 必须是 E 或 Q"; return Outcome.Failed; }
            var player = c.Handle.Player;
            if (!player.IsAlive || player.PublicInfo.IsGhost || player.IsSpectator)
            {
                reason = "只有存活的非旁观者可以执行 press";
                return Outcome.Failed;
            }
            if (c.PendingPress != null) { reason = "已有待发送的延迟按键，请等待或中止"; return Outcome.Failed; }
            var targetToken = d != null ? d["targetId"] : null;
            bool hasTargetId = targetToken != null && targetToken.Type != JTokenType.Null;
            int targetId = ReadInt(d, "targetId", 0);
            if (hasTargetId && targetId <= 0) { reason = "press.targetId 必须是正整数"; return Outcome.Failed; }
            if (AiPlayersConfig.ExecutionMode == AiExecutionMode.FastLocal && hasTargetId)
            {
                if (!Hub.TryGetDevice(c.Handle.AiId, targetId, out AiDeviceInfo direct) || direct == null)
                {
                    reason = $"FastLocal 目标 #{targetId} 不在该 AI 已观察到的设备中";
                    return Outcome.Failed;
                }
                return key == "E" ? PressContextE(c, direct, d, now, out reason) : PressContextQ(c, direct, out reason);
            }
            var ctx = BuildPromptContext(c);
            if (ctx == null)
            {
                reason = "无法构建 AI 原版提示上下文";
                return Outcome.Failed;
            }
            ctx.DesiredDeviceId = hasTargetId ? targetId : 0;
            if (!AiPromptScope.TrySelect(ctx, out var hit) || hit?.Device == null)
            {
                reason = string.IsNullOrEmpty(AiPromptScope.LastFailure)
                    ? "原版靠近提示未选中任何可交互目标，或提示代理补丁不可用"
                    : AiPromptScope.LastFailure;
                return Outcome.Failed;
            }
            if (hasTargetId && hit.DeviceId != targetId)
            {
                reason = $"显式目标 #{targetId} 未通过原版靠近提示校验：当前选中 #{hit.DeviceId}（{hit.Device.DeviceType}）";
                return Outcome.Failed;
            }
            if (key == "E" && !hit.CanInteract)
            {
                reason = $"原版提示不允许 E：目标 #{hit.DeviceId}（{hit.Device.DeviceType}）提示文本「{hit.InteractText}」，IsActiveInteractKey=false 或文本为空";
                return Outcome.Failed;
            }
            if (key == "Q" && !hit.CanSabotage && !hit.CanDetectiveUse)
            {
                reason = $"原版提示不允许 Q：目标 #{hit.DeviceId}（{hit.Device.DeviceType}）破坏提示「{hit.SabotageText}」、侦探提示「{hit.DetectiveUseText}」，均不可用";
                return Outcome.Failed;
            }
            AiDeviceInfo target;
            if (!Hub.TryGetDevice(c.Handle.AiId, hit.DeviceId, out target) || target == null)
            {
                reason = $"原版提示目标 #{hit.DeviceId} 不在该 AI 已观察到的设备/尸体中";
                return Outcome.Failed;
            }
            return key == "E" ? PressContextE(c, target, d, now, out reason) : PressContextQ(c, target, out reason);
        }

        private static AiPromptContext BuildPromptContext(Client c)
        {
            var h = c?.Handle;
            var p = h?.Player;
            if (h == null || p?.PublicInfo == null) return null;
            PosInfo pos = p.PublicInfo.Pos;
            AiSelfInfo self = null;
            Hub.TryGetSelf(h.AiId, out self);
            float px = pos != null ? pos.X : (self?.Pos?.X ?? 0f);
            float py = pos != null ? pos.Y : (self?.Pos?.Y ?? 0f);
            var room = GameRoom.Instance;
            int scanLimit = (room != null ? room.ScanLimit : 0) +
                            (p.BuffComponent != null && p.BuffComponent.HasBuff(EBuffType.ScanUp) ? 3 : 0);
            int scanUsed = p.InvestigatedDeviceIds != null ? p.InvestigatedDeviceIds.Count : 0;
            bool darkness = false;
            if (Hub.TryGetIsLight(h.AiId, out bool isLight)) darkness = !isLight;
            int weaponId = 0;
            try { if (p.Weapon?.Info != null) weaponId = p.Weapon.Info.DataId; } catch { }
            string aiId = h.AiId;
            return new AiPromptContext
            {
                AiId = aiId,
                PlayerId = p.PublicInfo.PlayerId,
                Position = new Vector2(px, py),
                Color = p.Color,
                PlayerState = p.PublicInfo.State,
                HandItemId = p.PublicInfo.HandItemId,
                HasTablet = c.TabletOpen,
                WeaponDataId = weaponId,
                IsAlive = p.IsAlive,
                IsSpectator = p.IsSpectator,
                IsGhost = p.PublicInfo.IsGhost,
                GameState = room != null ? room.State : EGameState.NoneState,
                Darkness = darkness,
                IsUnlimitedScan = !p.IsAlive && !p.IsSpectator,
                WeaponPickupLocked = false,
                RemainDeviceScan = Math.Max(0, scanLimit - scanUsed),
                Filter = dev => dev != null && Hub.TryGetDevice(aiId, dev.ID, out _),
            };
        }

        private static Outcome PressContextE(Client c, AiDeviceInfo dev, JObject data, double now, out string reason)
        {
            reason = null;
            var player = c.Handle.Player;
            string phase = Hub.Phase;
            string type = dev.Type ?? "";
            string selfState = SelfState(c);

            if (type == "Door")
            {
                if (phase != "Survive")
                {
                    reason = phase == "Detective" ? "侦探阶段不能用 E 开关门" : $"当前阶段 {phase} 不能交互门";
                    return Outcome.Failed;
                }
                if (dev.StateList != null && dev.StateList.Count > 0 && dev.StateList[0] == 2)
                {
                    reason = $"门 #{dev.DeviceId} 处于上锁状态（Door.cs:304 客户端同样不发包）";
                    return Outcome.Failed;
                }
                return PressInject(c, new C_INTERACT_DOOR { DoorId = dev.DeviceId }, out reason);
            }
            if (type == "Mission" && dev.MissionType == 37 &&
                dev.StateList != null && dev.StateList.Count > 0 && dev.StateList[0] != 0)
            {
                if (AiPlayersConfig.ExecutionMode == AiExecutionMode.FastLocal)
                    return PressInject(c, new C_INTERACT_MISSION { MissionId = dev.DeviceId }, out reason);
                double morseDelay = AiInteractionTiming.MorseCompletionDelay(c.Rng.NextDouble());
                return SchedulePendingPress(c, now, new C_INTERACT_MISSION { MissionId = dev.DeviceId },
                    morseDelay, "摩斯机从开始到提交总耗时约 10±5 秒", out reason);
            }
            if (type == "Mission" && dev.MissionType == 1 &&
                dev.StateList != null && dev.StateList.Count > 0 && dev.StateList[0] == 2)
            {
                if (AiPlayersConfig.ExecutionMode != AiExecutionMode.FastLocal)
                {
                    reason = "手术缝合小游戏尚未实现，Faithful 模式拒绝直接发送 C_INTERACT_MISSION";
                    return Outcome.Failed;
                }
            }
            if (type == "Corpse")
            {
                if (phase == "Survive")
                {
                    if (selfState == "Hide" || selfState == "Sit")
                    {
                        reason = $"当前状态 {selfState} 不能报告尸体";
                        return Outcome.Failed;
                    }
                    return PressInject(c, new C_INTERACT_CORPSE { CorpseId = dev.DeviceId }, out reason);
                }
                if (phase == "Detective")
                {
                    // 真人按 E 后 StartScanning(2f) 才发 C_SCAN_DEVICE（0.2.4 DeviceBase.cs:669-675）；不等待任务结果。
                    return SchedulePendingPress(c, now, new C_SCAN_DEVICE { DeviceId = dev.DeviceId },
                        $"扫描尸体 #{dev.DeviceId}（2 秒延迟）", out reason);
                }
                reason = $"当前阶段 {phase} 不能用 E 处理尸体（生存阶段报告，侦探阶段扫描）";
                return Outcome.Failed;
            }
            if (type == "Cabinet")
            {
                bool exiting = selfState == "Hide";
                if (phase != "Survive" && !(phase == "Detective" && exiting))
                {
                    reason = phase == "Detective" ? "侦探阶段只有藏在柜中时才能用 E 出来" : $"当前阶段 {phase} 不能交互柜子";
                    return Outcome.Failed;
                }
                // Cabinet.cs:91-100：ExitCabinet 当自身 State==Hide，否则 HideCabinet；字段 CabinetId + Type。
                return PressInject(c, new C_INTERACT_CABINET
                {
                    CabinetId = dev.DeviceId,
                    Type = exiting ? ECabinetInteractType.ExitCabinet : ECabinetInteractType.HideCabinet,
                }, out reason);
            }
            if (type == "ItemHolder")
            {
                if (phase != "Survive")
                {
                    reason = $"掉落物只能生存阶段用 E 拾取（当前 {phase}）";
                    return Outcome.Failed;
                }
                if (selfState == "Hide" || selfState == "Sit" || selfState == "Carry")
                {
                    reason = $"当前状态 {selfState} 不能拾取物品";
                    return Outcome.Failed;
                }
                // C_ACQUIRE_ITEM.ItemId = ItemHolder 的 DeviceId（ItemHolder.cs:52；服务端 ItemManager.cs:176-188 按 holder DeviceId 查 ItemHolders）。
                return PressInject(c, new C_ACQUIRE_ITEM { ItemId = dev.DeviceId }, out reason);
            }
            if (phase == "Detective")
            {
                if (dev.Bubble == -1)
                {
                    if (!CanPressScan(c, dev.DeviceId, out reason)) return Outcome.Failed;
                    return SchedulePendingPress(c, now, new C_SCAN_DEVICE { DeviceId = dev.DeviceId },
                        $"扫描设备 #{dev.DeviceId}（{type}，2 秒延迟）", out reason);
                }
                reason = $"侦探阶段设备 #{dev.DeviceId}（{type}）不是可扫描目标（bubble={dev.Bubble}），E 不可用";
                return Outcome.Failed;
            }
            if (phase != "Survive")
            {
                reason = $"当前阶段 {phase} 不能用 E 与设备 #{dev.DeviceId}（{type}）交互";
                return Outcome.Failed;
            }
            switch (type)
            {
                case "Fusebox":
                    reason = "E 对电箱需要 10 秒读条修复（Fusebox.cs:41-63），press 不直接发 C_INTERACT_FUSEBOX；修复用 repair/repairFusebox，剪断用 interact kind=sabotageFusebox";
                    return Outcome.Failed;
                case "Vent":
                    reason = "通风管走 Q 上下文（Vent.cs:55-61 → C_INTERACT_VENT EnterVent/ExitVent），press 暂未支持 Q Vent";
                    return Outcome.Failed;
                case "Mirror":
                    reason = "镜子是自动交互设备（AutoInteract），无需 E";
                    return Outcome.Failed;
                case "Armory":
                {
                    if (player.Color != EPlayerColor.White)
                    {
                        reason = "军械库 E（AcquireWeapon）仅白方可用；黑幕拿刀走 Q，press 暂未支持";
                        return Outcome.Failed;
                    }
                    if (dev.StateList == null || dev.StateList.Count == 0 || dev.StateList[0] != 1)
                    {
                        reason = $"军械库当前不可拿取（state={DevState(dev)}）";
                        return Outcome.Failed;
                    }
                    return PressInject(c, new C_INTERACT_ARMORY { ArmoryId = dev.DeviceId, Type = EArmoryInteractType.AcquireWeapon }, out reason);
                }
                case "ChatDevice":
                {
                    if (dev.StateList != null && dev.StateList.Count > 0 && dev.StateList[0] != 0 &&
                        dev.StateList[0] != player.PublicInfo.PlayerId)
                    {
                        reason = "发信机已被其他玩家占用";
                        return Outcome.Failed;
                    }
                    if (!BuildInteract(c.Handle, dev.DeviceId, false, out var chatMsg, out reason))
                        return Outcome.Failed;
                    if (!Inject(c.Handle, chatMsg, out reason)) return Outcome.Failed;
                    c.OccupiedChatDeviceId = dev.DeviceId;
                    Hub.SetOccupiedChatDevice(c.Handle.AiId, dev.DeviceId);
                    return Outcome.Done;
                }
            }
            // 其余普通设备沿用 BuildInteract 的 C_INTERACT_<TYPE> 映射（含 Mission/Lever/Warp/Computer/Charger/Boiler/Storage/Craft 等）。
            if (!BuildInteract(c.Handle, dev.DeviceId, false, out var msg, out reason))
                return Outcome.Failed;
            if (msg is C_INTERACT_STORAGE storage)
                storage.Index = ReadInt(data, "index", 0);
            else if (msg is C_INTERACT_CANCER cancer)
                cancer.Index = ReadInt(data, "index", 0);
            else if (msg is C_INTERACT_MUSHROOM mushroom)
                mushroom.Index = ReadInt(data, "index", 0);
            else if (msg is C_INTERACT_MINER miner)
                miner.Color = ReadInt(data, "color", 0);
            return PressInject(c, msg, out reason);
        }

        private static Outcome PressContextQ(Client c, AiDeviceInfo dev, out string reason)
        {
            reason = null;
            var player = c.Handle.Player;
            string phase = Hub.Phase;
            string type = dev.Type ?? "";
            if (phase != "Survive")
            {
                reason = $"Q 上下文当前仅支持生存阶段（当前 {phase}）";
                return Outcome.Failed;
            }
            if (type == "Corpse")
            {
                if (player.Color != EPlayerColor.Black)
                {
                    reason = "Q 搬运尸体按任务仅对 Black 开放；Dark/White 暂未开通";
                    return Outcome.Failed;
                }
                if (SelfState(c) == "Carry")
                {
                    reason = "当前已经抱着尸体";
                    return Outcome.Failed;
                }
                return PressInject(c, new C_CARRY_CORPSE { CorpseId = dev.DeviceId }, out reason);
            }
            bool blackTeam = player.Color == EPlayerColor.Black || player.Color == EPlayerColor.Dark;
            if (!blackTeam)
            {
                reason = "Q 无可用上下文：只有黑/黑幕可以破坏证据，只有 Black 可以搬运尸体";
                return Outcome.Failed;
            }
            string state = SelfState(c);
            if (state == "Hide" || state == "Sit" || state == "Carry" || state == "Mining" || state == "FishingState")
            {
                reason = $"当前状态 {state} 不能破坏证据";
                return Outcome.Failed;
            }
            if (!player.CanDestroyEvidence)
            {
                reason = "破坏证据冷却中或当前不可用（CanDestroyEvidence=false）";
                return Outcome.Failed;
            }
            if (type == "Fusebox")
            {
                reason = "电箱不是可破坏证据目标（服务端 Device.cs:254-259 直接忽略）";
                return Outcome.Failed;
            }
            if (!Hub.HasKnownDestroyableClue(c.Handle.AiId, dev.DeviceId))
            {
                reason = $"无法判定设备 #{dev.DeviceId}（{type}）为可破坏证据目标：该 AI 未观察到它的可破坏线索";
                return Outcome.Failed;
            }
            return PressInject(c, new C_DESTROY_EVIDENCE { DeviceId = dev.DeviceId }, out reason);
        }

        private static bool IsTabletPhase(string phase)
            => phase == "Lobby" || phase == "Survive" || phase == "Detective";

        private static bool IsBlackTeam(Server.Game.Player player)
            => player != null && (player.Color == EPlayerColor.Black || player.Color == EPlayerColor.Dark);

        /// <summary>关闭平板；仅当手持仍是 4001 时发 ChangeHandItem -1，手持其他物品不覆盖。</summary>
        private static void CloseTablet(Client c)
        {
            if (c == null || !c.TabletOpen) return;
            c.TabletOpen = false;
            var player = c.Handle?.Player;
            if (player?.PublicInfo != null && player.PublicInfo.HandItemId == TabletHandItemId && c.Handle.Session != null)
                Inject(c.Handle, new C_MODIFY_PLAYER { Type = EModifyPlayerEvent.ChangeHandItem, Value = -1 }, out _);
        }

        private static bool TryToggleTablet(Client c, JObject d, out string reason)
        {
            reason = null;
            var player = c?.Handle?.Player;
            if (player?.PublicInfo == null) { reason = "AI 玩家不存在"; return false; }
            string phase = Hub.Phase;
            if (!IsTabletPhase(phase)) { reason = "平板只能在 Lobby/Survive/Detective 阶段开合"; return false; }
            if (!player.IsAlive || player.PublicInfo.IsGhost || player.IsSpectator) { reason = "只有存活 AI 可以开合平板"; return false; }
            bool wantOpen = !c.TabletOpen;
            var openToken = d != null ? d["open"] : null;
            if (openToken != null && openToken.Type != JTokenType.Null) wantOpen = ReadBool(d, "open", wantOpen);
            if (wantOpen)
            {
                if (!c.TabletOpen)
                {
                    // 与客户端 RefreshTabletHand 同规则：手为空且未抱尸才把持有物设为 4001；手持他物不覆盖。
                    if (player.PublicInfo.HandItemId <= 0 && player.PublicInfo.State != EPlayerState.Carry)
                    {
                        if (!Inject(c.Handle, new C_MODIFY_PLAYER { Type = EModifyPlayerEvent.ChangeHandItem, Value = TabletHandItemId }, out reason))
                            return false;
                    }
                    c.TabletOpen = true;
                }
                return true;
            }
            c.TabletOpen = false;
            if (player.PublicInfo.HandItemId == TabletHandItemId)
                Inject(c.Handle, new C_MODIFY_PLAYER { Type = EModifyPlayerEvent.ChangeHandItem, Value = -1 }, out _);
            return true;
        }

        private static bool CanSeeInVision(Server.Game.Player self, Server.Game.Player other)
        {
            if (self?.PublicInfo == null || other?.PublicInfo == null) return false;
            if (other.PublicInfo.PlayerId == self.PublicInfo.PlayerId) return false;
            if (!other.IsAlive || other.PublicInfo.IsGhost || other.IsSpectator) return false;
            if (other.PublicInfo.State == EPlayerState.Hide) return false;
            return true;
        }

        /// <summary>
        /// 主线程按服务端公开的存活/位置计算每个 AI 的合法可见玩家集合并下发 Hub。
        /// 白方与未开平板的一般视野：自身所在区域为亮区时取主相机正交矩形，暗区取自身 234 半径；
        /// Hide/旁观者/死亡不可见；亮区主相机为空或区域未知时保守只可见自己。
        /// 黑/黑幕在允许阶段且存活、平板打开时 SeeAll，可看全部存活非旁观者的位置（含 Hide）。
        /// </summary>
        private static void UpdateClientVisibility(Client c, string phase)
        {
            var player = c?.Handle?.Player;
            var room = GameRoom.Instance;
            if (player?.PublicInfo == null || room == null) return;
            bool alive = player.IsAlive && !player.PublicInfo.IsGhost && !player.IsSpectator;
            bool tabletAllowed = IsTabletPhase(phase);
            bool seeAll = c.TabletOpen && tabletAllowed && alive && IsBlackTeam(player);
            var visible = new List<int>();
            int selfId = player.PublicInfo.PlayerId;
            if (selfId > 0) visible.Add(selfId);
            if (seeAll)
            {
                foreach (var p in room.Players)
                {
                    if (p?.PublicInfo == null) continue;
                    int pid = p.PublicInfo.PlayerId;
                    if (pid <= 0 || pid == selfId) continue;
                    if (!p.IsAlive || p.PublicInfo.IsGhost || p.IsSpectator) continue;
                    visible.Add(pid);
                }
            }
            else if (alive)
            {
                PosInfo selfPos = player.PublicInfo.Pos;
                Server.Game.Area area = selfPos != null && AreaManager.Instance != null ? AreaManager.Instance.GetArea(selfPos) : null;
                if (area != null && area.IsLight)
                {
                    Camera cam = Camera.main;
                    if (cam != null && cam.orthographic)
                    {
                        // 以该 AI 自己的位置为取景中心，不能用房主相机的位置；z 只用于保持相机深度。
                        Vector3 center = new Vector3(selfPos.X, selfPos.Y, cam.transform.position.z);
                        float halfH = cam.orthographicSize;
                        float halfW = halfH * Mathf.Max(0.01f, cam.aspect);
                        foreach (var p in room.Players)
                        {
                            if (!CanSeeInVision(player, p)) continue;
                            PosInfo pos = p.PublicInfo.Pos;
                            if (pos == null) continue;
                            if (Mathf.Abs(pos.X - center.x) <= halfW && Mathf.Abs(pos.Y - center.y) <= halfH)
                                visible.Add(p.PublicInfo.PlayerId);
                        }
                    }
                }
                else if (area != null && selfPos != null)
                {
                    float radius2 = DarkVisionRadius * DarkVisionRadius;
                    foreach (var p in room.Players)
                    {
                        if (!CanSeeInVision(player, p)) continue;
                        PosInfo pos = p.PublicInfo.Pos;
                        if (pos == null) continue;
                        float dx = pos.X - selfPos.X, dy = pos.Y - selfPos.Y;
                        if (dx * dx + dy * dy <= radius2) visible.Add(p.PublicInfo.PlayerId);
                    }
                }
            }
            Hub.SetClientVisibility(c.Handle.AiId, visible, seeAll, c.TabletOpen, tabletAllowed);
        }

        private static bool TryStartMove(Client c, JObject data, double now, out string error)
        {
            error = null;
            float tx = ReadFloat(data, "x", float.NaN);
            float ty = ReadFloat(data, "y", float.NaN);
            if (float.IsNaN(tx) || float.IsNaN(ty))
            {
                error = "moveTo 缺少 x/y";
                return false;
            }
            string phase = Hub.Phase;
            if (phase == "Trial" || phase == "TotalResult" || phase == "PickCharacter")
            {
                error = $"当前阶段 {phase} 不能进行生存移动";
                return false;
            }
            if (AiPlayersConfig.ExecutionMode == AiExecutionMode.FastLocal)
            {
                AiGrid grid = AiNavigator.Grid;
                if (grid == null || !grid.TryValidatePoint(tx, ty, 224f, out AiPoint candidate, out error))
                    return false;
                SendMove(c, candidate, 0f, false, false);
                c.Move = null;
                return true;
            }
            var entity = c.Handle?.ClientEntity;
            if (!AiPlayersConfig.UseClientEntity || entity == null || entity.Rigidbody == null)
            {
                error = "AI 客户端物理实体未就绪，拒绝无碰撞回退移动";
                return false;
            }
            var entityPos = entity.transform.position;
            AiPoint from = new AiPoint(entityPos.x, entityPos.y);
            AiPoint requested = new AiPoint(tx, ty);
            if (!AiPhysicalNavigator.TryFindPath(entity, from, requested, out var path, out error))
                return false;
            AiPoint destination = path[path.Count - 1];
            var routeText = new System.Text.StringBuilder();
            for (int i = 0; i < path.Count; i++)
            {
                if (i > 0) routeText.Append(" -> ");
                routeText.Append('(').Append(path[i].X.ToString("0")).Append(',').Append(path[i].Y.ToString("0")).Append(')');
            }
            Log.Info<AiPlayersConfig>(
                $"AI「{c.Handle.AiId}」接受物理路线：起点=({from.X:F0},{from.Y:F0}) 终点=({tx:F0},{ty:F0}) " +
                $"实到=({destination.X:F0},{destination.Y:F0}) 格数={AiPhysicalNavigator.LastCellCount} " +
                $"吸附={(AiPhysicalNavigator.LastGoalAdjusted ? "是" : "否")} 段数={path.Count} [{routeText}]");
            AiPoint first = path[0];
            float dx = first.X - from.X;
            float dy = first.Y - from.Y;
            if (dx * dx + dy * dy < 4f && path.Count == 1)
            {
                c.Move = null;
                return true;
            }
            float speed = 560f;
            if (Hub.TryGetSelf(c.Handle.AiId, out var current) && current.Speed > 0f)
                speed = current.Speed;
            else if (c.Handle.Player.PrivateInfo != null && c.Handle.Player.PrivateInfo.Speed > 0f)
                speed = c.Handle.Player.PrivateInfo.Speed;
            // 以物理实体当前位置为起点，不按服务端快照把实体拉回/瞬移；移动只由刚体推进。
            c.EntityDrivesMove = true;
            c.Move = new MoveState
            {
                Points = path,
                Index = 0,
                Pos = new AiPoint(from.X, from.Y),
                Destination = destination,
                Speed = Math.Max(100f, speed * c.SpeedScale),
                LastTick = now,
                ProgressAt = now,
                BestDistance = float.MaxValue,
                NextSend = now,
                LookLeft = c.Move?.LookLeft ?? false,
            };
            return true;
        }

        private static void TickMove(Client c, double now)
        {
            var m = c.Move;
            if (m == null) return;
            if (c.EntityDrivesMove)
            {
                TickEntityMove(c, m, now);
                return;
            }
            double elapsed = now - m.LastTick;
            m.LastTick = now;
            if (elapsed < 0) elapsed = 0;
            if (elapsed > 0.1) elapsed = 0.1;
            float budget = (float)(m.Speed * elapsed);
            while (budget > 0f && m.Index < m.Points.Count)
            {
                var target = m.Points[m.Index];
                float dx = target.X - m.Pos.X;
                float dy = target.Y - m.Pos.Y;
                float dist = (float)Math.Sqrt(dx * dx + dy * dy);
                if (dist <= budget)
                {
                    m.Pos.X = target.X;
                    m.Pos.Y = target.Y;
                    budget -= dist;
                    m.Index++;
                    if (Math.Abs(dx) > 0.1f) m.LookLeft = dx < 0f;
                }
                else
                {
                    float k = budget / dist;
                    m.Pos.X += dx * k;
                    m.Pos.Y += dy * k;
                    if (Math.Abs(dx) > 0.1f) m.LookLeft = dx < 0f;
                    budget = 0f;
                }
            }
            bool done = m.Index >= m.Points.Count;
            if (done || now >= m.NextSend)
            {
                SendMove(c, m.Pos, done ? 0f : m.Speed, !done, m.LookLeft);
                m.NextSend = now + 0.1;
            }
            if (done)
            {
                c.Move = null;
                if (c.Current != null && c.Current.T == "moveTo")
                {
                    // 到达校验：以服务端确认的位置为准。偏差过大说明路径被阻挡、
                    // 包被丢弃或服务端把位置纠正回退，不能报告成功。
                    if (TryGetConfirmedPosition(c, out var confirmed))
                    {
                        var target = m.Points[m.Points.Count - 1];
                        float dx = confirmed.X - target.X;
                        float dy = confirmed.Y - target.Y;
                        float off = (float)Math.Sqrt(dx * dx + dy * dy);
                        if (off > ArriveTolerance)
                        {
                            Finish(c, false, $"未到达目标：偏差 {off:F0}（被阻挡或服务端纠正）");
                            return;
                        }
                    }
                    Finish(c, true, null);
                }
            }
        }

        // 实体驱动移动：把意图转成原版 Rigidbody2D 速度，由共享的 Physics2D 解算碰撞，
        // 再从实体实际位置发 C_MOVE。服务端只校验地图区域，客户端物理是唯一防线。
        private static void TickEntityMove(Client c, MoveState m, double now)
        {
            var entity = c.Handle?.ClientEntity;
            var rb = entity?.Rigidbody;
            if (entity == null || rb == null)
            {
                // 物理实体不可用时必须停止，绝不回退到无碰撞的坐标推进。
                Log.Warn<AiPlayersConfig>($"AI「{c.Handle?.AiId}」客户端实体不可用，已停止移动");
                var live = c.Handle?.Player?.PublicInfo?.Pos;
                if (live != null) SendMove(c, new AiPoint(live.X, live.Y), 0f, false, m.LookLeft);
                c.Move = null;
                Finish(c, false, "客户端物理实体不可用，已禁止无碰撞回退");
                return;
            }
            Vector3 pos = entity.transform.position;
            if (m.Index >= m.Points.Count)
            {
                rb.linearVelocity = Vector2.zero;
                // 到达终点必须立即发停止包，不能等限频窗口：
                // 否则最后一条 C_MOVE 仍是 isMove=true，远程镜像会原地不停走。
                SendMove(c, new AiPoint(pos.x, pos.y), 0f, false, m.LookLeft);
                c.Move = null;
                if (c.Current != null && c.Current.T == "moveTo") Finish(c, true, null);
                return;
            }
            var target = m.Points[m.Index];
            float dx = target.X - pos.x;
            float dy = target.Y - pos.y;
            float dist = (float)Math.Sqrt(dx * dx + dy * dy);
            // 所有节点都按同一几何契约换向，避免提前转弯切入未经净空复核的墙角。
            bool finalPoint = m.Index >= m.Points.Count - 1;
            if (dist <= 2f)
            {
                m.Index++;
                rb.linearVelocity = Vector2.zero;
                if (finalPoint)
                {
                    SendMove(c, new AiPoint(pos.x, pos.y), 0f, false, m.LookLeft);
                    c.Move = null;
                    if (c.Current != null && c.Current.T == "moveTo") Finish(c, true, null);
                    return;
                }
                if (m.Index < m.Points.Count)
                {
                    AiPoint next = m.Points[m.Index];
                    float ndx = next.X - pos.x;
                    float ndy = next.Y - pos.y;
                    m.BestDistance = (float)Math.Sqrt(ndx * ndx + ndy * ndy);
                    m.ProgressAt = now;
                }
                return;
            }
            float inv = 1f / Math.Max(dist, 0.001f);
            Vector2 desired = new Vector2(dx * inv, dy * inv);
            float physicsStep = Mathf.Max(Time.fixedDeltaTime, 0.001f);
            float moveSpeed = Mathf.Min(m.Speed, dist / physicsStep);
            rb.WakeUp();
            rb.linearVelocity = desired * moveSpeed;
            if (Math.Abs(dx) > 0.1f) m.LookLeft = dx < 0f;
            if (now >= m.NextSend)
            {
                SendMove(c, new AiPoint(pos.x, pos.y), moveSpeed, true, m.LookLeft);
                m.NextSend = now + 0.1;
            }
            if (m.BestDistance == float.MaxValue) m.BestDistance = dist;
            if (dist + 2f < m.BestDistance)
            {
                m.BestDistance = dist;
                m.ProgressAt = now;
            }
            // 正常路线应由净空图保证无碰撞；停滞只说明碰撞状态变化，重规划一次仍失败就明确报错。
            float movedX = pos.x - m.Pos.X;
            float movedY = pos.y - m.Pos.Y;
            float moved = (float)Math.Sqrt(movedX * movedX + movedY * movedY);
            if (moved > 0.5f)
            {
                m.Pos = new AiPoint(pos.x, pos.y);
                m.LastTick = now;
            }
            else if (now - m.LastTick > 2.0)
            {
                if (TryReplanPhysical(c, m, now))
                {
                    rb.linearVelocity = Vector2.zero;
                    return;
                }
                rb.linearVelocity = Vector2.zero;
                // 停滞/被挡结束时同样强制发停止包，不能只清本地刚体速度。
                SendMove(c, new AiPoint(pos.x, pos.y), 0f, false, m.LookLeft);
                c.Move = null;
                Finish(c, false,
                    $"blocked：实体移动停滞（目标=({target.X:F0},{target.Y:F0}) 速度={m.Speed:F0} " +
                    $"body={rb.bodyType} constraints={rb.constraints} simulated={rb.simulated} " +
                    $"接触={DescribeNearbyColliders(entity)}）");
            }
            else if (now - m.ProgressAt > 12.0)
            {
                if (TryReplanPhysical(c, m, now))
                {
                    rb.linearVelocity = Vector2.zero;
                    return;
                }
                rb.linearVelocity = Vector2.zero;
                SendMove(c, new AiPoint(pos.x, pos.y), 0f, false, m.LookLeft);
                c.Move = null;
                Finish(c, false, "blocked：局部绕障超时，未取得向目标推进");
            }
        }

        private static bool TryReplanPhysical(Client c, MoveState m, double now)
        {
            if (c?.Handle?.ClientEntity == null || m == null || m.Replans >= 1) return false;
            var entity = c.Handle.ClientEntity;
            Vector3 p = entity.transform.position;
            AiPoint from = new AiPoint(p.x, p.y);
            if (!AiPhysicalNavigator.TryFindPath(entity, from, m.Destination, out List<AiPoint> path, out _) ||
                path == null || path.Count == 0)
                return false;
            m.Points = path;
            m.Index = 0;
            m.Pos = new AiPoint(p.x, p.y);
            m.BestDistance = float.MaxValue;
            m.ProgressAt = now;
            m.LastTick = now;
            m.NextSend = now;
            m.Replans++;
            Log.Info<AiPlayersConfig>(
                $"AI「{c.Handle.AiId}」按当前碰撞状态重规划第 {m.Replans} 次，新路径 {m.Points.Count} 段");
            return true;
        }

        private static string DescribeNearbyColliders(global::Player entity)
        {
            if (entity?.Collider == null) return "无";
            Bounds bounds = entity.Collider.bounds;
            int mask = AiPhysicsGeometry.CollisionMask(entity);
            Collider2D[] hits = Physics2D.OverlapBoxAll(bounds.center, bounds.size + new Vector3(12f, 12f, 0f), 0f, mask);
            if (hits == null || hits.Length == 0) return "无";
            var text = new System.Text.StringBuilder();
            int count = 0;
            for (int i = 0; i < hits.Length && count < 6; i++)
            {
                Collider2D hit = hits[i];
                if (hit == null || hit.isTrigger || !hit.enabled) continue;
                if (hit.transform == entity.transform || hit.transform.IsChildOf(entity.transform)) continue;
                if (hit.GetComponentInParent<global::Player>() != null) continue;
                if (count > 0) text.Append('、');
                text.Append(hit.name).Append('@').Append(LayerMask.LayerToName(hit.gameObject.layer));
                count++;
            }
            return count == 0 ? "无" : text.ToString();
        }

        // 服务端确认位置：优先玩家公开信息，其次 AI 自身观察。两者都没有时不做判定。
        private static bool TryGetConfirmedPosition(Client c, out AiPoint pos)
        {
            var livePos = c?.Handle?.Player?.PublicInfo?.Pos;
            if (livePos != null)
            {
                pos = new AiPoint(livePos.X, livePos.Y);
                return true;
            }
            if (c != null && Hub.TryGetSelf(c.Handle.AiId, out var self) && self.Pos != null)
            {
                pos = new AiPoint(self.Pos.X, self.Pos.Y);
                return true;
            }
            pos = new AiPoint(0f, 0f);
            return false;
        }

        private static bool SendMove(Client c, AiPoint pos, float velocity, bool isMove, bool lookLeft)
        {
            // 单一发送路径：AI 实体是普通 Player，不会跑 MyPlayer.UpdateMovePacket，
            // 因此实体驱动时也由这里读实体位置统一发送。
            var packet = new C_MOVE
            {
                Pos = new PosInfo { X = pos.X, Y = pos.Y },
                LookLeft = lookLeft,
                Velocity = velocity,
                IsMove = isMove,
            };
            return Inject(c.Handle, packet, out _);
        }

        // ---- 低级动作 ----

        private static Outcome ExecuteOneShot(Client c, AiIntent intent, double now, out string reason)
        {
            reason = null;
            var d = intent.Data ?? new JObject();
            switch (intent.T)
            {
                case "say":
                {
                    string text = ReadString(d, "text");
                    if (string.IsNullOrWhiteSpace(text)) { reason = "say 缺少 text"; return Outcome.Failed; }
                    if (text.Length > 500) text = text.Substring(0, 500);
                    string channel = (ReadString(d, "channel") ?? "normal").ToLowerInvariant();
                    string rawPhase = Hub.Phase;
                    bool fieldPhase = rawPhase == "Survive" || rawPhase == "Detective";
                    EChatType type;
                    int deviceId = ReadInt(d, "deviceId", 0);
                    if (channel == "normal" || channel == "public")
                    {
                        if (fieldPhase)
                        {
                            if (c.OccupiedChatDeviceId <= 0)
                            {
                                reason = "生存/调查阶段的公开文字发言需要先占用发信机（ChatDevice），可用 interact kind=claimTransmitter";
                                return Outcome.Failed;
                            }
                            type = EChatType.DeviceChat;
                            deviceId = c.OccupiedChatDeviceId;
                        }
                        else type = EChatType.NormalChat;
                    }
                    else if (channel == "radio" || channel == "secret" || channel == "team")
                    {
                        if (Hub.TryGetSelf(c.Handle.AiId, out var me) && me.Team == "white")
                        {
                            reason = "白方没有黑方无线电";
                            return Outcome.Failed;
                        }
                        type = EChatType.SecretChat;
                    }
                    else if (channel == "device" || channel == "broadcast" || channel == "transmitter")
                    {
                        if (deviceId <= 0) deviceId = c.OccupiedChatDeviceId;
                        if (deviceId <= 0) { reason = "device 频道需要已占用的发信机"; return Outcome.Failed; }
                        type = EChatType.DeviceChat;
                    }
                    else { reason = $"未知聊天频道 {channel}"; return Outcome.Failed; }
                    if (!Guard.TryApproveChat(c.Handle.AiId, now, out string chatReason))
                    {
                        reason = chatReason;
                        c.WaitUntil = now + 0.15;
                        return Outcome.Deferred;
                    }
                    var pkt = new C_CHAT_MESSAGE { Type = type, Text = text, DeviceId = type == EChatType.DeviceChat ? deviceId : 0 };
                    return Inject(c.Handle, pkt, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "emote":
                {
                    int id = ReadInt(d, "id", ReadInt(d, "emoticonId", 0));
                    if (id <= 0) { reason = "emote 缺少 id"; return Outcome.Failed; }
                    return Inject(c.Handle, new C_USE_EMOTION { EmoticonId = id }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "tablet":
                {
                    return TryToggleTablet(c, d, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "press":
                {
                    return TryExecutePress(c, d, now, out reason);
                }
                case "ready":
                {
                    bool ready = ReadBool(d, "ready", true);
                    return Inject(c.Handle, new C_READY { IsReady = ready }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "pickCharacter":
                case "pick":
                {
                    int cid = ReadInt(d, "characterId", 0);
                    if (cid == 0) { reason = "pickCharacter 缺少 characterId"; return Outcome.Failed; }
                    // 大厅换角走 C_MODIFY_PLAYER：服务端只在 Lobby 且未 ready 时接受
                    // （0.2.4 旧版反编译 :204233-204238）。选人阶段才走 C_PICK_CHARACTER
                    // （:197988-198038，另有 _pickReady 与 40 秒倒计时门禁）。
                    if (string.Equals(Hub.Phase, "Lobby", StringComparison.OrdinalIgnoreCase))
                    {
                        var modify = new C_MODIFY_PLAYER { Type = EModifyPlayerEvent.ChangeCharacter, Value = cid };
                        return Inject(c.Handle, modify, out reason) ? Outcome.Done : Outcome.Failed;
                    }
                    return Inject(c.Handle, new C_PICK_CHARACTER { CharacterId = cid }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "interact":
                {
                    int targetId = ReadInt(d, "targetId", ReadInt(d, "deviceId", 0));
                    if (targetId <= 0) { reason = "interact 缺少 targetId"; return Outcome.Failed; }
                    string kind = (ReadString(d, "kind") ?? "").ToLowerInvariant();
                    if (kind == "observe" || kind == "identify" || kind == "identifysuspect" || kind == "investigatesuspect")
                        return Outcome.Done;
                    if (kind == "repair" || kind == "repairfusebox")
                        return TryRepair(c, targetId, d, now, out reason);
                    if (kind == "collectevidence" || kind == "scan" || kind == "investigateclue" || kind == "scanclue")
                        return TryScan(c, targetId, out reason);
                    if (kind == "sabotage" || kind == "sabotagefusebox")
                    {
                        if (!Hub.TryGetSelf(c.Handle.AiId, out var saboteur) || saboteur.Team == "white")
                        { reason = "只有黑方可以剪断电箱"; return Outcome.Failed; }
                        if (!Hub.TryGetDevice(c.Handle.AiId, targetId, out var fuse) || fuse.Type != "Fusebox")
                        { reason = "目标是电箱才可剪断"; return Outcome.Failed; }
                        if (fuse.StateList.Count > 0 && fuse.StateList[0] != 0)
                        { reason = "电箱已经断开，无需再剪"; return Outcome.Failed; }
                    }
                    if (kind == "claimtransmitter" && Hub.TryGetDevice(c.Handle.AiId, targetId, out var claimDev) &&
                        claimDev.Type == "ChatDevice" && claimDev.StateList.Count > 0 && claimDev.StateList[0] != 0 &&
                        claimDev.StateList[0] != c.Handle.Player.PublicInfo.PlayerId)
                    {
                        reason = "发信机已被其他玩家占用";
                        return Outcome.Failed;
                    }
                    if (!Guard.TryApproveInteract(c.Handle.AiId, now, out reason))
                    {
                        c.WaitUntil = now + 0.1;
                        return Outcome.Deferred;
                    }
                    bool handle = ReadBool(d, "handle", false);
                    if (!BuildInteract(c.Handle, targetId, handle, out var msg, out reason))
                        return Outcome.Failed;
                    if (msg is C_INTERACT_ARMORY armory)
                    {
                        if (kind == "selectblack" || kind == "select_black")
                        {
                            if (!Hub.TryGetSelf(c.Handle.AiId, out var dark) || dark.Team != "mastermind")
                            { reason = "只有黑幕可以执行 selectBlack 拿刀"; return Outcome.Failed; }
                            armory.Type = EArmoryInteractType.SelectBlack;
                        }
                        else if (kind == "acquireweapon" || kind == "takeweapon") armory.Type = EArmoryInteractType.AcquireWeapon;
                    }
                    if (!Inject(c.Handle, msg, out reason)) return Outcome.Failed;
                    if (kind == "claimtransmitter" && Hub.TryGetDevice(c.Handle.AiId, targetId, out var chatDev) && chatDev.Type == "ChatDevice")
                    {
                        c.OccupiedChatDeviceId = targetId;
                        Hub.SetOccupiedChatDevice(c.Handle.AiId, targetId);
                    }
                    return Outcome.Done;
                }
                case "repairFusebox":
                case "repair":
                {
                    int targetId = ReadInt(d, "fuseboxId", ReadInt(d, "targetId", ReadInt(d, "deviceId", 0)));
                    if (targetId <= 0) { reason = "repair 缺少 fuseboxId"; return Outcome.Failed; }
                    return TryRepair(c, targetId, d, now, out reason);
                }
                case "report":
                {
                    int id = ReadInt(d, "victimId", ReadInt(d, "corpseId", ReadInt(d, "targetId", 0)));
                    if (id <= 0) { reason = "report 缺少 victimId/corpseId"; return Outcome.Failed; }
                    if (!Guard.TryApproveInteract(c.Handle.AiId, now, out reason))
                    {
                        c.WaitUntil = now + 0.1;
                        return Outcome.Deferred;
                    }
                    return Inject(c.Handle, new C_INTERACT_CORPSE { CorpseId = id }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "discover":
                {
                    int id = ReadInt(d, "victimId", ReadInt(d, "corpseId", ReadInt(d, "targetId", 0)));
                    if (id <= 0) { reason = "discover 缺少 victimId/corpseId"; return Outcome.Failed; }
                    return Inject(c.Handle, new C_DISCOVER_CORPSE { CorpseId = id }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "scan":
                {
                    int id = ReadInt(d, "deviceId", ReadInt(d, "targetId", 0));
                    if (id <= 0) { reason = "scan 缺少 deviceId"; return Outcome.Failed; }
                    return TryScan(c, id, out reason);
                }
                case "dropItem":
                {
                    string phase = Hub.Phase;
                    if (phase != "Survive" && phase != "Detective")
                    {
                        reason = $"当前阶段 {phase} 不能丢下物品";
                        return Outcome.Failed;
                    }
                    string state = SelfState(c);
                    if (state == "Sit" || state == "Hide" || state == "Carry" ||
                        state == "Mining" || state == "FishingState")
                    {
                        reason = $"当前状态 {state} 不能丢下物品";
                        return Outcome.Failed;
                    }
                    if (c.Handle?.Player?.Hand == null ||
                        c.Handle.Player.PublicInfo.HandItemId <= 0 ||
                        c.Handle.Player.PublicInfo.HandItemId == TabletHandItemId)
                    {
                        reason = "当前没有可丢下的普通手持物";
                        return Outcome.Failed;
                    }
                    var drop = new C_DROP_ITEM { Item = c.Handle.Player.Hand.Info };
                    return Inject(c.Handle, drop, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "carryCorpse":
                {
                    int id = ReadInt(d, "victimId", ReadInt(d, "corpseId", ReadInt(d, "targetId", 0)));
                    if (id <= 0) { reason = "carryCorpse 缺少 victimId/corpseId"; return Outcome.Failed; }
                    return Inject(c.Handle, new C_CARRY_CORPSE { CorpseId = id }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "putCorpse":
                {
                    // C_PUT_CORPSE 的服务端处理不使用 CorpseId，而是从玩家当前携带状态取尸体（0.2.4 HostPacketHandler.cs:342-346）。
                    return Inject(c.Handle, new C_PUT_CORPSE(), out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "destroyEvidence":
                {
                    int id = ReadInt(d, "deviceId", ReadInt(d, "targetId", 0));
                    if (id <= 0)
                    {
                        string clueId = ReadString(d, "clueId");
                        if (!string.IsNullOrEmpty(clueId))
                        {
                            if (clueId.StartsWith("dev:", StringComparison.OrdinalIgnoreCase))
                                clueId = clueId.Substring(4);
                            else if (clueId.StartsWith("clue:", StringComparison.OrdinalIgnoreCase))
                                clueId = clueId.Substring(5);
                            int.TryParse(clueId, out id);
                        }
                    }
                    if (id <= 0) { reason = "destroyEvidence 缺少可解析为设备号的 deviceId/clueId"; return Outcome.Failed; }
                    return Inject(c.Handle, new C_DESTROY_EVIDENCE { DeviceId = id }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "eraseSilhouette":
                {
                    int time = ReadInt(d, "time", -1);
                    int figure = ReadInt(d, "figure", -1);
                    if (time < 0 || figure < 0) { reason = "eraseSilhouette 缺少 time/figure"; return Outcome.Failed; }
                    return Inject(c.Handle, new C_TIMELINE_ERASE { Time = time, Figure = figure }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "attack":
                {
                    int id = ReadInt(d, "targetId", ReadInt(d, "victimId", 0));
                    if (id <= 0) { reason = "attack 缺少 targetId"; return Outcome.Failed; }
                    return Inject(c.Handle, new C_KILL_PLAYER { TargetId = id }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "useSkill":
                {
                    int id = ReadInt(d, "targetId", 0);
                    JObject posObj = d["targetPos"] as JObject ?? d["pos"] as JObject;
                    var pos = new PosInfo { X = ReadFloat(posObj, "x", 0f), Y = ReadFloat(posObj, "y", 0f) };
                    return Inject(c.Handle, new C_USE_SKILL { TargetId = id, TargetPos = pos }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "vote":
                case "skip":
                {
                    int target = ReadInt(d, "targetId", ReadInt(d, "playerId", 0));
                    bool skip = intent.T == "skip" || ReadBool(d, "skip", false) || target <= 0;
                    if (Hub.Phase != "Trial" || (skip ? (Hub.TrialState != "Discuss" && Hub.TrialState != "VotePhase") : Hub.TrialState != "VotePhase"))
                    {
                        reason = skip ? "跳过只能在会议讨论或投票阶段使用" : "投票只能在会议投票阶段使用";
                        return Outcome.Failed;
                    }
                    var pkt = new C_HANDLE_TRIAL
                    {
                        Type = skip ? C_ETrialEventType.SkipVote : C_ETrialEventType.VotePlayer,
                        Value = skip ? 0 : target,
                    };
                    return Inject(c.Handle, pkt, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "photo":
                {
                    return SendPhoto(c, d, now, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "screenPhoto":
                {
                    int playerId = ReadInt(d, "playerId", 0);
                    int photoId = ReadInt(d, "photoId", 0);
                    if (playerId <= 0 || photoId <= 0) { reason = "screenPhoto 缺少 playerId/photoId"; return Outcome.Failed; }
                    return Inject(c.Handle, new C_TRIAL_SCREEN_PHOTO { PlayerId = playerId, PhotoId = photoId }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "screenStatement":
                {
                    int ownerId = ReadInt(d, "ownerId", ReadInt(d, "playerId", 0));
                    return Inject(c.Handle, new C_TRIAL_SCREEN_STATEMENT { OwnerId = ownerId }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "screenTime":
                {
                    int playerId = ReadInt(d, "playerId", 0);
                    int photoId = ReadInt(d, "photoId", 0);
                    int time = ReadInt(d, "time", 0);
                    return Inject(c.Handle, new C_TRIAL_SCREEN_TIME { PlayerId = playerId, PhotoId = photoId, Time = time }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                case "proposition":
                {
                    if (Hub.Phase != "Trial" || Hub.TrialState != "Discuss")
                    {
                        reason = "命题只能在会议讨论阶段提交";
                        return Outcome.Failed;
                    }
                    var info = d["info"] as JObject ?? d;
                    int pid = ReadInt(info, "playerId", ReadInt(info, "targetPlayerId", 0));
                    int time = ReadInt(info, "time", 0);
                    int roomId = ReadInt(info, "roomId", ReadInt(info, "room", 0));
                    if (pid <= 0 || roomId <= 0 || time < 0)
                    {
                        reason = "proposition 需要 info.playerId/time/roomId";
                        return Outcome.Failed;
                    }
                    return Inject(c.Handle, new C_SUBMIT_PROPOSITION
                    {
                        Info = new PropositionInfo { PlayerId = pid, Time = time, RoomId = roomId, Destroyed = false },
                    }, out reason) ? Outcome.Done : Outcome.Failed;
                }
                default:
                    reason = $"未知意图 {intent.T}";
                    return Outcome.Failed;
            }
        }

        private static Outcome TryScan(Client c, int deviceId, out string reason)
        {
            reason = null;
            if (!Hub.TryGetDevice(c.Handle.AiId, deviceId, out var dev) && Server.Game.DeviceManager.Instance.GetDeviceById(deviceId) == null)
            {
                reason = $"设备 #{deviceId} 不存在或不在可见列表";
                return Outcome.Failed;
            }
            Hub.NoteScanRequest(c.Handle.AiId, deviceId);
            return Inject(c.Handle, new C_SCAN_DEVICE { DeviceId = deviceId }, out reason) ? Outcome.Done : Outcome.Failed;
        }

        private static Outcome TryRepair(Client c, int fuseboxId, JObject data, double now, out string reason)
        {
            reason = null;
            if (!Hub.TryGetSelf(c.Handle.AiId, out var me) || me.Team != "white")
            {
                reason = "只有白方执行电箱修复；黑方应使用 sabotageFusebox";
                return Outcome.Failed;
            }
            if (!Hub.TryGetDevice(c.Handle.AiId, fuseboxId, out var dev) || dev.Type != "Fusebox")
            {
                reason = $"#{fuseboxId} 不是可见的电箱";
                return Outcome.Failed;
            }
            if (dev.StateList.Count == 0 || dev.StateList[0] != 9999)
            {
                reason = "电箱未处于断电状态，无需修复";
                return Outcome.Failed;
            }
            float hold = ReadFloat(data, "holdSeconds", 10f);
            if (hold < 0f) hold = 0f;
            if (c.WaitUntil <= 0)
            {
                c.WaitUntil = now + hold;
                if (hold > 0f) return Outcome.Deferred;
            }
            if (!Guard.TryApproveInteract(c.Handle.AiId, now, out reason))
            {
                c.WaitUntil = now + 0.1;
                return Outcome.Deferred;
            }
            return Inject(c.Handle, new C_INTERACT_FUSEBOX { FuseboxId = fuseboxId }, out reason) ? Outcome.Done : Outcome.Failed;
        }

        private static bool SendPhoto(Client c, JObject d, double now, out string reason)
        {
            reason = null;
            var player = c?.Handle?.Player;
            if (player == null)
            {
                reason = "AI 玩家不存在";
                return false;
            }
            string phase = Hub.Phase;

            if (phase == "Detective")
            {
                // 侦探阶段：在房主客户端离屏抓拍（当前视野或指定过去帧）并存入该 AI 的本地相册，不向服务端发包。
                if (ReadInt(d, "shotId", 0) != 0 || ReadInt(d, "photoId", 0) != 0 || ReadInt(d, "refPhotoId", 0) != 0)
                {
                    reason = "侦探阶段 photo 为当前视野抓拍，不能提交照片；提交需等会议讨论阶段";
                    return false;
                }
                if (!player.IsAlive || player.PublicInfo == null || player.PublicInfo.IsGhost || player.IsSpectator)
                {
                    reason = "只有存活 AI 可以在侦探阶段抓拍照片";
                    return false;
                }
                int film = Hub.GetLocalPhotoFilm(c.Handle.AiId);
                if (film <= 0)
                {
                    reason = "本地胶片已用完（每轮上限受 PhotoLimit 约束）";
                    return false;
                }
                int time = ReadInt(d, "time", 0);
                bool forge = ReadBool(d, "forge", false);
                if (time < 0)
                {
                    reason = "time 必须为非负整数（0=当前视野，>0=指定过去帧）";
                    return false;
                }
                if (time == 0)
                {
                    // 当前视野（RecordTime=0）：不允许伪造剪影。
                    if (forge)
                    {
                        reason = "当前视野（RecordTime=0）不允许伪造剪影，伪造仅限 time 指定的合法过去帧";
                        return false;
                    }
                    if (!AiPhotoCapture.TryCapture(player, out byte[] jpeg, out AiPoint pos, out int roomId, out string captureError))
                    {
                        reason = "抓拍失败：" + (captureError ?? "未知原因");
                        return false;
                    }
                    if (!Hub.TryAddLocalPhoto(c.Handle.AiId, jpeg, pos, roomId, 0, false, out AiPhotoInfo _, out string addError))
                    {
                        reason = "保存本地照片失败：" + (addError ?? "未知原因");
                        return false;
                    }
                    return true;
                }

                // 过去视抓拍：伪造剪影仅 Black 存活 AI；时间点必须由该 AI 的时间线规则判定为合法非丢失帧。
                if (forge && player.Color != EPlayerColor.Black)
                {
                    reason = "只有黑方存活 AI 可以在过去视伪造剪影";
                    return false;
                }
                if (!Hub.TryResolvePastFrame(c.Handle.AiId, time, out AiTimelineFrame frame, out bool lost,
                        out List<int> erasedFigures, out string resolveError))
                {
                    reason = "过去视抓拍失败：" + (resolveError ?? "时间帧不可用");
                    return false;
                }
                if (!Server.Game.TimelineMirror.Frames.ContainsKey(time))
                {
                    reason = $"服务端时间线镜像尚未收录时间点 {time}，不能作为过去视照片提交";
                    return false;
                }
                if (!AiPastPhotoRenderer.TryCapture(player, frame, lost, erasedFigures, forge,
                        out byte[] pastJpeg, out AiPoint pastPos, out int pastRoomId, out string pastError))
                {
                    reason = "过去视抓拍失败：" + (pastError ?? "未知原因");
                    return false;
                }
                if (!Hub.TryAddLocalPhoto(c.Handle.AiId, pastJpeg, pastPos, pastRoomId, time, forge,
                        out AiPhotoInfo _, out string pastAddError))
                {
                    reason = "保存过去视照片失败：" + (pastAddError ?? "未知原因");
                    return false;
                }
                return true;
            }

            if (phase != "Trial" || Hub.TrialState != "Discuss")
            {
                reason = "照片只能在侦探阶段抓拍，或在会议讨论阶段提交";
                return false;
            }

            int shotId = ReadInt(d, "shotId", 0);
            int rawPhotoId = ReadInt(d, "photoId", 0);
            if (shotId == 0 && rawPhotoId < 0) shotId = rawPhotoId;
            int refPhotoId = ReadInt(d, "refPhotoId", 0);
            if (refPhotoId <= 0 && rawPhotoId > 0) refPhotoId = rawPhotoId; // 兼容中间层只传 photoId 的调用。

            if (shotId < 0)
            {
                if (!player.IsAlive)
                {
                    reason = "只有存活 AI 可以提交照片";
                    return false;
                }
                var trial = TrialManager.Instance;
                if (GameRoom.Instance == null || GameRoom.Instance.State != EGameState.Trial ||
                    trial == null || trial.State != ETrialState.Discuss)
                {
                    reason = "照片只能在会议讨论阶段提交";
                    return false;
                }
                if (trial.SubmittedPhotoCount(player.PublicInfo.PlayerId) >= 1)
                {
                    reason = "本 AI 已提交过照片（每名玩家每轮仅 1 张）";
                    return false;
                }
                if (!Hub.TryBeginLocalPhotoSubmit(c.Handle.AiId, shotId, now, out byte[] jpeg, out AiPhotoInfo shot, out string beginError))
                {
                    reason = beginError ?? "本地照片不可提交";
                    return false;
                }
                var pkt = new C_CHAT_PHOTO
                {
                    SlotIndex = -1,
                    Data = ByteString.CopyFrom(jpeg),
                    RefPhotoId = 0,
                    Preload = false,
                    RecordTime = shot.RecordTime,
                    Pos = new PosInfo { X = shot.Pos != null ? shot.Pos.X : 0f, Y = shot.Pos != null ? shot.Pos.Y : 0f },
                    Room = shot.RoomId,
                    // 提交参数中的 forge/forged/time 一律忽略；只信该 AI 本地相册里记录的元数据。
                    Forged = shot.Forged,
                };
                if (!Inject(c.Handle, pkt, out string injectError))
                {
                    Hub.CancelLocalPhotoSubmit(c.Handle.AiId, shotId);
                    reason = injectError ?? "照片提交失败";
                    return false;
                }
                return true;
            }
            if (shotId > 0)
            {
                reason = "shotId 必须是负数（本地抓拍照片的 photoId）";
                return false;
            }

            if (refPhotoId <= 0)
            {
                reason = "photo 在会议阶段需要 shotId/负数 photoId（本地已拍照片），或 refPhotoId 引用已注册素材；抓拍请在侦探阶段进行";
                return false;
            }
            // 旧路径：引用该 AI 已注册（例如预载）的照片 id；仍只在会议讨论阶段提交且不支持伪造。
            var legacy = new C_CHAT_PHOTO
            {
                SlotIndex = ReadInt(d, "slotIndex", -1),
                Data = ByteString.Empty,
                RefPhotoId = refPhotoId,
                Preload = false,
                RecordTime = ReadInt(d, "recordTime", 0),
                Pos = new PosInfo { X = ReadFloat(d, "x", 0f), Y = ReadFloat(d, "y", 0f) },
                Room = ReadInt(d, "roomId", 0),
                Forged = false,
            };
            return Inject(c.Handle, legacy, out reason);
        }

        private static bool BuildInteract(AiHandle h, int deviceId, bool handle, out IMessage msg, out string error)
        {
            msg = null;
            error = null;
            var device = Server.Game.DeviceManager.Instance.GetDeviceById(deviceId);
            if (device == null)
            {
                error = $"设备 #{deviceId} 不存在或不在你的可见列表";
                return false;
            }
            string type = DeviceTypeName(device.DeviceType);
            string name = (handle ? "C_HANDLE_" : "C_INTERACT_") + type.ToUpperInvariant();
            if (handle && type == "Broadcast") name = "C_HANDLE_BRAODCAST";
            Type packetType = typeof(C_MOVE).Assembly.GetType($"Protocol.{name}");
            if (packetType == null)
            {
                error = $"没有与设备类型 {type} 对应的{(handle ? "二阶段处理" : "交互")}包";
                return false;
            }
            object instance;
            try { instance = Activator.CreateInstance(packetType); }
            catch (Exception ex) { error = $"创建 {name} 失败：{ex.Message}"; return false; }
            if (instance is IMessage message)
            {
                msg = message;
                if (!SetIntProperty(packetType, instance, type + "Id", deviceId) &&
                    !SetIntProperty(packetType, instance, "DeviceId", deviceId) &&
                    !SetFirstIntIdProperty(packetType, instance, deviceId))
                {
                    error = $"{name} 没有可写入的 ID 字段";
                    msg = null;
                    return false;
                }
                var secret = packetType.GetProperty("IsSecret");
                if (secret != null && secret.CanWrite) secret.SetValue(instance, false);
                return true;
            }
            error = $"{name} 不是 IMessage";
            return false;
        }

        private static string DeviceTypeName(EDeviceType type)
        {
            switch (type)
            {
                case EDeviceType.ChatDevice: return "ChatDevice";
                case EDeviceType.DeadlyTrickStage: return "DeadlyTrickStage";
                default: return type.ToString();
            }
        }

        private static bool SetIntProperty(Type type, object target, string name, int value)
        {
            var p = type.GetProperty(name);
            if (p == null || !p.CanWrite || p.PropertyType != typeof(int)) return false;
            p.SetValue(target, value);
            return true;
        }

        private static bool SetFirstIntIdProperty(Type type, object target, int value)
        {
            foreach (var p in type.GetProperties())
            {
                if (p.CanWrite && p.PropertyType == typeof(int) && p.Name.EndsWith("Id", StringComparison.Ordinal) &&
                    p.Name != "TargetId")
                {
                    p.SetValue(target, value);
                    return true;
                }
            }
            return false;
        }

        private static bool Inject(AiHandle handle, IMessage packet, out string error)
        {
            error = null;
            if (handle == null || handle.Session == null || packet == null)
            {
                error = "AI 会话不存在";
                return false;
            }
            string name = packet.Descriptor?.Name;
            if (string.IsNullOrEmpty(name) || !Enum.TryParse(name, false, out PacketID id))
            {
                error = $"未知协议包 {name}";
                return false;
            }
            try
            {
                PacketManager.Instance.HandlePacket(handle.Session, new Packet
                {
                    Protocol = (ushort)id,
                    Pkt = packet,
                    Session = handle.Session,
                });
                return true;
            }
            catch (Exception ex)
            {
                error = $"注入 {name} 失败：{ex.Message}";
                Log.Warn("AiPlayer", ex, $"向 AI「{handle.Name}」注入 {name} 失败");
                return false;
            }
        }

        // ---- 数据解析 ----

        private static string ReadString(JObject d, string key)
        {
            if (d == null) return null;
            var t = d[key];
            if (t == null || t.Type == JTokenType.Null) return null;
            try { return t.Type == JTokenType.String ? (string)t : t.ToString(); }
            catch { return null; }
        }

        private static int ReadInt(JObject d, string key, int fallback)
        {
            if (d == null) return fallback;
            var t = d[key];
            if (t == null || t.Type == JTokenType.Null) return fallback;
            try
            {
                if (t.Type == JTokenType.Integer) return (int)t;
                if (t.Type == JTokenType.Float) return (int)(float)t;
                if (t.Type == JTokenType.Boolean) return (bool)t ? 1 : 0;
                if (t.Type == JTokenType.String && int.TryParse((string)t, out int iv)) return iv;
            }
            catch { }
            return fallback;
        }

        private static float ReadFloat(JObject d, string key, float fallback)
        {
            if (d == null) return fallback;
            var t = d[key];
            if (t == null || t.Type == JTokenType.Null) return fallback;
            try
            {
                if (t.Type == JTokenType.Float) return (float)t;
                if (t.Type == JTokenType.Integer) return (int)t;
                if (t.Type == JTokenType.String && float.TryParse((string)t, System.Globalization.NumberStyles.Float,
                        System.Globalization.CultureInfo.InvariantCulture, out float fv)) return fv;
            }
            catch { }
            return fallback;
        }

        private static bool ReadBool(JObject d, string key, bool fallback)
        {
            if (d == null) return fallback;
            var t = d[key];
            if (t == null || t.Type == JTokenType.Null) return fallback;
            try
            {
                if (t.Type == JTokenType.Boolean) return (bool)t;
                if (t.Type == JTokenType.Integer) return (int)t != 0;
                if (t.Type == JTokenType.String && bool.TryParse((string)t, out bool bv)) return bv;
            }
            catch { }
            return fallback;
        }

        // ---- 内部类型 ----

        private sealed class Client
        {
            public readonly AiHandle Handle;
            public readonly Queue<AiIntent> Queue = new Queue<AiIntent>();
            public readonly float SpeedScale;
            public AiIntent Current;
            public MoveState Move;
            // 客户端实体接管移动时置 true（阶段 3）；置 true 后本类不再推进位置或发送 C_MOVE。
            public bool EntityDrivesMove = false;
            public bool ControllerHeld;
            public double WaitUntil;
            public bool Paused;
            public int IntentSeq;
            public int OccupiedChatDeviceId;
            public bool TabletOpen;
            public PendingPress PendingPress;
            public double AutoPickAt = -1;
            public readonly System.Random Rng = new System.Random(Guid.NewGuid().GetHashCode());

            public Client(AiHandle handle, float speedScale)
            {
                Handle = handle;
                SpeedScale = speedScale;
            }
        }

        private sealed class PendingPress
        {
            public IMessage Message;
            public double DueAt;
            public string Reason;
        }

        private sealed class MoveState
        {
            public List<AiPoint> Points;
            public int Index;
            public AiPoint Pos;
            public AiPoint Destination;
            public float Speed;
            public double LastTick;
            public double ProgressAt;
            public float BestDistance;
            public double NextSend;
            public bool LookLeft;
            public int Replans;
        }
    }
}
