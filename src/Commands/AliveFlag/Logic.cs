// 作用：实现 /set_alive 命令的存活标记翻转、尸体增删与可见性同步；不负责命令入口与注册。
using System;
using System.Collections.Generic;
using System.Reflection;
using DT_Tools.Game;
using HarmonyLib;
using Protocol;
using Server.Game;

namespace DT_Tools.Commands.AliveFlag
{
    internal static class AliveFlagLogic
    {
        private static readonly FieldInfo CorpsesField = AccessTools.Field(typeof(Server.Game.DeviceManager), "_corpses");
        private static readonly FieldInfo TrialCorpseField = AccessTools.Field(typeof(Server.Game.TrialManager), "<Corpse>k__BackingField");

        public static bool TryGuard(GameRoom room, out string code, out string text)
        {
            if (!RoomFlow.TryGuardBusy(room, "切换存活状态", out code, out text))
                return false;
            if (!IsAllowedState(room.State))
            {
                code = "invalid state";
                text = $"存活标记仅能在生存/调查/裁判阶段使用，当前状态: {room.State}。";
                return false;
            }
            return true;
        }

        public static bool IsAllowedState(EGameState state)
            => state == EGameState.Survive
               || state == EGameState.Detective
               || state == EGameState.Trial;

        public static void Apply(GameRoom room, List<Server.Game.Player> targets, bool alive,
            bool withCorpse, List<Server.Game.Player> corpseTouched)
        {
            foreach (var target in targets)
            {
                if (alive)
                    Revive(room, target, withCorpse, corpseTouched);
                else
                    MarkDead(room, target, withCorpse, corpseTouched);
            }
        }

        public static void ApplyCorpseOnly(GameRoom room, List<Server.Game.Player> targets, bool alive,
            List<Server.Game.Player> corpseTouched)
        {
            foreach (var target in targets)
            {
                if (alive)
                {
                    if (RemoveCorpse(room, target.PublicInfo.PlayerId))
                        corpseTouched.Add(target);
                }
                else if (EnsureCorpse(target))
                {
                    corpseTouched.Add(target);
                }
            }
        }

        public static bool HasCorpse(int playerId)
        {
            try { return Server.Game.DeviceManager.Instance?.GetCorpse(playerId) != null; }
            catch { return false; }
        }

        private static void Revive(GameRoom room, Server.Game.Player target, bool withCorpse,
            List<Server.Game.Player> corpseTouched)
        {
            if (withCorpse && RemoveCorpse(room, target.PublicInfo.PlayerId))
                corpseTouched.Add(target);

            target.RestoreIsAlive(true);
            target.PublicInfo.IsGhost = false;
            if (target.State == EPlayerState.Hide)
                target.State = EPlayerState.Idle;

            room.DeadPlayers.Remove(target);
            if (!room.AlivePlayers.Contains(target))
                room.AlivePlayers.Add(target);

            foreach (var other in room.Players)
            {
                if (other == null || other == target || other.PublicInfo == null)
                    continue;
                other.Session?.Send(new S_DESPAWN { PlayerId = target.PublicInfo.PlayerId });
            }

            foreach (var other in room.Players)
            {
                if (other == null || other == target || other.PublicInfo == null)
                    continue;
                other.Session?.Send(new S_SPAWN { Player = target.PublicInfo.Clone() });
                target.Session?.Send(new S_SPAWN { Player = other.PublicInfo.Clone() });
                target.SharedPlayers.Add(other);
                other.SharedPlayers.Add(target);
            }

            room.MarkRosterDirty();
            SyncLocalPlayer(target, alive: true);
        }

        private static void MarkDead(GameRoom room, Server.Game.Player target, bool withCorpse,
            List<Server.Game.Player> corpseTouched)
        {
            target.RestoreIsAlive(false);
            if (!room.DeadPlayers.Contains(target))
                room.DeadPlayers.Insert(0, target);

            if (withCorpse && EnsureCorpse(target))
                corpseTouched.Add(target);

            target.ExitPlayer();
            room.MarkRosterDirty();
            SyncLocalPlayer(target, alive: false);
        }

        private static bool EnsureCorpse(Server.Game.Player target)
        {
            if (target?.PublicInfo == null)
                return false;
            if (HasCorpse(target.PublicInfo.PlayerId))
                return false;

            try
            {
                Server.Game.DeviceManager.Instance.CreateCorpse(target, target.PublicInfo);
                return true;
            }
            catch (Exception ex)
            {
                UnityEngine.Debug.LogError(
                    $"[AliveFlag] 生成尸体失败 pid={target.PublicInfo.PlayerId}: {ex}");
                return false;
            }
        }

        private static bool RemoveCorpse(GameRoom room, int playerId)
        {
            var dm = Server.Game.DeviceManager.Instance;
            if (dm == null)
                return false;

            Server.Game.Corpse corpse;
            try { corpse = dm.GetCorpse(playerId); }
            catch { corpse = null; }

            if (corpse == null)
            {
                room?.CorpseMetas.Remove(playerId);
                return false;
            }

            try
            {
                if (corpse.IsHidden && corpse.HideDeviceId != 0)
                    dm.GetDeviceById(corpse.HideDeviceId)?.RemoveHiddenCorpse(corpse.ID);
            }
            catch (Exception ex)
            {
                UnityEngine.Debug.LogWarning($"[AliveFlag] 脱钩藏尸装置失败 pid={playerId}: {ex.Message}");
            }

            try
            {
                if (dm.Objects.Contains(corpse))
                    dm.RemoveDevice(corpse);
            }
            catch (Exception ex)
            {
                UnityEngine.Debug.LogWarning($"[AliveFlag] 移除尸体设备失败 pid={playerId}: {ex.Message}");
            }

            try
            {
                var list = CorpsesField?.GetValue(dm) as List<Server.Game.Corpse>;
                list?.Remove(corpse);
            }
            catch (Exception ex)
            {
                UnityEngine.Debug.LogWarning($"[AliveFlag] 清理尸体列表失败 pid={playerId}: {ex.Message}");
            }

            room?.CorpseMetas.Remove(playerId);
            DetachFromTrial(corpse);
            return true;
        }

        private static void DetachFromTrial(Server.Game.Corpse corpse)
        {
            try
            {
                var trial = Server.Game.TrialManager.Instance;
                if (trial == null)
                    return;
                trial.Corpses?.Remove(corpse);
                if (ReferenceEquals(trial.Corpse, corpse))
                {
                    TrialCorpseField?.SetValue(trial, null);
                }
            }
            catch (Exception ex)
            {
                UnityEngine.Debug.LogWarning($"[AliveFlag] 清理庭审尸体引用失败: {ex.Message}");
            }
        }

        private static void SyncLocalPlayer(Server.Game.Player target, bool alive)
        {
            var me = Managers.Player?.MyPlayer;
            if (me?.PublicInfo == null || target.PublicInfo == null)
                return;
            if (me.PublicInfo.PlayerId != target.PublicInfo.PlayerId)
                return;
            if (Managers.Game != null)
                Managers.Game.IsAlive = alive;
            me.RefreshGhostVisual();
        }
    }
}
