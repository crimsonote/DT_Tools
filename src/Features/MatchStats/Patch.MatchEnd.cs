// 作用：在对局结束与开局节点采集统计，并标记白方自拔刀；不负责聚合计算与界面。
using System;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.MatchStats
{
    [HarmonyPatch(typeof(Server.Game.GameRoom), nameof(Server.Game.GameRoom.StartTotalResult))]
    internal static class MatchStatsTotalResultPatch
    {
        private static void Postfix(Server.Game.GameRoom __instance)
        {
            if (!Engine.Enabled<MatchStatsFeature>())
                return;
            try
            {
                MatchStatsLogic.RecordMatch(__instance);
            }
            catch (Exception ex)
            {
                Log.Exception<MatchStatsFeature>(ex, "对局结束统计写入失败");
            }
        }
    }

    [HarmonyPatch(typeof(Server.Game.GameRoom), nameof(Server.Game.GameRoom.GameStart))]
    internal static class MatchStatsGameStartPatch
    {
        private static void Postfix()
        {
            if (!Engine.Enabled<MatchStatsFeature>())
                return;
            try
            {
                MatchStatsLogic.BeginRound();
            }
            catch (Exception ex)
            {
                Log.Exception<MatchStatsFeature>(ex, "对局开始时重置自拔刀标记失败");
            }
        }
    }
}
