// 作用：拦截服务端门交互完成锁定；不处理客户端按钮与文案。
// 0.2.6 适配：原版彻底移除了擦除（EraseStack/SpendEraseStack/EraseCooltime）资源系统，
// 锁门改为 MOD 自管冷却：同一玩家在 Interval 秒内只能锁一次门，Interval=0 无冷却。
using System.Collections.Generic;
using DT_Tools.Core;
using HarmonyLib;
using Protocol;
using Server.Game;
using UnityEngine;

namespace DT_Tools.Features.DoorLockServer
{
    internal static class DoorLockRules
    {
        // 原版 Door 数据的 StateList[1] 为 20，客户端「已锁（N 秒）」也以此为上限。
        internal const int LockSeconds = 20;
    }

    [HarmonyPatch(typeof(Server.Game.Door), nameof(Server.Game.Door.HandleEvent))]
    internal static class DoorLockServerHandleEventPatch
    {
        // 玩家 playerId -> 下次可锁门的 unscaledTime
        private static readonly Dictionary<int, float> NextLockAt = new Dictionary<int, float>();

        private static bool Prefix(Server.Game.Door __instance, Server.Game.Player player)
        {
            if (!Engine.Enabled<DoorLockServerFeature>())
                return true;
            if (__instance?.DoorData == null || player == null)
                return true;
            if (__instance.DoorData.Type != EDoorType.NormalDoor)
                return true;
            if (GameRoom.Instance == null || GameRoom.Instance.State != EGameState.Survive)
            {
                // 换局后清空上一局的冷却记录
                if (GameRoom.Instance == null)
                    NextLockAt.Clear();
                return false;
            }

            var mode = DoorLockServerFeature.Mode;
            bool allowed = player.Color == EPlayerColor.Dark
                || (mode == LockDoorMode.Black && player.Color == EPlayerColor.Black)
                || (mode == LockDoorMode.White && player.Color == EPlayerColor.White)
                || mode == LockDoorMode.All;
            if (!allowed)
                return true;

            if (__instance.State == 2)
                return false;

            int interval = DoorLockServerFeature.Interval;
            int pid = player.PublicInfo.PlayerId;
            if (interval > 0)
            {
                float now = Time.unscaledTime;
                if (NextLockAt.TryGetValue(pid, out float next) && now < next)
                    return false;
                NextLockAt[pid] = now + interval;
            }

            __instance.LockDoor();
            TimeManager.Instance.PushSurvivalJob(DoorLockRules.LockSeconds, delegate
            {
                __instance.UnlockDoor();
            });
            Log.Info<DoorLockServerFeature>(
                $"锁门：{player.Name}(pid={pid},{player.Color}) 门={__instance.ID} 房间={__instance.RoomID}" +
                (interval > 0 ? $" 冷却={interval}s" : ""));
            return false;
        }
    }

    // 迁移恢复后门仍是 State=2，但生存计时任务已清空，需要重新排一次自动解锁。
    [HarmonyPatch(typeof(Server.Game.Device), nameof(Server.Game.Device.OnMigrationResume))]
    internal static class DoorLockServerMigrationPatch
    {
        private static void Postfix(Server.Game.Device __instance)
        {
            if (!Engine.Enabled<DoorLockServerFeature>())
                return;
            if (!(__instance is Server.Game.Door door) || door.State != 2)
                return;

            TimeManager.Instance.PushSurvivalJob(DoorLockRules.LockSeconds, delegate
            {
                door.UnlockDoor();
            });
        }
    }
}
