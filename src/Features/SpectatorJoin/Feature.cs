// 作用：声明满房观战功能、配置项与启用状态；不实现补丁与运行时逻辑。
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using DummyClient;
using HarmonyLib;
using Protocol;
using Server;
using Server.Game;
using UnityEngine;
using GamePlayer = Server.Game.Player;
using DT_Tools.Core;
using DT_Tools.Core.Attributes;
using DT_Tools.Features.LobbyMaxPlayers;

namespace DT_Tools.Features.SpectatorJoin
{
    [HarmonyPatch]
    [PatchFeature(
        "满房观战：等待中（大厅）与进行中（Survive/Detective/允许观战的审判）的满房房间均可加入观战，观战者不占人数、不影响他人对局。",
        defaultEnabled: false,
        side: FeatureSide.Both,
        Tags = FeatureTag.SysRoom | FeatureTag.GameRound,
        Author = "合理")]
    public sealed partial class SpectatorJoinFeature
    {
        [Config("同时观战人数上限（1–16）。实际还受 Steam 大厅 16 人总上限约束。", Min = 1, Max = 16)]
        public static int MaxSpectators = 8;

        [Config("开局参与人数上限（1–16，默认 8 = 原版）。当房间真实玩家数超过该值时，开局前自动将最后准备的人转为观战者（按准备倒序，房主除外）。", Min = 1, Max = 16)]
        public static int PlayMaxPlayersEntry = 8;

        /// <summary>
        /// 是否需要"处理观战者"（人数口径、准备判定、选人不占位、开局转幽灵等）。
        ///
        /// 判据是"**本功能或其它请求方有其一启用**"，而不是"房间里此刻有没有观战者"：
        ///   · 客户端侧的补丁（Dead / StartPick / roster）拿不到服务端房间，无法知道有没有观战者；
        ///   · 而且有些判定发生在观战者被标记之前，用"有没有人"会漏掉那一刻。
        /// 由于这些补丁在"没有观战者"时行为与原版一致，启用它没有副作用。
        /// </summary>
        internal static bool ShouldHandleSpectators =>
            Engine.EnabledOf(typeof(SpectatorJoinFeature)) || HostSpectateRequested;

        /// <summary>外部功能（如房主观战）请求处理观战者时置位；由请求方按自己的开关维护。</summary>
        internal static bool HostSpectateRequested;

        /// <summary>
        /// 外部功能（如房主观战）请求"观战者也显示选人界面"时置位；
        /// 由请求方按自己的配置维护。置位后观战者照常进选人界面，
        /// 其选角请求仍会被服务端忽略（PrefixPickCharacter 对观战者 return false）。
        /// </summary>
        internal static bool ShowPickWindowForSpectator;

        /// <summary>
        /// 外部功能（如房主观战）请求的**开局最小参与者人数**；由请求方按自己的配置维护
        /// （房主与观战者不计入）。仅在 <see cref="HostSpectateRequested"/> 置位时参与
        /// <see cref="PrefixHandleStart"/> 的门槛判定；否则用原版口径（`Define.LOBBY_MIN_PLAYER`）。
        /// </summary>
        internal static int HostSpectateMinParticipants = 5;
        internal static int MaxSpectatorsValue =>
            Math.Clamp(MaxSpectators, 1, 16);

        internal static int PlayMaxPlayersValue =>
            Math.Clamp(PlayMaxPlayersEntry, 1, 16);

        internal static int SpectatorCount(GameRoom room) =>
            room.Players.Count(p => p.IsSpectator);

        private static readonly List<int> _readyOrder = new List<int>();

        [HarmonyPatch(typeof(GameRoom), nameof(GameRoom.HandleReady))]
        [HarmonyPostfix]
        private static void PostfixHandleReady(GameRoom __instance, GamePlayer player, bool isReady)
        {
            if (!Engine.EnabledOf(typeof(SpectatorJoinFeature)))
                return;
            if (player?.PublicInfo == null)
                return;

            int pid = player.PublicInfo.PlayerId;
            if (isReady)
            {
                _readyOrder.Remove(pid);
                _readyOrder.Add(pid);
            }
            else
            {
                _readyOrder.Remove(pid);
            }

            _readyOrder.RemoveAll(pid2 => !__instance.Players.Any(p =>
                p.PublicInfo.PlayerId == pid2 && !p.IsSpectator));
        }

