// 作用：维护每个 AI 合法收到的观察状态与全局事件流；不创建会话、不执行行动、不读取服务端真值。
using System;
using System.Collections.Generic;
using System.Linq;
using DT_Tools.Core;
using Google.Protobuf;
using Protocol;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>
    /// 观察中枢。写入来自该 AI 的 <see cref="AiSink"/>（主线程），读取来自 HTTP 线程。
    /// 状态只由发给该 AI 的 S_* 包与创建时的公开信息构成；不读取 MasterMind、CorpseMeta.BlackId 等真值。
    /// </summary>
    public sealed class AiHub
    {
        public const int DefaultEventCapacity = 8000;

        private readonly object _gate = new object();
        private readonly RingBuffer<AiEvent> _events;
        private readonly Dictionary<string, AiEntry> _entries = new Dictionary<string, AiEntry>(StringComparer.Ordinal);

        private long _nextSeq = 1;
        private string _phase = "NoneState";
        private float _phaseTime;
        private string _trialState = "";
        private int _time;
        private int _remain;
        private int _survivalTime;

        public AiHub(int eventCapacity = DefaultEventCapacity)
        {
            _events = new RingBuffer<AiEvent>(eventCapacity > 0 ? eventCapacity : DefaultEventCapacity);
        }

        // ---- 生命周期 ----

        public void Register(string aiId, string name)
        {
            if (string.IsNullOrEmpty(aiId)) return;
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e))
                    _entries[aiId] = new AiEntry { AiId = aiId, Name = name, Self = new AiSelfInfo { Name = name } };
                else if (!string.IsNullOrEmpty(name))
                    e.Name = name;
            }
        }

        public void Unregister(string aiId)
        {
            lock (_gate) _entries.Remove(aiId);
        }

        public bool Has(string aiId)
        {
            lock (_gate) return _entries.ContainsKey(aiId);
        }

        public string Phase
        {
            get { lock (_gate) return _phase; }
        }

        public string TrialState
        {
            get { lock (_gate) return _trialState; }
        }

        public bool TryGetSelf(string aiId, out AiSelfInfo self)
        {
            lock (_gate)
            {
                self = _entries.TryGetValue(aiId, out var e) ? CloneSelf(e.Self) : null;
                return self != null;
            }
        }

        public void SetSelfReady(string aiId, bool ready)
        {
            if (string.IsNullOrEmpty(aiId)) return;
            lock (_gate)
            {
                if (_entries.TryGetValue(aiId, out var e) && e.Self != null)
                    e.Self.Ready = ready;
            }
        }

        public bool TryGetPick(string aiId, out AiPickInfo pick)
        {
            lock (_gate)
            {
                pick = null;
                if (!_entries.TryGetValue(aiId, out var e) || e.Pick == null) return false;
                pick = new AiPickInfo
                {
                    ChoiceId = e.Pick.ChoiceId, Picked = e.Pick.Picked, RandomReserved = e.Pick.RandomReserved,
                };
                return true;
            }
        }

        /// <summary>该 AI 最近一次 S_AREA_PUBLIC 观察到的区域光照（null 表示未知）。</summary>
        public bool TryGetIsLight(string aiId, out bool isLight)
        {
            lock (_gate)
            {
                isLight = false;
                if (!_entries.TryGetValue(aiId, out var e) || !e.IsLight.HasValue) return false;
                isLight = e.IsLight.Value;
                return true;
            }
        }

        public bool TryGetDevice(string aiId, int deviceId, out AiDeviceInfo device)
        {
            lock (_gate)
            {
                device = null;
                if (!_entries.TryGetValue(aiId, out var e) || !e.Devices.TryGetValue(deviceId, out var d)) return false;
                device = new AiDeviceInfo
                {
                    DeviceId = d.DeviceId, DeviceType = d.DeviceType, SubType = d.SubType,
                    Type = d.Type, Pos = ClonePoint(d.Pos),
                    ApproachPoints = d.ApproachPoints != null ? new List<AiPoint>(d.ApproachPoints) : new List<AiPoint>(),
                    RoomId = d.RoomId, MissionType = d.MissionType, Bubble = d.Bubble,
                    StateList = new List<int>(d.StateList), IsInfected = d.IsInfected,
                };
                return true;
            }
        }

        /// <summary>该 AI 是否已观察到某设备上存在可破坏线索（未销毁且非 11038 特殊线索；电箱/尸体除外）。</summary>
        public bool HasKnownDestroyableClue(string aiId, int deviceId)
        {
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e) || !e.Devices.TryGetValue(deviceId, out var dev)) return false;
                if (dev.Type == "Fusebox" || dev.Type == "Corpse") return false;
                foreach (var c in e.Clues.Values)
                    if (c.DeviceId == deviceId && !c.Destroyed && c.PlayerId != 11038) return true;
                return false;
            }
        }

        public IReadOnlyList<string> AiIds()
        {
            lock (_gate) return new List<string>(_entries.Keys);
        }

        /// <summary>创建后从服务端公开状态播种（仅本人公开字段与名字/位置，不播种任何阵营/真值）。</summary>
        public void SeedSelf(string aiId, AiSelfInfo self, IEnumerable<AiPlayerInfo> players)
        {
            if (self == null) return;
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e)) return;
                if (self.CharacterId == 0 && e.Self.CharacterId != 0) self.CharacterId = e.Self.CharacterId;
                if (self.Color == "White" && e.Self.Color != "White") self.Color = e.Self.Color;
                if (e.Self.EraseStack != 0 && self.EraseStack == 0) self.EraseStack = e.Self.EraseStack;
                e.Self = self;
                e.Name = self.Name ?? e.Name;
                if (players != null)
                {
                    foreach (var p in players)
                    {
                        if (p == null || p.PlayerId <= 0) continue;
                        if (e.Players.TryGetValue(p.PlayerId, out var existing))
                        {
                            if (existing.Name == null) existing.Name = p.Name;
                            if (existing.CharacterId == 0) existing.CharacterId = p.CharacterId;
                            if (!existing.Visible && p.Visible)
                            {
                                existing.Visible = true;
                                existing.Pos = ClonePoint(p.Pos);
                            }
                        }
                        else e.Players[p.PlayerId] = p;
                    }
                }
                if (!e.Players.ContainsKey(self.PlayerId) && self.PlayerId > 0)
                {
                    e.Players[self.PlayerId] = new AiPlayerInfo
                    {
                        PlayerId = self.PlayerId,
                        Name = self.Name,
                        CharacterId = self.CharacterId,
                        Alive = self.Alive,
                        Pos = ClonePoint(self.Pos),
                        HandItemId = self.HandItemId,
                        State = self.State,
                        Visible = true,
                    };
                }
            }
        }

        /// <summary>大厅中途创建 AI 时，用服务端公开阶段补种全局阶段，避免等到下一次切换才发现。</summary>
        public void SeedPhase(string phase)
        {
            if (string.IsNullOrEmpty(phase)) return;
            lock (_gate)
            {
                if (_phase == phase) return;
                _phase = phase;
                _phaseTime = 0;
                AppendLocked(null, AiProtocol.EvPhase, new { phase = ClientPhase(phase), raw = phase });
            }
        }

        /// <summary>自动应答 C_COMPLETE_PACKET 的到期时间。</summary>
        public void MarkAck(string aiId, double dueAt)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(aiId, out var e))
                    e.AckDueAt = Math.Max(e.AckDueAt, dueAt);
            }
        }

        public bool TakeDueAck(string aiId, double now)
        {
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e) || e.AckDueAt < 0 || now < e.AckDueAt)
                    return false;
                e.AckDueAt = -1;
                return true;
            }
        }

        // ---- 事件写入 ----

        private long AppendLocked(string aiId, string type, object data)
        {
            var ev = new AiEvent { Seq = _nextSeq++, AiId = aiId, T = type, Data = data };
            _events.Append(ev);
            return ev.Seq;
        }

        public long AppendEvent(string aiId, string type, object data)
        {
            lock (_gate) return AppendLocked(aiId, type, data);
        }

        // ---- 包归一化（主线程） ----

        /// <summary>消费一个发给指定 AI 的 S_* 包，更新它的合法观察状态并追加增量事件。</summary>
        public void Apply(string aiId, IMessage packet, float now)
        {
            if (packet == null) return;
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e)) return;
                switch (packet)
                {
                    case S_CHANGE_GAME_STATE p:
                    {
                        string next = p.State.ToString();
                        if (_phase != next)
                        {
                            _phase = next;
                            _phaseTime = 0;
                            foreach (var ent in _entries.Values)
                            {
                                ent.Pick = new AiPickInfo();
                                ent.VisibilityKnown = false;
                                ent.VisiblePlayerIds.Clear();
                                ent.SeeAll = false;
                                ent.TabletOpen = false;
                                ent.TabletAllowed = false;
                            }
                            AppendLocked(null, AiProtocol.EvPhase, new { phase = ClientPhase(next), raw = next });
                            if (next == "Detective")
                            {
                                foreach (var ent in _entries.Values)
                                {
                                    AppendLocked(ent.AiId, AiProtocol.EvTimelineReady, new { frames = BuildTimelineReadyLocked(ent) });
                                }
                            }
                            if (next == "Lobby")
                            {
                                foreach (var ent in _entries.Values)
                                {
                                    ent.Clues.Clear();
                                    ent.Erased.Clear();
                                    ent.CorpseStatus.Clear();
                                    ent.Footsteps.Clear();
                                    ent.Mission = new AiMissionInfo();
                                    ent.Sabotage.Clear();
                                    ent.Gates = new AiGatesInfo();
                                    ent.OccupiedChatDeviceId = 0;
                                    ent.PendingScanDeviceId = 0;
                                    ent.VotedTargetId = 0;
                                    ent.Timeline.Clear();
                                    ent.TimelineOffset = -1;
                                    ent.Statements.Clear();
                                    ent.Propositions.Clear();
                                    ent.Votes.Clear();
                                    ent.Pick = new AiPickInfo();
                                    ent.Photos.Clear();
                                    ent.PhotoData.Clear();
                                    ent.PhotoOrder.Clear();
                                    ent.ClearLocalAlbum();
                                    ent.LocalFilm = 0;
                                    ent.LocalPhotoLimit = 0;
                                    ent.LocalShotSeq = 0;
                                }
                                _trialState = "";
                                _time = 0;
                                _remain = 0;
                                _survivalTime = 0;
                            }
                            if (next == "Trial")
                            {
                                e.VotedTargetId = 0;
                            }
                        }
                        if (AiPlayersConfig.AutoCompletePacket)
                            e.AckDueAt = Math.Max(e.AckDueAt, now + 0.45f);
                        break;
                    }
                    case S_COMPLETE_PACKET _:
                        if (AiPlayersConfig.AutoCompletePacket)
                            e.AckDueAt = Math.Max(e.AckDueAt, now + 0.15f);
                        break;
                    case S_TIME p:
                    {
                        int oldTime = _time, oldRemain = _remain, oldSurvival = _survivalTime;
                        _time = p.Time;
                        _remain = p.Remain;
                        if (p.SurvivalTime > 0) _survivalTime = p.SurvivalTime;
                        _phaseTime = _phase == "Survive" ? p.Remain : p.Time;
                        if (oldTime != _time || oldRemain != _remain || oldSurvival != _survivalTime)
                            AppendLocked(null, AiProtocol.EvTime,
                                new { time = _time, remain = _remain, survivalTime = _survivalTime, phaseTime = _phaseTime });
                        break;
                    }
                    case S_UPDATE_REMAIN_TIME p:
                    {
                        if (_remain != p.RemainTime)
                        {
                            _remain = p.RemainTime;
                            AppendLocked(null, AiProtocol.EvTime,
                                new { time = _time, remain = _remain, survivalTime = _survivalTime, phaseTime = _phaseTime });
                        }
                        break;
                    }
                    case S_TRIAL_STATE p:
                    {
                        string next = p.State.ToString();
                        if (_trialState != next)
                        {
                            _trialState = next;
                            AppendLocked(null, AiProtocol.EvTrialState, new { state = next });
                        }
                        if (next == "VotePhase") e.VotedTargetId = 0;
                        if (AiPlayersConfig.AutoCompletePacket)
                            e.AckDueAt = Math.Max(e.AckDueAt, now + 0.25f);
                        break;
                    }
                    case S_ADD_PLAYER p:
                    {
                        var pl = GetOrAddPlayer(e, p.PlayerId);
                        pl.Name = p.Name;
                        pl.CharacterId = p.CharacterId;
                        AppendLocked(aiId, AiProtocol.EvPlayerJoined,
                            new { playerId = p.PlayerId, name = p.Name, characterId = p.CharacterId });
                        break;
                    }
                    case S_LEAVE_GAME p:
                    {
                        e.Players.Remove(p.PlayerId);
                        if (p.PlayerId == e.Self.PlayerId) e.Self.Alive = false;
                        AppendLocked(aiId, AiProtocol.EvPlayerLeft, new { playerId = p.PlayerId });
                        break;
                    }
                    case S_PLAYER_ROSTER p:
                    {
                        var changed = new List<object>();
                        foreach (var r in p.Entries)
                        {
                            var pl = GetOrAddPlayer(e, r.PlayerId);
                            bool diff = pl.Name != r.Name || pl.CharacterId != r.CharacterId ||
                                        pl.Alive != r.IsAlive || pl.IsSpectator != r.IsSpectator || pl.IsDummy != r.IsDummy;
                            pl.Name = r.Name;
                            pl.CharacterId = r.CharacterId;
                            pl.Alive = r.IsAlive;
                            pl.IsSpectator = r.IsSpectator;
                            pl.IsDummy = r.IsDummy;
                            if (r.PlayerId == e.Self.PlayerId)
                            {
                                e.Self.Alive = r.IsAlive;
                                e.Self.IsSpectator = r.IsSpectator;
                                if (r.CharacterId != 0) e.Self.CharacterId = r.CharacterId;
                            }
                            if (diff)
                                changed.Add(new { playerId = r.PlayerId, name = r.Name, characterId = r.CharacterId, alive = r.IsAlive, spectator = r.IsSpectator });
                        }
                        if (changed.Count > 0)
                            AppendLocked(aiId, AiProtocol.EvRoster, new { hostPlayerId = p.HostPlayerId, players = changed });
                        break;
                    }
                    case S_SPAWN p when p.Player != null:
                    {
                        ApplyPublicPlayer(e, p.Player, visible: true);
                        AppendLocked(aiId, AiProtocol.EvSpawn, new { playerId = p.Player.PlayerId, pos = Point(p.Player.Pos), state = p.Player.State.ToString(), handItemId = p.Player.HandItemId });
                        break;
                    }
                    case S_DESPAWN p:
                    {
                        if (e.Players.TryGetValue(p.PlayerId, out var pl))
                        {
                            pl.Visible = false;
                            pl.Pos = null;
                        }
                        AppendLocked(aiId, AiProtocol.EvDespawn, new { playerId = p.PlayerId });
                        break;
                    }
                    case S_RESPAWN p:
                    {
                        var pl = GetOrAddPlayer(e, p.PlayerId);
                        pl.Pos = Point(p.Pos);
                        pl.Visible = true;
                        pl.Ghost = false;
                        if (p.PlayerId == e.Self.PlayerId)
                        {
                            e.Self.Pos = Point(p.Pos);
                            e.Self.Alive = true;
                            e.Self.Ghost = false;
                        }
                        AppendLocked(aiId, AiProtocol.EvMove, new { playerId = p.PlayerId, x = p.Pos?.X ?? 0f, y = p.Pos?.Y ?? 0f, teleported = true });
                        break;
                    }
                    case S_MOVE p:
                    {
                        var pl = GetOrAddPlayer(e, p.PlayerId);
                        pl.Pos = Point(p.Pos);
                        pl.Visible = true;
                        pl.LookLeft = p.LookLeft;
                        if (p.PlayerId == e.Self.PlayerId)
                        {
                            e.Self.Pos = Point(p.Pos);
                        }
                        AppendLocked(aiId, AiProtocol.EvMove,
                            new { playerId = p.PlayerId, x = p.Pos?.X ?? 0f, y = p.Pos?.Y ?? 0f, velocity = p.Velocity, isMove = p.IsMove, lookLeft = p.LookLeft });
                        break;
                    }
                    case S_MODIFY_PLAYER p:
                    {
                        var pl = GetOrAddPlayer(e, p.PlayerId);
                        ApplyPlayerModify(pl, p.Type, p.Value);
                        if (p.PlayerId == e.Self.PlayerId)
                        {
                            switch (p.Type)
                            {
                                case EModifyPlayerEvent.ChangeCharacter:
                                    e.Self.CharacterId = (int)p.Value;
                                    break;
                                case EModifyPlayerEvent.ChangeHandItem:
                                    e.Self.HandItemId = (int)p.Value;
                                    break;
                                case EModifyPlayerEvent.ChangePlayerState:
                                    e.Self.State = ((EPlayerState)(int)p.Value).ToString();
                                    break;
                            }
                        }
                        AppendLocked(aiId, AiProtocol.EvPlayerModify, new { playerId = p.PlayerId, type = p.Type.ToString(), value = p.Value });
                        break;
                    }
                    case S_MODIFY_MY_PLAYER p:
                    {
                        ApplySelfModify(e.Self, p.Type, p.Value);
                        if (p.Type == EModifyMyPlayerEvent.ChangeColor)
                        {
                            var me = GetOrAddPlayer(e, e.Self.PlayerId);
                            me.Alive = e.Self.Alive;
                        }
                        AppendLocked(aiId, AiProtocol.EvSelfModify, new { type = p.Type.ToString(), value = p.Value });
                        break;
                    }
                    case S_DEAD _:
                    {
                        e.Self.Alive = false;
                        if (e.Players.TryGetValue(e.Self.PlayerId, out var me)) me.Alive = false;
                        AppendLocked(aiId, AiProtocol.EvDead, new { playerId = e.Self.PlayerId });
                        break;
                    }
                    case S_NOTIFY_DEAD _:
                    {
                        if (e.Self.Alive)
                            AppendLocked(aiId, AiProtocol.EvNotifyDead, new { selfSensed = true });
                        break;
                    }
                    case S_NOTIFY_BLACK p:
                    {
                        if (e.Self.Alive && p.PlayerId > 0 && p.PlayerId != e.Self.PlayerId)
                        {
                            if (!e.NotifyBlackIds.Contains(p.PlayerId))
                                e.NotifyBlackIds.Add(p.PlayerId);
                            AppendLocked(aiId, AiProtocol.EvNotifyBlack, new { playerId = p.PlayerId, byHand = p.ByHand });
                        }
                        break;
                    }
                    case S_INIT_MAP p:
                    {
                        foreach (var area in p.AreaInfos)
                        {
                            foreach (var d in area.Devices)
                            {
                                var dev = FromDevice(d, area.RoomId);
                                e.Devices[dev.DeviceId] = dev;
                            }
                        }
                        break;
                    }
                    case S_CURRENT_MAP p:
                    {
                        foreach (var area in p.AreaInfos)
                        {
                            foreach (var d in area.Devices)
                            {
                                var dev = FromDevice(d, area.RoomId);
                                e.Devices[dev.DeviceId] = dev;
                            }
                        }
                        break;
                    }
                    case S_SPAWN_DEVICE p when p.Device != null:
                    {
                        var dev = FromDevice(p.Device, 0);
                        if (e.Devices.TryGetValue(dev.DeviceId, out var old) && old.RoomId != 0)
                            dev.RoomId = old.RoomId;
                        e.Devices[dev.DeviceId] = dev;
                        if (dev.Type == "Corpse")
                        {
                            var victim = GetOrAddPlayer(e, dev.DeviceId);
                            victim.Alive = false;
                            victim.Ghost = true;
                            if (dev.DeviceId == e.Self.PlayerId)
                            {
                                e.Self.Alive = false;
                                e.Self.Ghost = true;
                            }
                        }
                        AppendLocked(aiId, AiProtocol.EvDeviceSpawn,
                            new { deviceId = dev.DeviceId, type = dev.Type, x = dev.Pos?.X ?? 0f, y = dev.Pos?.Y ?? 0f, missionType = dev.MissionType, stateList = dev.StateList });
                        break;
                    }
                    case S_MODIFY_DEVICE p when p.Info != null:
                    {
                        int roomId = e.Devices.TryGetValue(p.Info.DeviceId, out var old) ? old.RoomId : 0;
                        var dev = FromDevice(p.Info, roomId);
                        e.Devices[dev.DeviceId] = dev;
                        if (dev.Type == "ChatDevice" && dev.StateList.Count > 0)
                        {
                            if (dev.StateList[0] == e.Self.PlayerId) e.OccupiedChatDeviceId = dev.DeviceId;
                            else if (e.OccupiedChatDeviceId == dev.DeviceId) e.OccupiedChatDeviceId = 0;
                        }
                        AppendLocked(aiId, AiProtocol.EvDeviceModify,
                            new { deviceId = dev.DeviceId, type = dev.Type, missionType = dev.MissionType, bubble = dev.Bubble, stateList = dev.StateList, infected = dev.IsInfected });
                        break;
                    }
                    case S_REMOVE_DEVICE p:
                    {
                        e.Devices.Remove(p.DeviceId);
                        if (e.OccupiedChatDeviceId == p.DeviceId) e.OccupiedChatDeviceId = 0;
                        AppendLocked(aiId, AiProtocol.EvDeviceRemove, new { deviceId = p.DeviceId });
                        break;
                    }
                    case S_ADD_CLUE p when p.Info != null:
                    {
                        // 0.2.4：S_ADD_CLUE 只更新设备证据气泡，真实内容必须经 S_SCAN_DEVICE 扫描获得。
                        AppendLocked(aiId, AiProtocol.EvClueSignal, new { deviceId = p.DeviceId, added = true, destroyed = p.Info.Destroyed });
                        break;
                    }
                    case S_REMOVE_CLUE p when p.Info != null:
                    {
                        AppendLocked(aiId, AiProtocol.EvClueSignal, new { deviceId = p.DeviceId, added = false, destroyed = p.Info.Destroyed });
                        break;
                    }
                    case S_CLEAR_CLUES p:
                    {
                        // 只清设备证据气泡；已扫描/已获得的线索由客户端 ClueManager 独立保留。
                        AppendLocked(aiId, AiProtocol.EvClueSignal, new { deviceId = p.DeviceId, added = false, cleared = true });
                        break;
                    }
                    case S_ADD_MY_CLUES p:
                    {
                        int added = 0;
                        foreach (var info in p.InfoList)
                        {
                            if (info == null) continue;
                            var clue = FromClue(0, info, e);
                            e.Clues[ClueKey(0, info)] = clue;
                            added++;
                        }
                        var list = p.InfoList.Select(i => new { playerId = i.PlayerId, time = i.Time, roomId = i.RoomId, destroyed = i.Destroyed }).ToList();
                        AppendLocked(aiId, AiProtocol.EvMyClues, new { clues = list, added });
                        break;
                    }
                    case S_LEFT_CLUE p:
                    {
                        var destroyed = p.DestroyedList.Select(i => new { playerId = i.PlayerId, time = i.Time, roomId = i.RoomId }).ToList();
                        AppendLocked(aiId, AiProtocol.EvClueRemove, new { roleFace = p.RoleFace, destroyed = destroyed, left = true });
                        break;
                    }
                    case S_CHAT_MESSAGE p:
                    {
                        object name = null;
                        if (p.PlayerId > 0 && e.Players.TryGetValue(p.PlayerId, out var speaker)) name = speaker.Name;
                        if (p.Type == EChatType.NormalChat || p.Type == EChatType.DeviceChat)
                        {
                            int speakerId = p.PlayerId;
                            if (p.Type == EChatType.DeviceChat && e.OccupiedChatDeviceId > 0 && e.OccupiedChatDeviceId == p.DeviceId)
                                speakerId = e.Self.PlayerId;
                            e.Statements.Add(new AiStatementInfo
                            {
                                SpeakerId = speakerId, Name = name as string, Text = p.Text, Time = p.Time,
                                Channel = p.Type == EChatType.DeviceChat ? "device" : "public", DeviceId = p.DeviceId,
                            });
                            if (e.Statements.Count > 200) e.Statements.RemoveAt(0);
                        }
                        AppendLocked(aiId, AiProtocol.EvChat,
                            new { type = p.Type.ToString(), text = p.Text, playerId = p.PlayerId, name, deviceId = p.DeviceId, time = p.Time, isDead = p.IsDead, seq = p.Seq });
                        break;
                    }
                    case S_CHAT_PHOTO p:
                    {
                        byte[] bytes = p.Data != null && p.Data.Length > 0 ? p.Data.ToByteArray() : null;
                        var info = new AiPhotoInfo
                        {
                            PhotoId = p.PhotoId, PlayerId = p.PlayerId, RecordTime = p.RecordTime, RoomId = p.Room,
                            OwnerId = p.PlayerId,
                            Pos = Point(p.Pos), Bytes = bytes?.Length ?? 0, Preload = p.Preload,
                        };
                        if (bytes != null)
                        {
                            e.PhotoData[p.PhotoId] = bytes;
                            if (!p.Preload)
                            {
                                e.PhotoOrder.Add(p.PhotoId);
                                while (e.PhotoOrder.Count > 32)
                                {
                                    int old = e.PhotoOrder[0];
                                    e.PhotoOrder.RemoveAt(0);
                                    e.PhotoData.Remove(old);
                                    e.Photos.Remove(old);
                                }
                            }
                        }
                        if (p.Preload)
                        {
                            // 调查期预载照片不在客户端 UI 展示；隐藏到正式提交时再提升为可见。
                            break;
                        }
                        if (p.PlayerId == e.Self.PlayerId && e.PendingLocalShotId != 0 &&
                            e.LocalPhotos.TryGetValue(e.PendingLocalShotId, out var pendingShot) && !pendingShot.Submitted)
                        {
                            // 服务端只对正式提交回发 S_CHAT_PHOTO；据此把本地抓拍绑定到正式 photoId 并标记已提交。
                            pendingShot.Submitted = true;
                            pendingShot.SubmittedPhotoId = p.PhotoId;
                            e.PendingLocalShotId = 0;
                            e.PendingLocalSince = 0;
                            AppendLocked(aiId, AiProtocol.EvLocalPhotoSubmitted,
                                new { shotId = pendingShot.PhotoId, photoId = p.PhotoId, bytes = pendingShot.Bytes, roomId = pendingShot.RoomId });
                        }
                        e.Photos[p.PhotoId] = info;
                        AppendLocked(aiId, AiProtocol.EvPhoto,
                            new { photoId = p.PhotoId, playerId = p.PlayerId, recordTime = p.RecordTime, roomId = p.Room, x = p.Pos?.X ?? 0f, y = p.Pos?.Y ?? 0f, bytes = info.Bytes, hasData = bytes != null || e.PhotoData.ContainsKey(p.PhotoId), preload = false, isDead = p.IsDead });
                        break;
                    }
                    case S_SUBMIT_PROPOSITION p when p.Info != null:
                    {
                        if (!p.IsRestore)
                        {
                            e.Propositions.Add(new AiPropositionInfo
                            {
                                SubmittedBy = p.PlayerId, PlayerId = p.Info.PlayerId, Time = p.Info.Time,
                                RoomId = p.Info.RoomId, Destroyed = p.Info.Destroyed, Restore = false,
                            });
                            if (e.Propositions.Count > 100) e.Propositions.RemoveAt(0);
                        }
                        AppendLocked(aiId, AiProtocol.EvProposition,
                            new { playerId = p.PlayerId, infoPlayerId = p.Info.PlayerId, time = p.Info.Time, roomId = p.Info.RoomId, destroyed = p.Info.Destroyed, restore = p.IsRestore });
                        break;
                    }
                    case S_VOTE_TRIAL p:
                    {
                        if (p.PlayerId == e.Self.PlayerId) e.VotedTargetId = p.TargetId;
                        e.Votes[p.PlayerId] = p.TargetId;
                        AppendLocked(aiId, AiProtocol.EvVote, new { playerId = p.PlayerId, targetId = p.TargetId });
                        break;
                    }
                    case S_RESULT_VOTE p:
                    {
                        AppendLocked(aiId, AiProtocol.EvVoteResult,
                            new { votes = p.VoteInfos.Select(v => new { playerId = v.PlayerId, voteCount = v.VoteCount }).ToList() });
                        if (AiPlayersConfig.AutoCompletePacket)
                            e.AckDueAt = Math.Max(e.AckDueAt, now + 0.35f);
                        break;
                    }
                    case S_RESULT_TRIAL p:
                    {
                        AppendLocked(aiId, AiProtocol.EvTrialResult,
                            new { catchId = p.CatchId, blackId = p.BlackId, mastermindId = p.MastermindId, remainingExecute = p.RemainingExecute, remainingId = p.RemainingId, mastermindExecuted = p.MastermindExecuted, executeScene = p.ExecuteScene });
                        if (AiPlayersConfig.AutoCompletePacket)
                            e.AckDueAt = Math.Max(e.AckDueAt, now + 0.35f);
                        break;
                    }
                    case S_USE_EMOTION p:
                    {
                        AppendLocked(aiId, AiProtocol.EvEmote, new { playerId = p.PlayerId, emoticonId = p.EmoticonId });
                        break;
                    }
                    case S_SYSTEM_MESSAGE p:
                    {
                        AppendLocked(aiId, AiProtocol.EvSystem, new { type = p.Type.ToString(), value = p.Value });
                        break;
                    }
                    case S_LOBBY_PRESET p when p.Info != null:
                    {
                        // 该 AI 亲自收到的公开房间预设：ObscureUnfoundClue 与客户端 GameManagerEX 同口径（UnfoundClueClear 取反）。
                        e.ObscureUnfoundClue = !p.Info.UnfoundClueClear;
                        break;
                    }
                    case S_CORPSE_META p:
                    {
                        if (!e.CorpseStatus.TryGetValue(p.CorpseId, out var cs))
                            e.CorpseStatus[p.CorpseId] = cs = new CorpseState();
                        cs.Reported = p.IsReport;
                        cs.Discovered = p.DiscoverdDone;
                        // 仅内部隐藏窗规则使用原始 DeadTime；API 的 corpse deadTime 仍只来自 S_SCAN_CORPSE。
                        cs.MetaKnown = true;
                        cs.DeadTime = p.DeadTime;
                        if (p.IsReport && TimelineVisibleLocked() &&
                            e.Timeline.TryGetValue(p.DeadTime, out var stored) && stored.Frame.IsKill)
                        {
                            var rules = BuildTimelineRulesLocked(e);
                            if (rules.IsShootable(p.DeadTime))
                            {
                                AppendLocked(aiId, AiProtocol.EvTimeline,
                                    new { time = stored.Frame.Time, isKill = true, dark = stored.Frame.Dark, figureCount = stored.Frame.Figures.Count, deviceCount = stored.Frame.Devices.Count });
                            }
                        }
                        AppendLocked(aiId, AiProtocol.EvCorpseMeta,
                            new { corpseId = p.CorpseId, isReport = p.IsReport, discovered = p.DiscoverdDone });
                        break;
                    }
                    case S_SCAN_CORPSE p:
                    {
                        if (e.CorpseStatus.TryGetValue(p.CorpseId, out var cs))
                            cs.Reported = cs.Reported || p.IsReport;
                        else
                            e.CorpseStatus[p.CorpseId] = cs = new CorpseState { Reported = p.IsReport };
                        cs.ScanKnown = true;
                        cs.ScanTime = p.Time;
                        cs.ScanTimeEnd = p.TimeEnd;
                        cs.ScanReporterId = p.ReporterId;
                        AppendLocked(aiId, AiProtocol.EvScanCorpse,
                            new { corpseId = p.CorpseId, time = p.Time, timeEnd = p.TimeEnd, roomId = p.RoomId, isReport = p.IsReport, discoverCount = p.DiscoverCount, reporterId = p.ReporterId, x = p.Pos?.X ?? 0f, y = p.Pos?.Y ?? 0f, isTrigger = p.IsTrigger, hiddenTrick = p.HiddenTrick.ToString() });
                        break;
                    }
                    case S_SCAN_DEVICE p:
                    {
                        int scanDevice = e.PendingScanDeviceId;
                        e.PendingScanDeviceId = 0;
                        int added = 0;
                        foreach (var info in p.InfoList)
                        {
                            if (info == null) continue;
                            var clue = FromClue(scanDevice, info, e);
                            e.Clues[ClueKey(scanDevice, info)] = clue;
                            added++;
                        }
                        var infos = p.InfoList.Select(i => new { playerId = i.PlayerId, time = i.Time, roomId = i.RoomId, destroyed = i.Destroyed }).ToList();
                        AppendLocked(aiId, AiProtocol.EvScanDevice, new { deviceId = scanDevice, clues = infos, added });
                        break;
                    }
                    case S_SABOTAGE_MISSION p:
                    {
                        string missionType = p.MissionType.ToString();
                        e.Sabotage.RemoveAll(s => s.DeviceId == p.DeviceId && s.MissionTypeId == (int)p.MissionType);
                        if (p.IsAdd)
                        {
                            e.Sabotage.Add(new AiSabotageInfo
                            {
                                MissionType = missionType, MissionTypeId = (int)p.MissionType,
                                DeviceId = p.DeviceId, Pos = Point(p.Pos), IsAdd = true,
                            });
                        }
                        AppendLocked(aiId, AiProtocol.EvSabotage,
                            new { missionType, missionTypeId = (int)p.MissionType, deviceId = p.DeviceId, x = p.Pos?.X ?? 0f, y = p.Pos?.Y ?? 0f, add = p.IsAdd, isAdd = p.IsAdd, active = e.Sabotage.Count });
                        break;
                    }
                    case S_MISSION_PROGRESS_PERCENT p:
                    {
                        e.Mission.ProgressPercent = p.Percent;
                        AppendLocked(aiId, AiProtocol.EvMission, new { kind = "progress", percent = p.Percent });
                        break;
                    }
                    case S_MISSION_CLEAR p:
                    {
                        e.Mission.LastClearedType = p.ClearedType;
                        e.Mission.NextType = p.NextType;
                        e.Mission.AddTime = p.AddTime;
                        e.Mission.CompleterId = p.CompleterId;
                        AppendLocked(aiId, AiProtocol.EvMission, new { kind = "clear", clearedType = p.ClearedType, nextType = p.NextType, addTime = p.AddTime, completerId = p.CompleterId });
                        break;
                    }
                    case S_MISSION_START_NOTICE p:
                    {
                        e.Mission.LastStartedType = p.MissionType;
                        AppendLocked(aiId, AiProtocol.EvMission, new { kind = "start", missionType = p.MissionType });
                        break;
                    }
                    case S_MISSION_STATE p:
                    {
                        e.Mission.GoalPoint = p.GoalPoint;
                        e.Mission.CurrentPoint = p.CurrentPoint;
                        e.Mission.ProgressMissionTypes = p.ProgressMissionTypes.ToList();
                        e.Mission.WaitMissionTypes = p.WaitMissionTypes.ToList();
                        AppendLocked(aiId, AiProtocol.EvMission, new { kind = "state", progressTypes = p.ProgressMissionTypes.ToList(), waitTypes = p.WaitMissionTypes.ToList(), currentPoint = p.CurrentPoint, goalPoint = p.GoalPoint });
                        break;
                    }
                    case S_PICK_CHARACTER p:
                    {
                        if (p.PlayerId == e.Self.PlayerId)
                        {
                            e.Pick.ChoiceId = p.CharacterId;
                            e.Pick.RandomReserved = p.CharacterId == -2;
                            e.Pick.Picked = p.CharacterId > 0;
                        }
                        if (p.CharacterId > 0)
                        {
                            if (p.PlayerId == e.Self.PlayerId) e.Self.CharacterId = p.CharacterId;
                            if (e.Players.TryGetValue(p.PlayerId, out var pickedPlayer))
                                pickedPlayer.CharacterId = p.CharacterId;
                        }
                        AppendLocked(aiId, AiProtocol.EvPick,
                            new
                            {
                                kind = p.CharacterId == -2 ? "randomReserved" : "selected",
                                playerId = p.PlayerId, characterId = p.CharacterId,
                            });
                        break;
                    }
                    case S_CANCEL_PICK_CHARACTER p:
                    {
                        if (p.PlayerId == e.Self.PlayerId) e.Pick = new AiPickInfo();
                        AppendLocked(aiId, AiProtocol.EvPick,
                            new { kind = "cancel", playerId = p.PlayerId, characterId = p.CharacterId });
                        break;
                    }
                    case S_COOLTIME_SKILL p:
                    {
                        e.Self.SkillCooltime = p.Cooltime;
                        AppendLocked(aiId, AiProtocol.EvCooltime, new { kind = "skill", cooltime = p.Cooltime });
                        break;
                    }
                    case S_COOLTIME_WEAPON p:
                    {
                        e.Self.WeaponCooltime = p.Cooltime;
                        AppendLocked(aiId, AiProtocol.EvCooltime, new { kind = "weapon", cooltime = p.Cooltime });
                        break;
                    }
                    case S_COOLTIME_DESTROY_EVIDENCE p:
                    {
                        e.Self.DestroyEvidenceCooltime = p.Cooltime;
                        e.Self.CanDestroyEvidence = false;
                        AppendLocked(aiId, AiProtocol.EvCooltime, new { kind = "destroyEvidence", cooltime = p.Cooltime });
                        break;
                    }
                    case S_COOLTIME_SABOTAGE p:
                    {
                        e.Self.EraseStack = p.Stack;
                        e.Self.EraseSlotLimit = p.SlotLimit;
                        e.Self.EraseCooltime = p.Cooltime;
                        AppendLocked(aiId, AiProtocol.EvEraseState, new { stack = p.Stack, slotLimit = p.SlotLimit, cooltime = p.Cooltime });
                        break;
                    }
                    case S_AREA_PUBLIC p:
                    {
                        e.RoomId = p.RoomId;
                        e.IsLight = p.IsLight;
                        AppendLocked(aiId, AiProtocol.EvArea, new { roomId = p.RoomId, isLight = p.IsLight });
                        break;
                    }
                    case S_UPDATE_BROADCAST p:
                    {
                        AppendLocked(aiId, AiProtocol.EvSystem, new { type = "broadcast", broadcastId = p.BroadcastId, isValid = p.IsValid });
                        break;
                    }
                    case S_TIMELINE_FRAME p when p.Frame != null:
                    {
                        bool changed = StoreTimeline(e, p.Offset, p.Frame, out var stored);
                        if (changed && TimelineVisibleLocked())
                        {
                            var rules = BuildTimelineRulesLocked(e);
                            if (rules.IsShootable(stored.Frame.Time))
                            {
                                AppendLocked(aiId, AiProtocol.EvTimeline,
                                    new { time = stored.Frame.Time, isKill = stored.Frame.IsKill, dark = stored.Frame.Dark, figureCount = stored.Frame.Figures.Count, deviceCount = stored.Frame.Devices.Count });
                            }
                        }
                        break;
                    }
                    case S_TIMELINE_ERASE p:
                    {
                        if (!e.Erased.TryGetValue(p.Time, out var set))
                            e.Erased[p.Time] = set = new HashSet<int>();
                        set.Add(p.Figure);
                        if (TimelineVisibleLocked())
                        {
                            var rules = BuildTimelineRulesLocked(e);
                            if (rules.IsShootable(p.Time) && e.Timeline.ContainsKey(p.Time))
                                AppendLocked(aiId, AiProtocol.EvTimelineErase, new { time = p.Time, figure = p.Figure });
                        }
                        break;
                    }
                    case S_REPLAY_FOOTSTEP p:
                    {
                        e.Footsteps.Clear();
                        foreach (var f in p.Footsteps)
                        {
                            if (f == null) continue;
                            e.Footsteps.Add(new AiFootstepInfo { Pos = Point(f.Pos), Angle = f.Angle });
                        }
                        AppendLocked(aiId, AiProtocol.EvReplayFootstep,
                            new
                            {
                                count = e.Footsteps.Count,
                                footsteps = e.Footsteps.Select(f => new { x = f.Pos?.X ?? 0f, y = f.Pos?.Y ?? 0f, angle = f.Angle }).ToList(),
                            });
                        break;
                    }
                    case S_PIN_MOVE p:
                    {
                        float x = p.Pos?.X ?? 0f;
                        float y = p.Pos?.Y ?? 0f;
                        AppendLocked(aiId, AiProtocol.EvPinMove, new { targetId = p.Type, x, y, isForce = p.IsForce, absent = Math.Abs(x) < 0.001f && Math.Abs(y) < 0.001f });
                        break;
                    }
                }
            }
        }

        // ---- 读取接口 ----

        public AiStateResponse Snapshot(long since = -1, string aiId = null, bool includeEvents = false)
        {
            AiStateResponse resp;
            lock (_gate)
            {
                resp = new AiStateResponse
                {
                    Seq = _nextSeq - 1,
                    Phase = ClientPhase(_phase),
                    PhaseRaw = _phase,
                    PhaseTime = _phaseTime,
                    TrialState = _trialState,
                    CurrentTime = _survivalTime > 0 ? _survivalTime : _time,
                    Time = _time,
                    Remain = _remain,
                    SurvivalTime = _survivalTime,
                };
                if (TimelineVisibleLocked())
                {
                    AiEntry target = null;
                    if (!string.IsNullOrEmpty(aiId))
                    {
                        _entries.TryGetValue(aiId, out target);
                    }
                    else
                    {
                        target = _entries.Values.FirstOrDefault(x => x.Timeline.Count > 0) ?? _entries.Values.FirstOrDefault();
                    }
                    if (target != null)
                    {
                        var rules = BuildTimelineRulesLocked(target);
                        foreach (int time in rules.Slots)
                        {
                            if (rules.IsLostSlot(time))
                            {
                                // 丢失帧只暴露槽位与丢失语义，不输出被隐藏帧的任何计数。
                                resp.Timeline.Add(new AiTimelineSummary { Time = time, Lost = true });
                                continue;
                            }
                            if (!target.Timeline.TryGetValue(time, out var stored)) continue;
                            var f = stored.Frame;
                            int erased = target.Erased.TryGetValue(time, out var set) ? set.Count : 0;
                            resp.Timeline.Add(new AiTimelineSummary
                            {
                                Time = time, IsKill = f.IsKill, Dark = f.Dark,
                                FigureCount = f.Figures.Count, ErasedCount = erased,
                            });
                        }
                    }
                }
                foreach (var e in _entries.Values)
                {
                    if (!string.IsNullOrEmpty(aiId) && !string.Equals(e.AiId, aiId, StringComparison.Ordinal))
                        continue;
                    resp.Ais.Add(SnapshotEntry(e));
                }
            }
            if (includeEvents)
            {
                var evs = EventsSince(since, aiId);
                resp.Events = evs.Events;
                resp.Gap = evs.Gap;
            }
            return resp;
        }

        private AiStateEntry SnapshotEntry(AiEntry e)
        {
            var self = CloneSelf(e.Self);
            self.Team = self.Color == "Dark" ? "mastermind" : self.Color == "Black" ? "black" : "white";
            var entry = new AiStateEntry
            {
                AiId = e.AiId,
                Name = e.Name,
                Self = self,
                RoomId = e.RoomId,
                IsLight = e.IsLight,
                Team = BuildTeam(e),
                Tablet = new AiTabletInfo { Open = e.TabletOpen, Allowed = e.TabletAllowed, SeeAll = e.SeeAll },
                SeeAll = e.SeeAll,
                Trial = new AiTrialInfo
                {
                    Round = 1,
                    State = _trialState,
                    CanVote = _trialState == "VotePhase",
                    Voted = e.VotedTargetId > 0,
                    VotedTargetId = e.VotedTargetId,
                },
            };
            bool blackTeam = self.Color == "Black" || self.Color == "Dark";
            foreach (var p in e.Players.Values)
            {
                // 位置与可见性只按主线程 Runtime 下发的合法可见集合过滤；不可见玩家保留公开身份但 Pos=null、Visible=false。
                bool selfPlayer = p.PlayerId == e.Self.PlayerId;
                bool allowed = selfPlayer || (e.VisibilityKnown && e.VisiblePlayerIds.Contains(p.PlayerId));
                bool visible = selfPlayer || (allowed && p.Visible);
                entry.Players.Add(new AiPlayerInfo
                {
                    PlayerId = p.PlayerId, Name = p.Name, CharacterId = p.CharacterId, Alive = p.Alive, Ghost = p.Ghost,
                    IsSpectator = p.IsSpectator, IsDummy = p.IsDummy, Visible = visible, Pos = visible ? ClonePoint(p.Pos) : null,
                    State = p.State, HandItemId = p.HandItemId, LookLeft = p.LookLeft,
                });
            }
            entry.Players.Sort((a, b) => a.PlayerId.CompareTo(b.PlayerId));
            foreach (var c in e.Clues.Values)
            {
                entry.Clues.Add(new AiClueInfo
                {
                    DeviceId = c.DeviceId, DeviceType = c.DeviceType, PlayerId = c.PlayerId, Time = c.Time,
                    RoomId = c.RoomId, Destroyed = c.Destroyed, IsMine = c.IsMine,
                    ClueId = c.ClueId, Kind = c.Kind, Pos = ClonePoint(c.Pos), VictimId = c.VictimId,
                    Discovered = c.Discovered, Reported = c.Reported,
                    Destroyable = blackTeam && c.DeviceId > 0 && c.DeviceType != "Fusebox" &&
                                  !c.Destroyed && c.PlayerId < 11000 && c.DeviceType != "Corpse",
                });
            }
            entry.Clues.Sort((a, b) => a.Time != b.Time ? a.Time.CompareTo(b.Time) : a.DeviceId.CompareTo(b.DeviceId));
            foreach (var d in e.Devices.Values)
            {
                var dev = new AiDeviceInfo
                {
                    DeviceId = d.DeviceId, DeviceType = d.DeviceType, SubType = d.SubType,
                    Type = d.Type, Pos = ClonePoint(d.Pos),
                    ApproachPoints = d.ApproachPoints != null ? new List<AiPoint>(d.ApproachPoints) : new List<AiPoint>(),
                    RoomId = d.RoomId, MissionType = d.MissionType, Bubble = d.Bubble,
                    StateList = new List<int>(d.StateList), IsInfected = d.IsInfected,
                    Kind = d.Type == "ChatDevice" ? "transmitter" : d.Type == "Corpse" ? "corpse" : (d.Type ?? "").ToLowerInvariant(),
                    State = d.StateList.Count > 0 ? d.StateList[0].ToString() : null,
                };
                if (d.Type == "Fusebox" && d.StateList.Count > 0)
                {
                    dev.Broken = d.StateList[0] == 9999;
                    dev.Working = d.StateList[0] == 0;
                    dev.State = dev.Broken ? "broken" : (dev.Working ? "working" : "unknown");
                }
                if (d.Type == "ChatDevice")
                {
                    dev.Claimed = e.OccupiedChatDeviceId == d.DeviceId;
                    dev.Owner = dev.Claimed ? self.PlayerId : (int?)null;
                    dev.State = dev.Claimed ? "claimed" : "idle";
                }
                entry.Devices.Add(dev);
                if (d.Type == "Corpse")
                {
                    bool discovered = e.CorpseStatus.TryGetValue(d.DeviceId, out var status) && status.Discovered;
                    bool reported = e.CorpseStatus.TryGetValue(d.DeviceId, out var status2) && status2.Reported;
                    bool scanKnown = status2 != null && status2.ScanKnown;
                    bool range = scanKnown && status2.ScanTimeEnd > 0;
                    string victimName = null;
                    if (e.Players.TryGetValue(d.DeviceId, out var victim)) victimName = victim.Name;
                    entry.Corpses.Add(new AiCorpseInfo
                    {
                        CorpseId = d.DeviceId, PlayerId = d.DeviceId, VictimId = d.DeviceId, Name = victimName,
                        Pos = ClonePoint(d.Pos), RoomId = d.RoomId, Discovered = discovered, Reported = reported,
                        DeadTime = scanKnown && !range ? status2.ScanTime : (int?)null,
                        DeadTimeKnown = scanKnown && !range,
                        DeadTimeRange = range ? new List<int> { status2.ScanTime, status2.ScanTimeEnd } : null,
                    });
                }
            }
            entry.Devices.Sort((a, b) => a.DeviceId.CompareTo(b.DeviceId));
            entry.Corpses.Sort((a, b) => a.CorpseId.CompareTo(b.CorpseId));
            foreach (var f in e.Footsteps)
                entry.Footsteps.Add(new AiFootstepInfo { Pos = ClonePoint(f.Pos), Angle = f.Angle });
            entry.Gates = new AiGatesInfo
            {
                CanScan = e.Gates.CanScan, ScanLimit = e.Gates.ScanLimit, ScanUsed = e.Gates.ScanUsed,
                ScanRemaining = e.Gates.ScanRemaining, ScannedDeviceIds = new List<int>(e.Gates.ScannedDeviceIds),
                PhotoLimit = e.Gates.PhotoLimit, PhotoFilm = e.Gates.PhotoFilm, CanCapturePhoto = e.Gates.CanCapturePhoto,
                PhotosSubmitted = e.Gates.PhotosSubmitted,
                CanSubmitPhoto = e.Gates.CanSubmitPhoto, IsAlive = e.Gates.IsAlive,
            };
            entry.Mission = new AiMissionInfo
            {
                GoalPoint = e.Mission.GoalPoint, CurrentPoint = e.Mission.CurrentPoint,
                ProgressMissionTypes = new List<int>(e.Mission.ProgressMissionTypes),
                WaitMissionTypes = new List<int>(e.Mission.WaitMissionTypes),
                ProgressPercent = e.Mission.ProgressPercent, LastStartedType = e.Mission.LastStartedType,
                LastClearedType = e.Mission.LastClearedType, NextType = e.Mission.NextType,
                AddTime = e.Mission.AddTime, CompleterId = e.Mission.CompleterId,
            };
            entry.Pick = new AiPickInfo
            {
                ChoiceId = e.Pick.ChoiceId, Picked = e.Pick.Picked, RandomReserved = e.Pick.RandomReserved,
            };
            foreach (var s in e.Sabotage)
                entry.Sabotage.Add(new AiSabotageInfo
                {
                    MissionType = s.MissionType, MissionTypeId = s.MissionTypeId, DeviceId = s.DeviceId,
                    Pos = ClonePoint(s.Pos), IsAdd = s.IsAdd,
                });
            entry.Sabotage.Sort((a, b) => a.DeviceId != b.DeviceId ? a.DeviceId.CompareTo(b.DeviceId) : a.MissionTypeId.CompareTo(b.MissionTypeId));
            foreach (var s in e.Statements) entry.Statements.Add(new AiStatementInfo
            {
                Type = s.Type, SpeakerId = s.SpeakerId, Name = s.Name, Text = s.Text, Time = s.Time, Channel = s.Channel, DeviceId = s.DeviceId,
            });
            foreach (int pid in e.PhotoOrder)
            {
                if (!e.Photos.TryGetValue(pid, out var photo)) continue;
                entry.Photos.Add(new AiPhotoInfo
                {
                    PhotoId = photo.PhotoId, PlayerId = photo.PlayerId, OwnerId = photo.PlayerId,
                    RecordTime = photo.RecordTime, RoomId = photo.RoomId, Pos = ClonePoint(photo.Pos),
                    Bytes = photo.Bytes, Preload = photo.Preload,
                });
            }
            foreach (int sid in e.LocalPhotoOrder)
            {
                if (!e.LocalPhotos.TryGetValue(sid, out var local)) continue;
                entry.LocalPhotos.Add(ClonePhoto(local));
                if (!local.Submitted) entry.OwnPhotos.Add(ClonePhoto(local));
            }
            foreach (var prop in e.Propositions) entry.Propositions.Add(new AiPropositionInfo
            {
                Type = prop.Type, SubmittedBy = prop.SubmittedBy, PlayerId = prop.PlayerId, Time = prop.Time,
                RoomId = prop.RoomId, Destroyed = prop.Destroyed, Restore = prop.Restore,
            });
            foreach (var kv in e.Votes) entry.Votes.Add(new AiVoteInfo { PlayerId = kv.Key, TargetId = kv.Value });
            entry.CurrentTime = _survivalTime > 0 ? _survivalTime : _time;
            return entry;
        }

        public AiEventsResponse EventsSince(long since, string aiId = null)
        {
            lock (_gate)
            {
                var resp = new AiEventsResponse { Seq = _nextSeq - 1 };
                var (_, items) = _events.Snapshot();
                if (items.Length > 0 && since < items[0].Seq - 1)
                    resp.Gap = true;
                foreach (var ev in items)
                {
                    if (ev.Seq <= since) continue;
                    if (!string.IsNullOrEmpty(aiId) && ev.AiId != null && !string.Equals(ev.AiId, aiId, StringComparison.Ordinal))
                        continue;
                    resp.Events.Add(ev);
                }
                return resp;
            }
        }

        public bool TryGetPhoto(string aiId, int photoId, out byte[] bytes, out AiPhotoInfo info)
        {
            lock (_gate)
            {
                bytes = null;
                info = null;
                if (!_entries.TryGetValue(aiId, out var e)) return false;
                if (photoId < 0)
                {
                    if (e.LocalPhotoData.TryGetValue(photoId, out var localData)) bytes = localData;
                    if (e.LocalPhotos.TryGetValue(photoId, out var localInfo)) info = ClonePhoto(localInfo);
                    return info != null;
                }
                if (e.PhotoData.TryGetValue(photoId, out var data)) bytes = data;
                if (e.Photos.TryGetValue(photoId, out var pi)) info = pi;
                return info != null;
            }
        }

        /// <summary>把一张本地抓拍照片存入该 AI 的相册并消耗 1 张胶片；PhotoId 为负的 shotId。</summary>
        public bool TryAddLocalPhoto(string aiId, byte[] jpeg, AiPoint pos, int roomId, int recordTime, bool forged,
            out AiPhotoInfo info, out string error)
        {
            info = null;
            error = null;
            if (jpeg == null || jpeg.Length == 0) { error = "照片为空"; return false; }
            if (jpeg.Length > 163840) { error = "照片超过 160KB 上限"; return false; }
            if (pos == null) { error = "缺少照片位置"; return false; }
            if (recordTime < 0) { error = "RecordTime 不能为负"; return false; }
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e)) { error = "AI 不存在"; return false; }
                if (e.Self.PlayerId <= 0) { error = "AI 玩家编号未就绪"; return false; }
                if (e.LocalFilm <= 0) { error = $"本地胶片已用完（本轮上限 {e.LocalPhotoLimit} 张）"; return false; }
                if (forged)
                {
                    if (recordTime <= 0) { error = "当前视野（RecordTime=0）不允许伪造剪影"; return false; }
                    if (e.Self.Color != "Black") { error = "只有黑方可以伪造过去视剪影"; return false; }
                }
                if (recordTime > 0)
                {
                    if (!TimelineVisibleLocked() || !e.Timeline.ContainsKey(recordTime))
                    {
                        error = $"时间点 {recordTime} 不是该 AI 合法收到的过去帧";
                        return false;
                    }
                    var rules = BuildTimelineRulesLocked(e);
                    if (!rules.IsShootable(recordTime))
                    {
                        error = $"时间点 {recordTime} 被隐藏/移除或为丢失帧，不能生成过去视照片";
                        return false;
                    }
                }
                if (e.LocalShotSeq >= int.MaxValue - 1) { error = "本地照片编号耗尽"; return false; }
                int shotId = -(++e.LocalShotSeq);
                var created = new AiPhotoInfo
                {
                    PhotoId = shotId, PlayerId = e.Self.PlayerId, OwnerId = e.Self.PlayerId,
                    RecordTime = recordTime, RoomId = roomId, Pos = ClonePoint(pos), Bytes = jpeg.Length,
                    Preload = false, Local = true, Submitted = false, SubmittedPhotoId = 0, Forged = forged,
                };
                e.LocalFilm--;
                e.LocalPhotos[shotId] = created;
                e.LocalPhotoData[shotId] = jpeg;
                e.LocalPhotoOrder.Add(shotId);
                AppendLocked(aiId, AiProtocol.EvLocalPhoto, new
                {
                    shotId, photoId = shotId, roomId, x = pos.X, y = pos.Y, bytes = jpeg.Length,
                    recordTime, forged, local = true,
                    film = e.LocalFilm, limit = e.LocalPhotoLimit,
                });
                info = ClonePhoto(created);
                return true;
            }
        }

        /// <summary>进入新一轮侦探阶段时清空本地相册并把胶片补满到 PhotoLimit（与客户端 StartDetective → RefillFilm 对应）。</summary>
        public void ResetLocalPhotos(string aiId, int photoLimit)
        {
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e)) return;
                e.ClearLocalAlbum();
                e.LocalShotSeq = 0;
                e.LocalPhotoLimit = Math.Max(0, photoLimit);
                e.LocalFilm = e.LocalPhotoLimit;
            }
        }

        public int GetLocalPhotoFilm(string aiId)
        {
            lock (_gate) return _entries.TryGetValue(aiId, out var e) ? e.LocalFilm : 0;
        }

        /// <summary>开始提交一张本地照片：校验存在/未提交/无待确认请求并置为等待服务端 S_CHAT_PHOTO 回执。</summary>
        public bool TryBeginLocalPhotoSubmit(string aiId, int shotId, double now, out byte[] jpeg, out AiPhotoInfo shot, out string error)
        {
            jpeg = null;
            shot = null;
            error = null;
            if (shotId >= 0) { error = "shotId 必须是负的本地照片 id"; return false; }
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e)) { error = "AI 不存在"; return false; }
                if (!e.LocalPhotos.TryGetValue(shotId, out var info))
                {
                    error = $"本地照片 {shotId} 不存在（可能已在新一轮清除）";
                    return false;
                }
                if (info.Submitted)
                {
                    error = $"本地照片 {shotId} 已提交（服务端照片 #{info.SubmittedPhotoId}）";
                    return false;
                }
                if (info.Forged && info.RecordTime <= 0) { error = "伪造剪影必须来自非零 RecordTime 的过去帧"; return false; }
                if (e.PendingLocalShotId != 0)
                {
                    if (now - e.PendingLocalSince < 15.0)
                    {
                        error = "上一张本地照片正在等待服务端确认";
                        return false;
                    }
                    e.PendingLocalShotId = 0;
                    e.PendingLocalSince = 0;
                }
                if (!e.LocalPhotoData.TryGetValue(shotId, out var data) || data == null || data.Length == 0)
                {
                    error = "本地照片数据不可用";
                    return false;
                }
                if (data.Length > 163840) { error = "本地照片超过 160KB 上限"; return false; }
                e.PendingLocalShotId = shotId;
                e.PendingLocalSince = now;
                jpeg = data;
                shot = ClonePhoto(info);
                return true;
            }
        }

        public void CancelLocalPhotoSubmit(string aiId, int shotId)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(aiId, out var e) && e.PendingLocalShotId == shotId)
                {
                    e.PendingLocalShotId = 0;
                    e.PendingLocalSince = 0;
                }
            }
        }

        public void ExpirePendingLocalPhoto(string aiId, double now, double timeoutSeconds)
        {
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e) || e.PendingLocalShotId == 0) return;
                if (now - e.PendingLocalSince >= timeoutSeconds)
                {
                    e.PendingLocalShotId = 0;
                    e.PendingLocalSince = 0;
                }
            }
        }

        public bool TryGetTimeline(string aiId, int time, out AiTimelineFrame frame)
        {
            lock (_gate)
            {
                frame = null;
                if (!TimelineVisibleLocked()) return false;
                AiEntry e;
                if (!string.IsNullOrEmpty(aiId))
                {
                    if (!_entries.TryGetValue(aiId, out e)) return false;
                }
                else
                {
                    e = _entries.Values.FirstOrDefault(x => x.Timeline.Count > 0) ?? _entries.Values.FirstOrDefault();
                }
                if (e == null || !e.Timeline.TryGetValue(time, out var stored)) return false;
                var rules = BuildTimelineRulesLocked(e);
                if (!rules.IsShootable(time)) return false;
                frame = CloneFrame(stored.Frame);
                if (e.Erased.TryGetValue(time, out var erased))
                    frame.ErasedFigures.AddRange(erased.OrderBy(x => x));
                return true;
            }
        }

        /// <summary>
        /// 过去视抓拍门禁：time 必须是该 AI 合法可见、未被隐藏且非丢失的过去帧。
        /// 返回帧内容与擦除集合；隐藏帧/相邻移除帧/丢失帧一律拒绝，不泄露被隐藏帧。
        /// </summary>
        public bool TryResolvePastFrame(string aiId, int time, out AiTimelineFrame frame, out bool lost,
            out List<int> erasedFigures, out string error)
        {
            frame = null;
            lost = false;
            erasedFigures = null;
            error = null;
            if (time <= 0)
            {
                error = "过去帧 time 必须为正整数";
                return false;
            }
            lock (_gate)
            {
                if (!TimelineVisibleLocked())
                {
                    error = "当前阶段不可抓拍过去视";
                    return false;
                }
                if (string.IsNullOrEmpty(aiId) || !_entries.TryGetValue(aiId, out var e))
                {
                    error = "AI 不存在";
                    return false;
                }
                var rules = BuildTimelineRulesLocked(e);
                if (!e.Timeline.TryGetValue(time, out var stored))
                {
                    if (rules.ContainsSlot(time) && rules.IsLostSlot(time))
                    {
                        lost = true;
                        error = $"时间点 {time} 是丢失帧（录音损坏），不能抓拍过去视";
                    }
                    else
                    {
                        error = $"时间点 {time} 不是该 AI 合法可见的时间线帧";
                    }
                    return false;
                }
                if (!rules.ContainsSlot(time))
                {
                    error = $"时间点 {time} 已被隐藏或移除，不能抓拍过去视";
                    return false;
                }
                if (rules.IsLostSlot(time))
                {
                    lost = true;
                    error = $"时间点 {time} 是丢失帧（录音损坏），不能抓拍过去视";
                    return false;
                }
                frame = CloneFrame(stored.Frame);
                erasedFigures = e.Erased.TryGetValue(time, out var set) ? set.OrderBy(x => x).ToList() : new List<int>();
                return true;
            }
        }

        public float PhaseTime()
        {
            lock (_gate) return _phaseTime;
        }

        public int TotalEvents()
        {
            lock (_gate) return (int)(_nextSeq - 1);
        }

        // ---- 内部辅助 ----

        private bool TimelineVisibleLocked()
            => _phase == "Detective" || _phase == "Trial" || _phase == "TotalResult";

        private AiTimelineRules BuildTimelineRulesLocked(AiEntry e)
        {
            var frames = new List<AiTimelineFrameMeta>(e.Timeline.Count);
            foreach (var kv in e.Timeline)
            {
                frames.Add(new AiTimelineFrameMeta
                {
                    Time = kv.Key,
                    IsKill = kv.Value.Frame.IsKill,
                    AttackTime = kv.Value.AttackTime,
                });
            }
            var corpses = new List<AiTimelineCorpseMeta>();
            foreach (var kv in e.CorpseStatus)
            {
                if (!kv.Value.MetaKnown) continue;
                corpses.Add(new AiTimelineCorpseMeta
                {
                    DeadTime = kv.Value.DeadTime,
                    VictimId = kv.Key,
                    IsReport = kv.Value.Reported,
                });
            }
            return AiTimelineRules.Compute(e.TimelineOffset, e.ObscureUnfoundClue, frames, corpses);
        }

        private List<object> BuildTimelineReadyLocked(AiEntry e)
        {
            var rules = BuildTimelineRulesLocked(e);
            var frames = new List<object>();
            foreach (int time in rules.Slots)
            {
                if (rules.IsLostSlot(time))
                {
                    frames.Add(new { time, lost = true, isKill = false, dark = false, figureCount = 0, deviceCount = 0 });
                    continue;
                }
                if (!e.Timeline.TryGetValue(time, out var stored)) continue;
                var f = stored.Frame;
                frames.Add(new
                {
                    time, lost = false, isKill = f.IsKill, dark = f.Dark,
                    figureCount = f.Figures.Count, deviceCount = f.Devices.Count,
                });
            }
            return frames;
        }

        private static string ClientPhase(string raw)
        {
            switch (raw)
            {
                case "Survive": return "survive";
                case "Detective": return "detective";
                case "Trial": return "trial";
                case "TotalResult": return "ended";
                default: return "lobby";
            }
        }

        /// <summary>记录本 AI 即将扫描的设备；S_SCAN_DEVICE 不带 DeviceId，只能由请求上下文配对。</summary>
        public void NoteScanRequest(string aiId, int deviceId)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(aiId, out var e)) e.PendingScanDeviceId = deviceId;
            }
        }

        public void SetOccupiedChatDevice(string aiId, int deviceId)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(aiId, out var e)) e.OccupiedChatDeviceId = deviceId;
            }
        }

        /// <summary>由主线程 Runtime 下发该 AI 的合法可见玩家集合与平板状态；Snapshot 据此隐藏不可见位置。</summary>
        public void SetClientVisibility(string aiId, IEnumerable<int> visiblePlayerIds, bool seeAll, bool tabletOpen, bool tabletAllowed)
        {
            lock (_gate)
            {
                if (!_entries.TryGetValue(aiId, out var e)) return;
                e.VisibilityKnown = true;
                e.SeeAll = seeAll;
                e.TabletOpen = tabletOpen;
                e.TabletAllowed = tabletAllowed;
                e.VisiblePlayerIds.Clear();
                if (visiblePlayerIds != null)
                    foreach (int id in visiblePlayerIds) e.VisiblePlayerIds.Add(id);
            }
        }

        public void SetClientGates(string aiId, AiGatesInfo gates)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(aiId, out var e)) e.Gates = gates ?? new AiGatesInfo();
            }
        }

        private AiPlayerInfo GetOrAddPlayer(AiEntry e, int playerId)
        {
            if (!e.Players.TryGetValue(playerId, out var pl))
            {
                pl = new AiPlayerInfo { PlayerId = playerId };
                e.Players[playerId] = pl;
            }
            return pl;
        }

        private void ApplyPublicPlayer(AiEntry e, PublicPlayerInfo p, bool visible)
        {
            var pl = GetOrAddPlayer(e, p.PlayerId);
            pl.CharacterId = p.CharacterId;
            pl.Pos = Point(p.Pos);
            pl.Visible = visible;
            pl.State = p.State.ToString();
            pl.HandItemId = p.HandItemId;
            pl.LookLeft = p.LookLeft;
            pl.Ghost = p.IsGhost;
            pl.Alive = !p.IsGhost;
            if (p.PlayerId == e.Self.PlayerId)
            {
                e.Self.CharacterId = p.CharacterId;
                e.Self.Pos = Point(p.Pos);
                e.Self.State = p.State.ToString();
                e.Self.HandItemId = p.HandItemId;
                e.Self.Alive = !p.IsGhost;
                e.Self.Ghost = p.IsGhost;
            }
        }

        private static void ApplyPlayerModify(AiPlayerInfo pl, EModifyPlayerEvent type, float value)
        {
            switch (type)
            {
                case EModifyPlayerEvent.ChangeCharacter:
                    pl.CharacterId = (int)value;
                    break;
                case EModifyPlayerEvent.ChangeHandItem:
                    pl.HandItemId = (int)value;
                    break;
                case EModifyPlayerEvent.ChangePlayerState:
                    pl.State = ((EPlayerState)(int)value).ToString();
                    break;
            }
        }

        private static void ApplySelfModify(AiSelfInfo self, EModifyMyPlayerEvent type, float value)
        {
            switch (type)
            {
                case EModifyMyPlayerEvent.ChangeColor:
                    self.Color = ((EPlayerColor)(int)value).ToString();
                    break;
                case EModifyMyPlayerEvent.ChangeSpeed:
                    self.Speed = value > 0f ? value : 560f;
                    break;
                case EModifyMyPlayerEvent.CanUseItem:
                    self.CanUseItem = value > 0.5f;
                    break;
                case EModifyMyPlayerEvent.CanAttack:
                    self.CanAttack = value > 0.5f;
                    break;
                case EModifyMyPlayerEvent.CanUseSkill:
                    self.CanUseSkill = value > 0.5f;
                    break;
                case EModifyMyPlayerEvent.ChangeSkillState:
                    self.SkillState = (int)value;
                    break;
                case EModifyMyPlayerEvent.RemainKill:
                    self.RemainKill = (int)value;
                    break;
                case EModifyMyPlayerEvent.ChangeSkill:
                    self.SkillCooltime = 0;
                    break;
            }
        }

        private AiTeamInfo BuildTeam(AiEntry e)
        {
            var team = new AiTeamInfo();
            bool dark = e.Self.Color == "Dark";
            bool black = e.Self.Color == "Black";
            team.IsBlackTeam = dark || black;
            team.IsMastermind = dark;
            team.Role = dark ? "mastermind" : black ? "black" : null;
            team.NotifiedIds.AddRange(e.NotifyBlackIds);
            if (dark)
            {
                team.MastermindId = e.Self.PlayerId;
                foreach (int id in e.NotifyBlackIds) if (!team.BlackIds.Contains(id)) team.BlackIds.Add(id);
            }
            else if (black)
            {
                team.BlackIds.Add(e.Self.PlayerId);
                if (e.NotifyBlackIds.Count > 0) team.MastermindId = e.NotifyBlackIds[0];
            }
            if (team.IsBlackTeam)
            {
                foreach (int id in team.BlackIds) if (id > 0 && !team.Members.Contains(id)) team.Members.Add(id);
                if (team.MastermindId > 0 && !team.Members.Contains(team.MastermindId)) team.Members.Add(team.MastermindId);
                if (e.Self.PlayerId > 0 && !team.Members.Contains(e.Self.PlayerId)) team.Members.Add(e.Self.PlayerId);
                if (dark && team.BlackIds.Count > 0)
                {
                    team.PartnerId = team.BlackIds[0];
                    team.PartnerRole = "black";
                }
                else if (black && team.MastermindId > 0)
                {
                    team.PartnerId = team.MastermindId;
                    team.PartnerRole = "mastermind";
                }
            }
            return team;
        }

        private static AiSelfInfo CloneSelf(AiSelfInfo s)
        {
            return new AiSelfInfo
            {
                PlayerId = s.PlayerId, Name = s.Name, Color = s.Color, CharacterId = s.CharacterId, Alive = s.Alive, Ready = s.Ready,
                Ghost = s.Ghost, IsSpectator = s.IsSpectator, CanUseItem = s.CanUseItem,
                CanAttack = s.CanAttack, CanUseSkill = s.CanUseSkill, SkillState = s.SkillState, Speed = s.Speed,
                Pos = ClonePoint(s.Pos), HandItemId = s.HandItemId, State = s.State, RemainKill = s.RemainKill,
                EraseStack = s.EraseStack, EraseSlotLimit = s.EraseSlotLimit, EraseCooltime = s.EraseCooltime,
                CanDestroyEvidence = s.CanDestroyEvidence, DestroyEvidenceCooltime = s.DestroyEvidenceCooltime,
                WeaponCooltime = s.WeaponCooltime, SkillCooltime = s.SkillCooltime,
                Team = s.Color == "Dark" ? "mastermind" : s.Color == "Black" ? "black" : "white",
            };
        }

        private static AiPoint Point(PosInfo p) => p == null ? null : new AiPoint(p.X, p.Y);
        private static AiPoint ClonePoint(AiPoint p) => p == null ? null : new AiPoint(p.X, p.Y);

        private static AiPhotoInfo ClonePhoto(AiPhotoInfo p)
        {
            if (p == null) return null;
            return new AiPhotoInfo
            {
                PhotoId = p.PhotoId, PlayerId = p.PlayerId, OwnerId = p.OwnerId, RecordTime = p.RecordTime,
                RoomId = p.RoomId, Pos = ClonePoint(p.Pos), Bytes = p.Bytes, Preload = p.Preload,
                Local = p.Local, Submitted = p.Submitted, SubmittedPhotoId = p.SubmittedPhotoId, Forged = p.Forged,
            };
        }

        private static AiDeviceInfo FromDevice(DeviceInfo info, int roomId)
        {
            Data.DeviceData data = null;
            try { Managers.Data?.DeviceDic?.TryGetValue(info.DeviceId, out data); }
            catch { }
            var d = new AiDeviceInfo
            {
                DeviceId = info.DeviceId, DeviceType = (int)info.Type, SubType = data?.SubType ?? 0,
                Type = info.Type.ToString(),
                Pos = Point(info.Pos), RoomId = roomId, MissionType = info.MissionType, Bubble = info.Bubble,
                IsInfected = info.IsInfected,
            };
            if (info.StateList != null) d.StateList.AddRange(info.StateList);
            try
            {
                d.ApproachPoints.AddRange(AiApproachGeometry.Build(info, data));
            }
            catch
            {
                // 静态交互矩形只增强站位，不阻断公开设备观察。
            }
            return d;
        }

        private static (int DeviceId, int PlayerId, int Time, int RoomId) ClueKey(int deviceId, PropositionInfo info)
            => (deviceId, info.PlayerId, info.Time, info.RoomId);

        private AiClueInfo FromClue(int deviceId, PropositionInfo info, AiEntry e)
        {
            string type = null;
            AiPoint pos = null;
            if (e.Devices.TryGetValue(deviceId, out var d))
            {
                type = d.Type;
                pos = ClonePoint(d.Pos);
            }
            return new AiClueInfo
            {
                DeviceId = deviceId, DeviceType = type, PlayerId = info.PlayerId, Time = info.Time,
                RoomId = info.RoomId, Destroyed = info.Destroyed, IsMine = info.PlayerId == e.Self.PlayerId,
                ClueId = deviceId > 0 ? deviceId.ToString() : null,
                Kind = "clue",
                Pos = pos,
            };
        }

        private bool StoreTimeline(AiEntry e, int offset, TimelineFrame src, out StoredTimelineFrame stored)
        {
            e.TimelineOffset = offset;
            // 与客户端 TimelineMirror.Put 同语义：已存在的击杀帧不会被非击杀帧覆盖，其余按到达覆盖。
            if (e.Timeline.TryGetValue(src.Time, out var existing) && existing.Frame.IsKill && !src.IsKill)
            {
                stored = existing;
                return false;
            }
            var frame = new AiTimelineFrame
            {
                Time = src.Time, IsKill = src.IsKill, Dark = src.Dark,
            };
            foreach (var f in src.Figures)
            {
                frame.Figures.Add(new AiTimelineFigure
                {
                    Type = f.Type.ToString(), Pos = Point(f.Pos), LookLeft = f.LookLeft, State = f.State.ToString(),
                    HandItemId = f.HandItemId, DownFront = f.DownFront, Moving = f.Moving,
                });
            }
            foreach (var d in src.Devices)
            {
                var dev = new AiTimelineDeviceState { DeviceId = d.DeviceId };
                dev.StateList.AddRange(d.StateList);
                frame.Devices.Add(dev);
            }
            foreach (var item in src.Items)
            {
                var obj = FromTimelineObject(item);
                if (obj != null) frame.Items.Add(obj);
            }
            foreach (var summon in src.Summons)
            {
                var obj = FromTimelineObject(summon);
                if (obj != null) frame.Summons.Add(obj);
            }
            stored = new StoredTimelineFrame { Frame = frame, AttackTime = src.AttackTime };
            e.Timeline[src.Time] = stored;
            return true;
        }

        private static AiTimelineObject FromTimelineObject(DeviceInfo info)
        {
            if (info == null) return null;
            var obj = new AiTimelineObject
            {
                DeviceType = (int)info.Type,
                Type = info.Type.ToString(),
                Pos = Point(info.Pos),
            };
            if (info.StateList != null) obj.StateList.AddRange(info.StateList);
            return obj;
        }

        private static AiTimelineFrame CloneFrame(AiTimelineFrame src)
        {
            var f = new AiTimelineFrame { Time = src.Time, IsKill = src.IsKill, Dark = src.Dark };
            foreach (var fig in src.Figures)
            {
                f.Figures.Add(new AiTimelineFigure
                {
                    Type = fig.Type, Pos = ClonePoint(fig.Pos), LookLeft = fig.LookLeft, State = fig.State,
                    HandItemId = fig.HandItemId, DownFront = fig.DownFront, Moving = fig.Moving,
                });
            }
            foreach (var d in src.Devices)
            {
                var dev = new AiTimelineDeviceState { DeviceId = d.DeviceId };
                dev.StateList.AddRange(d.StateList);
                f.Devices.Add(dev);
            }
            foreach (var item in src.Items)
            {
                var obj = new AiTimelineObject { DeviceType = item.DeviceType, Type = item.Type, Pos = ClonePoint(item.Pos) };
                if (item.StateList != null) obj.StateList.AddRange(item.StateList);
                f.Items.Add(obj);
            }
            foreach (var summon in src.Summons)
            {
                var obj = new AiTimelineObject { DeviceType = summon.DeviceType, Type = summon.Type, Pos = ClonePoint(summon.Pos) };
                if (summon.StateList != null) obj.StateList.AddRange(summon.StateList);
                f.Summons.Add(obj);
            }
            return f;
        }

        private sealed class AiEntry
        {
            public string AiId;
            public string Name;
            public AiSelfInfo Self = new AiSelfInfo();
            public readonly Dictionary<int, AiPlayerInfo> Players = new Dictionary<int, AiPlayerInfo>();
            public readonly Dictionary<(int DeviceId, int PlayerId, int Time, int RoomId), AiClueInfo> Clues =
                new Dictionary<(int DeviceId, int PlayerId, int Time, int RoomId), AiClueInfo>();
            public readonly Dictionary<int, AiDeviceInfo> Devices = new Dictionary<int, AiDeviceInfo>();
            public readonly List<int> NotifyBlackIds = new List<int>();
            public readonly Dictionary<int, AiPhotoInfo> Photos = new Dictionary<int, AiPhotoInfo>();
            public readonly Dictionary<int, byte[]> PhotoData = new Dictionary<int, byte[]>();
            public readonly List<int> PhotoOrder = new List<int>();
            public readonly Dictionary<int, AiPhotoInfo> LocalPhotos = new Dictionary<int, AiPhotoInfo>();
            public readonly Dictionary<int, byte[]> LocalPhotoData = new Dictionary<int, byte[]>();
            public readonly List<int> LocalPhotoOrder = new List<int>();
            public int LocalShotSeq;
            public int LocalFilm;
            public int LocalPhotoLimit;
            public int PendingLocalShotId;
            public double PendingLocalSince;
            public readonly List<AiStatementInfo> Statements = new List<AiStatementInfo>();
            public readonly List<AiPropositionInfo> Propositions = new List<AiPropositionInfo>();
            public readonly Dictionary<int, int> Votes = new Dictionary<int, int>();
            public readonly Dictionary<int, HashSet<int>> Erased = new Dictionary<int, HashSet<int>>();
            public readonly Dictionary<int, CorpseState> CorpseStatus = new Dictionary<int, CorpseState>();
            public readonly Dictionary<int, StoredTimelineFrame> Timeline = new Dictionary<int, StoredTimelineFrame>();
            public int TimelineOffset = -1;
            public bool ObscureUnfoundClue = true;
            public readonly List<AiFootstepInfo> Footsteps = new List<AiFootstepInfo>();
            public AiGatesInfo Gates = new AiGatesInfo();
            public AiMissionInfo Mission = new AiMissionInfo();
            public AiPickInfo Pick = new AiPickInfo();
            public readonly HashSet<int> VisiblePlayerIds = new HashSet<int>();
            public bool VisibilityKnown;
            public bool SeeAll;
            public bool TabletOpen;
            public bool TabletAllowed;
            public readonly List<AiSabotageInfo> Sabotage = new List<AiSabotageInfo>();
            public double AckDueAt = -1;
            public int RoomId;
            public bool? IsLight;
            public int OccupiedChatDeviceId;
            public int PendingScanDeviceId;
            public int VotedTargetId;

            public void ClearLocalAlbum()
            {
                LocalPhotos.Clear();
                LocalPhotoData.Clear();
                LocalPhotoOrder.Clear();
                PendingLocalShotId = 0;
                PendingLocalSince = 0;
            }
        }

        private sealed class CorpseState
        {
            public bool Discovered;
            public bool Reported;
            public bool ScanKnown;
            public int ScanTime;
            public int ScanTimeEnd;
            public int ScanReporterId;
            // 仅内部时间线隐藏规则使用；不进入 AiCorpseInfo 的死亡时刻字段。
            public bool MetaKnown;
            public int DeadTime;
        }

        private sealed class StoredTimelineFrame
        {
            public AiTimelineFrame Frame;
            // 内部精确隐藏窗计算用；AiTimelineFrame 不序列化该字段。
            public int AttackTime;
        }
    }
}
