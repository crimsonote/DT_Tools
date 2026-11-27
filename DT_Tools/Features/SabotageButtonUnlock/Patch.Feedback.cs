using System.Collections;
using System.Reflection;
using DT_Tools.Core;
using HarmonyLib;
using Protocol;
using UnityEngine;

namespace DT_Tools.Features.SabotageButtonUnlock
{

    /// <summary>
    /// 成功回执记录（Handle_S_COOLTIME_SABOTAGE：PacketHandler.cs:767）。
    /// </summary>
    /// <remarks>
    /// PacketHandler 为 internal（PacketHandler.cs:9）——TargetMethod 运行时解析。
    /// </remarks>
    [HarmonyPatch]
    internal static class SabotageCooltimeAckPatch
    {
        private static MethodBase TargetMethod()
            => AccessTools.Method(AccessTools.TypeByName("PacketHandler"), "Handle_S_COOLTIME_SABOTAGE");

        private static void Postfix()
        {
            SabotageButtonUnlockLogic.RecordLockAck();
        }
    }

    /// <summary>
    /// 销毁证据回执记录（Handle_S_COOLTIME_DESTROY_EVIDENCE：PacketHandler.cs:773）——
    /// 白方放行档位下的销毁尝试据此判定房主是否受理（同上，TargetMethod 运行时解析）。
    /// </summary>
    [HarmonyPatch]
    internal static class DestroyEvidenceAckPatch
    {
        private static MethodBase TargetMethod()
            => AccessTools.Method(AccessTools.TypeByName("PacketHandler"), "Handle_S_COOLTIME_DESTROY_EVIDENCE");

        private static void Postfix()
        {
            SabotageButtonUnlockLogic.RecordDestroyAck();
        }
    }
}