        private static void ConvertExcessToSpectators(GameRoom room)
        {
            int cap = PlayMaxPlayersValue;
            int real = room.Players.Count(p => !p.IsSpectator);
            if (real <= cap)
                return;

            int need = real - cap;
            List<GamePlayer> candidates = _readyOrder.AsEnumerable().Reverse()
                .Where(pid => room.Players.Any(p => p.PublicInfo.PlayerId == pid
                    && !p.IsSpectator && p != room.Host))
                .Select(pid => room.Players.First(p => p.PublicInfo.PlayerId == pid))
                .Take(need)
                .ToList();

            foreach (GamePlayer sp in candidates)
            {
                sp.IsSpectator = true;
                real--;
                Log.Info<SpectatorJoinFeature>(
                    $"超员转观战：{sp.Name}(#{sp.PublicInfo.PlayerId})（最后准备者），真实玩家 {real + 1} → {real}（参与上限 {cap}）");
            }

            if (candidates.Count > 0)
                room.MarkRosterDirty();
        }

        private static bool InvokeIsSamePairIdentity(GamePlayer a, GamePlayer b)
        {
            MethodInfo m = AccessTools.Method(typeof(GameRoom), "IsSamePairIdentity");
            return m != null && (bool)m.Invoke(null, new object[] { a, b });
        }

        [HarmonyPatch(typeof(GameRoom), nameof(GameRoom.RoomMemberCountForMetadata))]
        [HarmonyPrefix]
        private static bool PrefixRoomMemberCountForMetadata(GameRoom __instance, ref int __result)
        {
            if (!ShouldHandleSpectators)
                return true;

            int dup = __instance.Players.Count(d =>
                !d.IsSpectator && d.IsDummy &&
                __instance.Players.Any(p => !p.IsSpectator && !p.IsDummy && InvokeIsSamePairIdentity(d, p)));
            __result = __instance.Players.Count(p => !p.IsSpectator) - dup;
            return false;
        }

        [HarmonyPatch(typeof(GameRoom), "CheckAllPlayerReady")]
        [HarmonyPrefix]
        private static bool PrefixCheckAllPlayerReady(GameRoom __instance, ref bool __result)
        {
            if (!ShouldHandleSpectators)
                return true;

            foreach (GamePlayer player in __instance.Players)
            {
                if (player != __instance.Host && !player.IsSpectator && !player.Ready)
                {
                    __result = false;
                    return false;
                }
            }
            __result = true;
            return false;
        }

        [HarmonyPatch(typeof(GameRoom), nameof(GameRoom.HandleStart))]
        [HarmonyPrefix]
        private static bool PrefixHandleStart(GameRoom __instance, GamePlayer player)
        {
            if (!ShouldHandleSpectators)
                return true;

            // 开局人数门槛。这里就是**唯一**的判定点：原版 `HandleStart` 的方法体被本 Prefix
            // 整替（末尾无条件 return false），所以"房主点开始"与"其它功能请求开局"都过这里。
            //
            // 房主观战时换一套口径：房主不参与对局，不该占最小人数的名额，
            // 阈值也用房主观战自己的配置（`[HostSpectate] MinParticipants`，默认 5 = 原版）。
            // 其余情况完全维持原版口径（`Define.LOBBY_MIN_PLAYER`，可被 [LobbyMinPlayers] 调整）。
            int realCount = __instance.Players.Count(p => !p.IsSpectator);
            bool hostSpectating = HostSpectateRequested;
            int need = hostSpectating
                ? Math.Clamp(HostSpectateMinParticipants, 1, 16)
                : Define.LOBBY_MIN_PLAYER;
            int have = hostSpectating
                       && __instance.Host != null
                       && !__instance.Host.IsSpectator
                ? realCount - 1          // 参与者 = 非观战者 − 房主
                : realCount;

            if (__instance.State == EGameState.Lobby
                && __instance.Host != null
                && __instance.Host.PublicInfo.PlayerId == player.PublicInfo.PlayerId
                && have >= need
                && __instance.Players.All(p => p == __instance.Host || p.IsSpectator || p.Ready))
            {
                // 超员转观战：最后准备者转观战（按准备倒序、房主除外），凑够参与上限
                // 超员转观战属于"满房观战"自身的能力：只有它开着才做，
                // 免得单纯用房主观战的人被顺带改了别人的参与资格。
                if (Engine.EnabledOf(typeof(SpectatorJoinFeature)))
                    ConvertExcessToSpectators(__instance);
                __instance.BroadcastSystemSFX(ESoundType.ElevatorSfx);
                __instance.ChangeGameState(EGameState.PickCharacter);
            }
            else if (__instance.State == EGameState.Lobby
                     && __instance.Host != null
                     && __instance.Host.PublicInfo.PlayerId == player.PublicInfo.PlayerId)
            {
                // 只记 Debug（进 WebUI 环形缓冲）：不管是房主手点还是自动开始被挡下，
                // 都能在这里看到"为什么没开"——原版这条路径是完全静默的。
                Log.Debug<SpectatorJoinFeature>(
                    $"开局未放行：参与者 {have}/{need}"
                    + (hostSpectating ? "（房主观战口径）" : "（原版口径）")
                    + $"、全员准备={__instance.Players.All(p => p == __instance.Host || p.IsSpectator || p.Ready)}");
            }
            return false;
        }

