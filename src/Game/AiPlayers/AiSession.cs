// 作用：在房主大厅中创建、查找与清理普通玩家语义的合成会话；不处理意图与观察优先级。
using System;
using System.Collections.Generic;
using System.Linq;
using DummyClient;
using Protocol;
using Server;
using Server.Game;
using Steamworks;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>一个合成 AI 玩家的会话、服务端玩家对象与其观察接收端。</summary>
    internal sealed class AiHandle
    {
        public string AiId;
        public string Name;
        public int PlayerId;
        public Server.Game.Player Player;
        /// <summary>原版客户端 Player 实体（仅 UseClientEntity 时创建；不进 PlayerManager 的缓存与玩家表）。</summary>
        public global::Player ClientEntity;
        public HostPeerSession Session;
        public AiSink Sink;
    }

    /// <summary>
    /// 合成 AI 玩家不是假人：不调用 ConvertToDummy，因此仍会被服务端计入开局/阶段完成人数，
    /// 能够移动、交互、发言、拖尸、投票，也正常等待 C_COMPLETE_PACKET。
    /// </summary>
    internal static class AiSession
    {
        private const ulong SyntheticSteamBase = 0x1100000000000000UL;
        private static readonly Dictionary<string, AiHandle> Active = new Dictionary<string, AiHandle>(StringComparer.Ordinal);
        private static readonly List<AiHandle> Ordered = new List<AiHandle>();
        private static ulong _nextSyntheticSteam = SyntheticSteamBase;

        public static IReadOnlyList<AiHandle> All => Ordered;

        public static AiHandle Find(string aiId)
        {
            if (string.IsNullOrEmpty(aiId)) return null;
            return Active.TryGetValue(aiId, out var handle) ? handle : null;
        }

        public static AiHandle FindByPlayerId(int playerId)
            => Ordered.FirstOrDefault(h => h != null && h.PlayerId == playerId);

        public static bool TryCreate(AiHub hub, string rawAiId, string rawName, int characterId, int capacity,
            out AiHandle handle, out string error, out string text)
        {
            handle = null;
            error = null;
            text = null;

            if (!AiPlayersConfig.Enabled)
            {
                error = "disabled";
                text = "AI 玩家功能已在配置中关闭。";
                return false;
            }
            if (!HostGuard.IsHost)
            {
                error = "host only";
                text = "只有房主才能创建 AI 玩家。";
                return false;
            }
            var room = GameRoom.Instance;
            if (room == null || room.Host == null)
            {
                error = "no room";
                text = "尚未进入房间（需要先创建/进入联机大厅）。";
                return false;
            }
            if (room.State != EGameState.Lobby)
            {
                error = "lobby only";
                text = $"当前阶段 {room.State}，只有回到大厅才能创建 AI 玩家。";
                return false;
            }
            if (room.IsTransitioning)
            {
                error = "room busy";
                text = "房间正在切换阶段，请稍候再创建 AI 玩家。";
                return false;
            }

            Prune(room);
            if (Ordered.Count >= Math.Max(1, AiPlayersConfig.MaxAiPlayers))
            {
                error = "too many ais";
                text = $"AI 玩家数量已达配置上限 {AiPlayersConfig.MaxAiPlayers}。";
                return false;
            }
            if (capacity <= 0) capacity = Define.MAX_PLAYER_COUNT;
            if (room.Players.Count >= capacity)
            {
                error = "room full";
                text = $"房间已满（{room.Players.Count}/{capacity} 人），无法再加入 AI。";
                return false;
            }
            int startSlots = Managers.Data?.MapData?.StartPosList?.Count ?? 0;
            if (startSlots <= 0 || room.Players.Count >= startSlots)
            {
                error = "room full";
                text = $"地图只有 {startSlots} 个出生点，无法再容纳 AI 玩家（否则开局分配出生点会越界）。";
                return false;
            }
            if (!ObjectUtils.HasFreeSeat())
            {
                error = "room full";
                text = "没有空闲座位（座位表上限 16）。";
                return false;
            }
            if (!PlayerName.TrySanitize(rawName, out string name, out string nameError))
            {
                error = "invalid name";
                text = nameError;
                return false;
            }
            if (room.Players.Any(p => p != null && p.Name == name))
            {
                error = "duplicate name";
                text = $"房间内已有人叫「{name}」，换一个昵称。";
                return false;
            }

            string aiId = string.IsNullOrWhiteSpace(rawAiId) ? $"ai-{Guid.NewGuid():N}".Substring(0, 11) : rawAiId.Trim();
            if (aiId.Length > 32 || !aiId.All(IsIdChar))
            {
                error = "invalid ai id";
                text = "AI 标识只能包含字母、数字、下划线、点、冒号和短横线，长度 1–32。";
                return false;
            }
            if (Active.ContainsKey(aiId))
            {
                error = "duplicate ai";
                text = $"AI 标识「{aiId}」已存在。";
                return false;
            }

            var sink = new AiSink(hub, aiId);
            var session = new HostPeerSession(sink)
            {
                PlayerID = $"ai:{aiId}",
                SteamId = new CSteamID(NextSteamId(room)),
            };
            var player = ObjectUtils.CreatePlayer(session, name);
            if (player == null || player.PublicInfo == null || player.PublicInfo.PlayerId <= 0)
            {
                error = "seat failed";
                text = "座位分配失败，无法创建 AI 玩家。";
                return false;
            }

            try
            {
                int resolvedCharacter = ResolveCharacter(room, player, characterId);
                player.CharacterId = resolvedCharacter;
                if (resolvedCharacter > 0 && !player.OwnedCharacterIds.Contains(resolvedCharacter))
                    player.OwnedCharacterIds.Add(resolvedCharacter);
                room.Players.Add(player);
                room.MarkRosterDirty();
                player.InitLobby();

                var addMe = new S_ADD_PLAYER
                {
                    PlayerId = player.PublicInfo.PlayerId,
                    Name = player.Name,
                    AccountId = player.AccountID,
                    CharacterId = player.PublicInfo.CharacterId,
                };
                foreach (var other in room.Players.ToList())
                {
                    if (other == null || other == player || other.Session == null) continue;
                    player.Session.Send(new S_ADD_PLAYER
                    {
                        PlayerId = other.PublicInfo.PlayerId,
                        Name = other.Name,
                        AccountId = other.AccountID,
                        CharacterId = other.PublicInfo.CharacterId,
                    });
                    other.Session.Send(addMe);
                    player.Session.Send(new S_READY
                    {
                        PlayerId = other.PublicInfo.PlayerId,
                        IsReady = other.Ready,
                    });
                }
                player.Session.Send(new S_SET_HOST
                {
                    HostId = room.Host?.PublicInfo?.PlayerId ?? 0,
                });

                foreach (var other in room.Players.ToList())
                {
                    if (other == null || other == player || other.Session == null) continue;
                    player.AddPlayer(other);
                    other.AddPlayer(player);
                }
                room.BroadcastRoster();

                handle = new AiHandle
                {
                    AiId = aiId,
                    Name = name,
                    PlayerId = player.PublicInfo.PlayerId,
                    Player = player,
                    Session = session,
                    Sink = sink,
                };
                Active[aiId] = handle;
                Ordered.Add(handle);
                text = $"AI 玩家「{name}」已进场（{aiId} / #{player.PublicInfo.PlayerId}）。";
                return true;
            }
            catch (Exception ex)
            {
                try { if (room.Players.Contains(player)) room.HandleLeavePlayer(player.Session, player); }
                catch (Exception cleanup) { Log.Warn("AiPlayer", cleanup, "创建 AI 玩家失败后的回滚清理失败"); }
                Active.Remove(aiId);
                Ordered.RemoveAll(h => h != null && h.AiId == aiId);
                Log.Exception("AiPlayer", ex, $"创建 AI 玩家「{name}」失败");
                error = "create failed";
                text = $"创建 AI 玩家失败：{ex.Message}";
                return false;
            }
        }

        public static bool TryRemove(string aiId, out string error, out string text)
        {
            error = null;
            text = null;
            var handle = Find(aiId);
            if (handle == null)
            {
                error = "unknown ai";
                text = $"找不到 AI 玩家「{aiId}」。";
                return false;
            }
            var room = GameRoom.Instance;
            if (room != null && room.State != EGameState.Lobby && room.State != EGameState.TotalResult)
            {
                error = "not lobby";
                text = "只能在大厅或结算阶段移除 AI 玩家；对局中移除会改变存活人数并可能影响结算。";
                return false;
            }
            try
            {
                if (room != null && handle.Player != null && room.Players.Contains(handle.Player))
                    room.HandleLeavePlayer(handle.Player.Session, handle.Player);
                Active.Remove(aiId);
                Ordered.Remove(handle);
                text = $"AI 玩家「{handle.Name}」已移出。";
                return true;
            }
            catch (Exception ex)
            {
                Log.Exception("AiPlayer", ex, $"移除 AI 玩家「{handle.Name}」失败");
                error = "remove failed";
                text = $"移除 AI 玩家失败：{ex.Message}";
                return false;
            }
        }

        public static int RemoveAll()
        {
            var room = GameRoom.Instance;
            if (room != null && room.State != EGameState.Lobby && room.State != EGameState.TotalResult)
                return 0;
            int removed = 0;
            foreach (var handle in Ordered.ToList())
            {
                if (TryRemove(handle.AiId, out _, out _))
                    removed++;
            }
            if (Ordered.Count == 0)
            {
                Active.Clear();
                Ordered.Clear();
            }
            return removed;
        }

        public static void Forget(string aiId)
        {
            if (string.IsNullOrEmpty(aiId)) return;
            if (Active.TryGetValue(aiId, out var handle))
            {
                Active.Remove(aiId);
                Ordered.Remove(handle);
            }
        }

        private static bool IsIdChar(char c)
            => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
               c == '_' || c == '-' || c == '.' || c == ':';

        private static void Prune(GameRoom room)
        {
            if (room == null) return;
            var gone = Ordered.Where(h => h == null || h.Player == null || !room.Players.Contains(h.Player)).ToList();
            foreach (var h in gone)
            {
                if (h == null) continue;
                Active.Remove(h.AiId);
                Ordered.Remove(h);
            }
        }

        private static ulong NextSteamId(GameRoom room)
        {
            while (true)
            {
                ulong id = _nextSyntheticSteam++;
                if (id == 0) continue;
                bool used = room.Players.Any(p => p?.Session != null && p.Session.SteamId.m_SteamID == id);
                if (!used) return id;
            }
        }

        private static int ResolveCharacter(GameRoom room, Server.Game.Player self, int requested)
        {
            var dic = Managers.Data?.CharacterDic;
            if (requested > 0 && dic != null && dic.ContainsKey(requested))
                return requested;
            if (dic == null || dic.Count == 0)
                return requested > 0 ? requested : 0;
            var taken = new HashSet<int>();
            foreach (var p in room.Players)
            {
                if (p != null && p != self && p.PublicInfo != null && p.CharacterId > 0)
                    taken.Add(p.CharacterId);
            }
            var candidates = dic.Values
                .Where(d => d != null && !taken.Contains(d.DataId) && d.Type != ECharacterType.Madeline)
                .Select(d => d.DataId).ToList();
            if (candidates.Count == 0)
                candidates = dic.Values.Where(d => d != null && d.Type != ECharacterType.Madeline).Select(d => d.DataId).ToList();
            if (candidates.Count == 0)
                candidates = dic.Keys.ToList();
            return candidates.Count == 0 ? 0 : candidates[Util.GetRandomNumber(0, candidates.Count)];
        }
    }
}
