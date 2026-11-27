using System.Reflection;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ② 拦下平板的「提交线索」点击，改成先弹确认栏；确认后重放原版 <c>OnClickClueSubmit</c>。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的提交按钮回调是 <c>UI_GameTablet.OnClickClueSubmit()</c>（私有，0.2.0
    /// Assembly-CSharp.decompiled.cs:70500），判据为 <c>_clueSubmitEnabled</c>（:65928）
    /// + <c>_selectedClue</c>（:65536），内部调 <c>UI_ClueSubItem.TrySubmitProposition</c>（:125207）
    /// 发 <c>C_SUBMIT_PROPOSITION</c>（:125226）。原 <c>UI_ClueSubItem.OnClickPropositionButton</c>
    /// 与该卡片按钮在 0.2.0 一并删除，故挂点换成这个点击方法：拦下时不提交，确认后整体重放，
    /// 提交成功的列表刷新/置位都由原版完成。
    /// 不拦的两种情况：功能没开（或 ConfirmSubmit 关了）；Suppress（确认后的重入）。
    /// </remarks>
    [HarmonyPatch(typeof(UI_GameTablet), "OnClickClueSubmit")]
    internal static class TabletQolConfirmTabletPatch
    {
        [HarmonyPrefix]
        private static bool Prefix(UI_GameTablet __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return true;
            if (!TabletQolFeature.ConfirmSubmit)
                return true;
            if (TabletQolConfirm.Suppress)
                return true;

            // 只拦「点了真会提交」的情况：按钮可用 + 已选中一条非陈述线索。
            // _clueSubmitEnabled 由 RefreshClueSubmit 按 Section/讨论阶段/存活/CanSubmitProposition 算好（:70466）
            if (!Traverse.Create(__instance).Field<bool>("_clueSubmitEnabled").Value)
                return true;
            var clue = Traverse.Create(__instance).Field<ClueManager.Clue>("_selectedClue").Value;
            if (clue == null)
                return true;

            MethodInfo original = AccessTools.Method(typeof(UI_GameTablet), "OnClickClueSubmit");
            if (original == null)
                return true;

            return !TabletQolConfirm.TryShow(
                clue,
                __instance.transform,
                () => TabletQolConfirm.Replay(original, __instance));
        }
    }

    /// <summary>
    /// ② 庭审屏（<c>UI_TrialScreenPopup</c>）的「提交」也走同一条二次确认。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的该界面提交分支为私有 <c>SubmitFocusedClue()</c>（0.2.0
    /// Assembly-CSharp.decompiled.cs:79522），内部同样调 <c>UI_ClueSubItem.TrySubmitProposition</c>。
    /// 它的 <c>_focusClue</c> 是 <c>PropositionInfo</c>（:77830）而非完整线索对象，
    /// 因此确认栏不内嵌卡片，只给标题与两个按钮。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialScreenPopup), "SubmitFocusedClue")]
    internal static class TabletQolConfirmPopupPatch
    {
        [HarmonyPrefix]
        private static bool Prefix(UI_TrialScreenPopup __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return true;
            if (!TabletQolFeature.ConfirmSubmit)
                return true;
            if (TabletQolConfirm.Suppress)
                return true;
            if (Traverse.Create(__instance).Field("_focusClue").GetValue() == null)
                return true;
            if (!UI_ClueSubItem.CanSubmitProposition())      // 0.2.0 :125055
                return true;

            MethodInfo original = AccessTools.Method(typeof(UI_TrialScreenPopup), "SubmitFocusedClue");
            if (original == null)
                return true;

            return !TabletQolConfirm.TryShow(
                null,
                __instance.transform,
                () => TabletQolConfirm.Replay(original, __instance));
        }
    }
}