        [HarmonyPriority(Priority.First)]
        [HarmonyPatch(typeof(GameRoom), nameof(GameRoom.PickCharacter))]
        [HarmonyPrefix]
        private static bool PrefixPickCharacter(GameRoom __instance, GamePlayer player, int characterId)
        {
            if (!ShouldHandleSpectators)
                return true;

            if (player != null && player.IsSpectator)
            {
                Log.Info<SpectatorJoinFeature>($"忽略观战者选择角色 pid={player.PublicInfo.PlayerId}");
                return false;
            }
            return true;
        }

        [HarmonyPatch(typeof(GameRoom), "CheckPickAllDone")]
        [HarmonyPrefix]
        private static bool PrefixCheckPickAllDone(GameRoom __instance)
        {
            if (!ShouldHandleSpectators)
                return true;

            var t = Traverse.Create(__instance);
            List<int> pickPlayers = t.Field("_pickPlayers").GetValue<List<int>>();
            HashSet<int> randomPickPlayers = t.Field("_randomPickPlayers").GetValue<HashSet<int>>();
            int realCount = __instance.Players.Count(p => !p.IsSpectator);
            if ((pickPlayers?.Count ?? 0) + (randomPickPlayers?.Count ?? 0) >= realCount)
            {
                TimeManager.Instance.SetStopWatch(40);
            }
            return false;
        }

        [HarmonyPatch(typeof(GameRoom), "PickRandomOwnedCharacter")]
        [HarmonyPrefix]
        private static bool PrefixPickRandomOwnedCharacter(GamePlayer player, ref int __result)
        {
            if (!ShouldHandleSpectators)
                return true;

            if (player != null && player.IsSpectator && GameRoom.Instance.State == EGameState.PickCharacter)
            {
                __result = 0;
                return false;
            }
            return true;
        }

        [HarmonyPatch(typeof(GameRoom), nameof(GameRoom.ResumeTickAfterMigration))]
        [HarmonyPostfix]
        private static void PostfixResumeTickAfterMigration(GameRoom __instance)
        {
            if (!Engine.EnabledOf(typeof(SpectatorJoinFeature)))
                return;
            if (__instance == null || __instance.IsMigrating)
                return;
            var spectators = __instance.Players
                .Where(p => p != null && p.IsSpectator && p.Session != null).ToList();
            foreach (var p in spectators)
            {
                p.ChangeArea(p.PublicInfo.Pos, force: true);
            }
            if (spectators.Count > 0)
            {
                Log.Info<SpectatorJoinFeature>(
                    $"迁移恢复：已向 {spectators.Count} 名观战者补发区域包");
            }
        }

        [HarmonyPatch]
        private static class EnterGameAckPatch
        {
            static MethodBase TargetMethod() =>
                AccessTools.Method(AccessTools.TypeByName("PacketHandler"), "Handle_S_ENTER_GAME");

            [HarmonyPrefix]
            private static bool Prefix(IPacketSink session, Packet packet)
            {
                if (!ShouldHandleSpectators)
                    return true;

                if (!(packet?.Pkt is S_ENTER_GAME pkt))
                    return true;

                if (!pkt.Success && pkt.Name == "ErrorRoomFull")
                {
                    Managers.Network.OccurError = true;
                    Managers.Network.ErrorMessage =
                        "房间已满。以观战身份加入需房主在 DT CONFIG 开启 [SpectatorJoin]；16 人满房受 Steam 上限限制无法加入";
                    Managers.Network.Leave();
                    Managers.Scene.LoadScene(Define.EScene.LobbyScene);
                    return false;
                }

                if (!pkt.IsSpectator || pkt.GameState != EGameState.Lobby)
                    return true;

                Managers.Network.NotifyEnterAck();
                Managers.Network.OccurError = false;
                Managers.Player.Spawn(pkt);
                AwardHistory.Clear();
                Managers.Game.IsSpectator = true;
                Managers.Game.State = EGameState.Lobby;
                Managers.Game.BroadcastSceneEvent(Define.ESceneEventType.HideAll);
                Managers.Game.BroadcastSceneEvent(Define.ESceneEventType.ShowUI, 1);
                Managers.Voice.JoinChannelLogin();
                return false;
            }
        }

