// 作用：为全状态移速调整挂载补丁拦截；不负责配置声明与状态存储。
using System;
using System.Linq;
using System.Reflection;
using DT_Tools.Core;
using HarmonyLib;
using Protocol;
using UnityEngine;

namespace DT_Tools.Features.SurviveSpeed
{
    [HarmonyPatch(typeof(MyPlayer), "FixedUpdateSurvive")]
    internal static class SurviveSpeedPatch
    {
        private static readonly Action<MyPlayer> UpdateMovePacketOf =
            Reflect.Bind<Action<MyPlayer>>(typeof(MyPlayer), "UpdateMovePacket");

        private static readonly Action<MyPlayer, float> FixedUpdateMoveOf =
            Reflect.Bind<Action<MyPlayer, float>>(typeof(MyPlayer), "FixedUpdateMove", new[] { typeof(float) });

        private static readonly Action<MyPlayer> FixedKnockbackPlayerOf =
            Reflect.Bind<Action<MyPlayer>>(typeof(MyPlayer), "FixedKnockbackPlayer");

        private static readonly FieldInfo WaitMoveReleaseField =
            AccessTools.Field(typeof(MyPlayer), "_waitMoveRelease");

        private static readonly FieldInfo MouseMoveActiveField =
            AccessTools.Field(typeof(MyPlayer), "_mouseMoveActive");

        private static bool Prefix(MyPlayer __instance)
        {
            if (!Engine.Enabled<SurviveSpeedFeature>())
                return true;

            if (UpdateMovePacketOf == null || FixedUpdateMoveOf == null || FixedKnockbackPlayerOf == null)
                return true;

            UpdateMovePacketOf(__instance);

            if (__instance.Controller != null)
            {
                __instance.Controller.FixedUpdateController();
                FixedUpdateMoveOf(__instance, SurviveSpeedFeature.Controller);
                return false;
            }

            switch (__instance.State)
            {
                case EPlayerState.Idle:
                case EPlayerState.Run:
                    float speed = Define.HEAVY_ITEM_LIST.Contains(__instance.HandItemId)
                        ? SurviveSpeedFeature.HeavyItem
                        : SurviveSpeedFeature.Normal;
                    FixedUpdateMoveOf(__instance, speed);
                    return false;

                case EPlayerState.Attack:
                    FixedUpdateMoveOf(__instance, SurviveSpeedFeature.Attack);
                    return false;

                case EPlayerState.Casting:
                case EPlayerState.Scanning:
                case EPlayerState.Mining:
                case EPlayerState.FishingState:
                    FixedUpdateMoveOf(__instance, 1f);
                    if (__instance.Moving)
                        __instance.ChangeMyPlayerState(EPlayerState.Idle);
                    return false;

                case EPlayerState.Interact:
                    // 0.1.20a MyPlayer.cs:1804 交互分支新增「可移动打断」：全部交互弹窗可
                    // 移动取消（UIManager.IsInteractAllCancelByMove，UIManager.cs:889）时，
                    // 抬手后放行移动（FixedUpdateMove(1f)，Moving 时转 Idle），否则锁速。
                    // 整替必须复刻，否则新玩法被旧行为覆盖。
                    if (Managers.UI != null && Managers.UI.IsInteractAllCancelByMove())
                    {
                        if (WaitMoveReleaseField != null
                            && (bool)WaitMoveReleaseField.GetValue(__instance)
                            && (KeyBindings.MoveAxis() != Vector2.zero
                                || (MouseMoveActiveField != null
                                    && (bool)MouseMoveActiveField.GetValue(__instance))))
                        {
                            __instance.SetRigidBodyVelocity(Vector2.zero);
                            return false;
                        }
                        if (WaitMoveReleaseField != null)
                        {
                            WaitMoveReleaseField.SetValue(__instance, false);
                        }
                        FixedUpdateMoveOf(__instance, 1f);
                        if (__instance.Moving)
                        {
                            __instance.ChangeMyPlayerState(EPlayerState.Idle);
                        }
                        return false;
                    }
                    __instance.SetRigidBodyVelocity(Vector2.zero);
                    return false;

                case EPlayerState.Hide:
                case EPlayerState.Sit:
                case EPlayerState.Possess:
                    __instance.SetRigidBodyVelocity(Vector2.zero);
                    return false;

                case EPlayerState.Knockback:
                    FixedKnockbackPlayerOf(__instance);
                    return false;

                case EPlayerState.Carry:
                    FixedUpdateMoveOf(__instance, SurviveSpeedFeature.Carry);
                    return false;

                default:
                    return false;
            }
        }
    }
}
