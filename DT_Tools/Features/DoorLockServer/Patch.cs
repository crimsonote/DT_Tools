using System;
using DT_Tools.Core;
using HarmonyLib;
using Protocol;
using Server.Game;

namespace DT_Tools.Features.DoorLockServer
{
    /// <summary>
    /// Door.HandleEvent 前缀：按 LockDoorMode 复刻原版黑幕锁门序列。
    /// </summary>
    /// <remarks>
    /// ⚠️ 0.2.0 起本功能**没有触发入口**，保留代码只为在恢复该协议的服务端上仍按配置生效：
    /// 原版删掉了玩家锁门——<c>Server.Game.Door.HandleEvent</c> 是空实现
    /// （0.2.0 Assembly-CSharp.decompiled.cs:214812），客户端 <c>Door.Interact</c> 只发
    /// <c>C_INTERACT_DOOR</c>（:3163），全程序集没有 <c>C_HANDLE_DOOR</c> 的发送点；
    /// <c>LockDoor()</c> 只剩 Lever 使用（:215170 / :215212 / :215262）；
    /// <c>S_COOLTIME_SABOTAGE</c> 改作证据销毁冷却（:57694），原版的 CanSabotage /
    /// SabotageCooltimeEndTick / 40 秒冷却整段消失。
    ///
    /// 原版 <c>TickDoor</c>（0.1.21c Server.Game/Door.cs:162638）也被删除，此处按等价语义重建
    /// 倒计时：门的 StateList[1] 是锁门时长（构造时写 20，:214785），StateList[2] 每秒 +1，
    /// 追平 StateList[1] 即 <c>UnlockDoor()</c>；每步 <c>BroadcastState()</c>（public，:215701）
    /// 刷新客户端，与 0.1.21c 的 TickDoor 一致（当时用 <c>BroadcastStateInArea</c>，其实现就是
    /// 转调 BroadcastState）。
    /// </remarks>
    [HarmonyPatch(typeof(Server.Game.Door), nameof(Server.Game.Door.HandleEvent))]
    internal static class DoorLockServerHandleEventPatch
    {
        // Player 必须全限定：全局命名空间有客户端 Player 类，裸名会解析错类型
        private static bool Prefix(Server.Game.Door __instance, Server.Game.Player player)
        {
            if (!Engine.Enabled<DoorLockServerFeature>())
                return true;

            var mode = DoorLockServerFeature.Mode;
            bool allowed = player.Color == EPlayerColor.Dark
                || (mode == LockDoorMode.Black && player.Color == EPlayerColor.Black)
                || (mode == LockDoorMode.White && player.Color == EPlayerColor.White)
                || mode == LockDoorMode.All;
            if (!allowed)
                return true;    // 原版路径：未放行颜色被原版条件拒绝（Dark 恒放行，不会到这里）

            if (player.InteractLock || __instance.State == 2)
                return false;   // 放行身份但处于冷却/已锁：与原版条件不满足时的静默行为一致

            // 0.2.0 删了 CanSabotage/SabotageCooltimeEndTick；等价机制是 LockInteract（毫秒）
            player.LockInteract(DoorLockServerFeature.Interval * 1000);
            player.Session.Send(new S_COOLTIME_SABOTAGE
            {
                Cooltime = DoorLockServerFeature.Interval
            });
            __instance.DeviceInfo.StateList[2] = 0;
            __instance.LockDoor();
            ScheduleTick(__instance);
            Log.Info<DoorLockServerFeature>(
                $"放行锁门：{player.Name}(pid={player.PublicInfo.PlayerId},{player.Color}) 门={__instance.ID} 房间={__instance.RoomID}");
            return false;
        }

        /// <summary>
        /// 启动一秒后的解锁倒计时。
        /// </summary>
        /// <param name="door">刚锁上的门。</param>
        private static void ScheduleTick(Server.Game.Door door)
        {
            TimeManager.Instance.PushSurvivalJob(1, delegate { TickLock(door); });
        }

        /// <summary>
        /// 解锁倒计时的一步：StateList[2] 自增，追平 StateList[1] 时解锁并广播。
        /// </summary>
        /// <param name="door">倒计时中的门。</param>
        private static void TickLock(Server.Game.Door door)
        {
            try
            {
                if (door == null)
                    return;
                Google.Protobuf.Collections.RepeatedField<int> states = door.DeviceInfo.StateList;
                if (states == null || states.Count < 3 || states[1] <= states[2])
                    return;
                states[2]++;
                if (states[1] <= states[2])
                {
                    door.UnlockDoor();
                    return;
                }
                door.BroadcastState();
                ScheduleTick(door);
            }
            catch (Exception ex)
            {
                Log.Error<DoorLockServerFeature>(ex, "锁门倒计时失败（门可能已被移除）");
            }
        }
    }
}
