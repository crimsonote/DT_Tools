// 作用：非房主客户端按结算包与转黑通知补记对局统计；不负责房主侧采集、聚合与界面。
using System;
using DT_Tools.Core;
using DT_Tools.Game;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Features.MatchStats
{
    /// <summary>客户端唯一能拿到的整局结果：胜负名单 + 黑幕 ID + 结果类型。</summary>
    [HarmonyPatch(typeof(AwardHistory), nameof(AwardHistory.Record))]
    internal static class MatchStatsClientResultPatch
    {
        private static void Postfix(S_SEND_TOTAL_RESULT pkt)
        {
            if (HostGuard.IsHost || !MatchStatsFeature.ClientInfer)
                return;
            if (!Engine.Enabled<MatchStatsFeature>())
                return;
            try
            {
                MatchStatsLogic.RecordClientMatch(pkt);
            }
            catch (Exception ex)
            {
                Log.Exception<MatchStatsFeature>(ex, "客户端对局统计写入失败");
            }
        }
    }

    /// <summary>客户端唯一能确认「本机玩家自拔刀」的入口：自己刚转黑且非黑幕递刀。</summary>
    [HarmonyPatch(typeof(UI_GameScene), nameof(UI_GameScene.SetBlackIntroInfo))]
    internal static class MatchStatsClientSelfDrawPatch
    {
        private static void Postfix(bool byHand)
        {
            if (byHand || HostGuard.IsHost || !MatchStatsFeature.ClientInfer)
                return;
            if (!Engine.Enabled<MatchStatsFeature>())
                return;
            try
            {
                MatchStatsLogic.MarkClientSelfDraw();
            }
            catch (Exception ex)
            {
                Log.Exception<MatchStatsFeature>(ex, "客户端自拔刀标记失败");
            }
        }
    }
}