        // ── 客户端：观战者死后保持自由移动（幽灵飞行），并保住观战者 HUD ──────
        // 游戏开始时服务端下发 S_DEAD，Dead() 会把 CanControl 置 false，
        // 并用 HideAll 把整个场景 HUD 收掉；观战者需要像幽灵一样继续自由移动，
        // 而且不该丢掉倒计时与观战面板。
        //
        // 为什么必须自己把 HUD 补回来：原版"中途加入的观战者"是 Dead() 之后才赋 State
        // （Handle_S_ENTER_GAME：ACS:42056 先 Dead()、42062 再赋 State），
        // State setter（ACS:28708-28724）会走 StartState → ShowUI(state)，
        // 再经 StartSurvive 的 else 分支（ACS:29167-29174，观战者 IsAlive=false 才走这条）
        // 补一次 HideAll + ShowUI(0)；ShowUI(NoneState) 的 default 分支正是观战者那套 HUD
        // —— Observe + Spectate 面板 + 计时面板（ACS:75676-75692）。
        // 而"已在房间的玩家转观战"（房主观战、满房超员转观战）是 State 早就到位、
        // S_DEAD 后到，Dead() 就成了最后一次 HideAll ⇒ 倒计时等全部留在隐藏状态。
        // 这里补一次与那个 else 分支等价的重新显示，让两条路的客户端终态一致。
        [HarmonyPatch(typeof(GameManagerEX), nameof(GameManagerEX.Dead))]
        [HarmonyPostfix]
        private static void PostfixDead(GameManagerEX __instance)
        {
            if (!ShouldHandleSpectators)
                return;

            if (!__instance.IsSpectator)
                return;

            __instance.CanControl = true;
            __instance.BroadcastSceneEvent(Define.ESceneEventType.HideAll);
            __instance.BroadcastSceneEvent(Define.ESceneEventType.ShowUI);
        }

        [HarmonyPatch(typeof(GameManagerEX), "StartPick")]
        [HarmonyPrefix]
        private static bool PrefixStartPickClient(GameManagerEX __instance)
        {
            if (!ShouldHandleSpectators)
                return true;

            // 观战者默认不弹选人界面（原行为）；外部功能可请求"照常进"
            // —— 其选角请求仍会被服务端忽略，完成判定也只算真实玩家。
            if (__instance.IsSpectator && !ShowPickWindowForSpectator)
                return false;
            return true;
        }

        [HarmonyPatch]
        private static class MapChangeAreaPatch
        {
            static MethodBase TargetMethod() =>
                AccessTools.Method(AccessTools.TypeByName("MapManager"), "ChangeArea",
                    new[] { typeof(S_AREA_PUBLIC) });

            [HarmonyPrefix]
            private static bool Prefix(MapManager __instance, S_AREA_PUBLIC pkt)
            {
                if (!Engine.EnabledOf(typeof(SpectatorJoinFeature)))
                    return true;
                if (pkt == null || pkt.RoomId == 0)
                    return true;
                if (!Managers.Game.IsSpectator)
                    return true;

                var cur = __instance.CurrentArea;
                if (cur != null && cur.AreaInfo != null && cur.AreaInfo.RoomId != pkt.RoomId)
                {
                    Traverse.Create(__instance).Property("CurrentArea").SetValue(null);
                    Log.Info<SpectatorJoinFeature>(
                        $"观战者区域切换 {cur.AreaInfo.RoomId} → {pkt.RoomId}，强制重新加载地图");
                }
                return true;
            }
        }

        [HarmonyPatch]
        private static class RosterSpectatorPatch
        {
            static MethodBase TargetMethod() =>
                AccessTools.Method(AccessTools.TypeByName("PlayerManager"), "ApplyRoster");

            [HarmonyPostfix]
            private static void Postfix(S_PLAYER_ROSTER pkt)
            {
                if (!ShouldHandleSpectators)
                    return;
                if (pkt?.Entries == null || Managers.Player?.MyPlayer?.PublicInfo == null)
                    return;

                int me = Managers.Player.MyPlayer.PublicInfo.PlayerId;
                foreach (RosterEntry entry in pkt.Entries)
                {
                    if (entry.PlayerId == me && entry.IsSpectator)
                    {
                        // roster 每秒都会广播一次（HostManager.Update，ACS:159731-159736），
                        // 标记本身幂等，但日志不能每秒打一遍，否则整局刷屏。
                        if (!Managers.Game.IsSpectator)
                        {
                            Managers.Game.IsSpectator = true;
                            Log.Info<SpectatorJoinFeature>($"客户端已同步观战标记（局内准备阶段转观战） pid={me}");
                        }
                        return;
                    }
                }
            }
        }
    }
}
