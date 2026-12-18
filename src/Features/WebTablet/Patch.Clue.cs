using System;
using DT_Tools.Core;
using DT_Tools.Game.WebTablet;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Features.WebTablet
{
    /// <summary>
    /// ClueManager.AddClue 后缀：本机获得线索的正统边界（0.2.3 ClueManager.cs:99）。
    /// 扫描回包（TakeDeviceClue）与调查阶段整批下发（S_ADD_MY_CLUES）都经过这里；
    /// 线索拓展（ClueDetail）在同一方法挂 Prefix 只记账，不取消原版，故必然触发。
    /// </summary>
    [HarmonyPatch(typeof(ClueManager), nameof(ClueManager.AddClue))]
    internal static class WebTabletClueManagerPatch
    {
        private static void Postfix(PropositionInfo info)
        {
            if (!Engine.Enabled<WebTabletFeature>())
                return;

            try
            {
                WebTabletBridge.RecordClue(Managers.Player.MyPlayerID, info, false);
            }
            catch (Exception ex)
            {
                Log.Warn<WebTabletFeature>(ex, "线索记录失败");
            }
        }
    }

    /// <summary>
    /// UI_GameTablet.AddClue 后缀：命题（isProposition=true）走这里；普通线索由 ClueManager 钩子采集，
    /// 两者共用去重键，不会重复。0.2.3 UI_GameTablet.cs:2524。
    /// </summary>
    [HarmonyPatch(typeof(UI_GameTablet), nameof(UI_GameTablet.AddClue))]
    internal static class WebTabletClueAddPatch
    {
        private static void Postfix(int ownerId, PropositionInfo info, bool isProposition)
        {
            if (!Engine.Enabled<WebTabletFeature>())
                return;

            try
            {
                WebTabletBridge.RecordClue(ownerId, info, isProposition);
                // 0.1.21h 移除了 AddPropositionMessage，提交命题只走 AddClue(isProposition:true)。
                if (isProposition)
                    WebTabletBridge.RecordProposition(ownerId, info);
            }
            catch (Exception ex)
            {
                Log.Warn<WebTabletFeature>(ex, "线索/命题记录失败");
            }
        }
    }
}

