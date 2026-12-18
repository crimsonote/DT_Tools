// 作用：为会议/调查阶段平板两项优化挂载补丁拦截；不负责配置声明与状态存储。
using System.Reflection;
using DT_Tools.Core;
using HarmonyLib;
using Protocol;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ② 拦下平板的「提交线索」点击，改成先弹确认栏；确认后重放原版 <c>OnClickClueSubmit</c>。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的提交按钮回调是 <c>UI_GameTablet.OnClickClueSubmit()</c>（私有，0.2.0
    /// Assembly-CSharp.decompiled.cs:70500），判据为 <c>_clueSubmitEnabled</c>（:65928）
    /// + <c>_selectedClue</c>（:65536），内部调 <c>UI_ClueSubItem.TrySubmitProposition</c>（:125207）
    /// 发 <c>C_SUBMIT_PROPOSITION</c>（:125226）。
    /// 拦下时把命题（<see cref="PropositionInfo"/>）克隆一份带进确认回调：原版重放万一被状态判据
    /// 吃掉（例如选中态被清空），确认动作仍能按这份命题直接提交，见
    /// <see cref="TabletQolConfirm.Replay"/>。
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
            if (clue == null || clue.Info == null)
                return true;

            MethodInfo original = AccessTools.Method(typeof(UI_GameTablet), "OnClickClueSubmit");
            PropositionInfo info = clue.Info.Clone();

            return !TabletQolConfirm.TryShow(
                clue,
                __instance.transform,
                () => TabletQolConfirm.Replay(original, __instance, info));
        }
    }

    /// <summary>
    /// 确认栏打开期间禁止平板「点空白处取消选中线索」。
    /// </summary>
    /// <remarks>
    /// 这是「点确认后提交没反应」的根因：<c>UI_GameTablet.Update</c>（:68534）每帧调
    /// <c>UpdateClueDeselect</c>（:68596），鼠标按下时对指针下的对象做射线检测，只要命中的不是
    /// <c>KeepsClueSelection</c> 白名单（地图图标、线索列表 :52、提交按钮 :54、退出按钮 :6、
    /// 护盾 :0、地图内容）里的对象，就 <c>SelectClueIcon(null)</c> 清掉选中线索。
    /// 确认栏是我们自建的覆盖层，不在白名单里 ⇒ 按下「确认」的那一帧选中态就被清空，
    /// 松开时重放的 <c>OnClickClueSubmit</c> 因 <c>_selectedClue == null</c> 静默返回，什么也不发。
    /// 确认栏是模态：打开的这段时间跳过该检测，关闭后原版行为不变。
    /// </remarks>
    [HarmonyPatch(typeof(UI_GameTablet), "UpdateClueDeselect")]
    internal static class TabletQolConfirmKeepSelectionPatch
    {
        [HarmonyPrefix]
        private static bool Prefix()
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return true;
            if (!TabletQolFeature.ConfirmSubmit)
                return true;
            return !TabletQolConfirm.IsOpen;
        }
    }

    /// <summary>
    /// ② 庭审屏（<c>UI_TrialScreenPopup</c>）的「提交」也走同一条二次确认。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的该界面提交分支为私有 <c>SubmitFocusedClue()</c>（0.2.0
    /// Assembly-CSharp.decompiled.cs:79522），内部同样调 <c>UI_ClueSubItem.TrySubmitProposition</c>。
    /// 它的 <c>_focusClue</c> 是 <c>PropositionInfo</c>（:77830）而非完整线索对象，
    /// 因此确认栏不内嵌卡片，只给标题与两个按钮；确认时按这份命题兜底提交。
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
            var focus = Traverse.Create(__instance).Field<PropositionInfo>("_focusClue").Value;
            if (focus == null)
                return true;
            if (!UI_ClueSubItem.CanSubmitProposition())      // 0.2.0 :125055
                return true;

            MethodInfo original = AccessTools.Method(typeof(UI_TrialScreenPopup), "SubmitFocusedClue");
            PropositionInfo info = focus.Clone();

            return !TabletQolConfirm.TryShow(
                null,
                __instance.transform,
                () => TabletQolConfirm.Replay(original, __instance, info));
        }
    }
}
