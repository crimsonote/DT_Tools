using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：讲台大屏打开时挂条（<c>UI_TrialScreenPopup.Init</c> 后置，public override，
    /// 0.2.0 Assembly-CSharp.decompiled.cs:77914）。
    /// </summary>
    /// <remarks>
    /// 两份列表的 ScrollRect 在 <c>InitList</c>（:78404）里取到（<c>_clueScroll</c> :77804 /
    /// <c>_photoScroll</c> :77802），Init 末尾已可用。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialScreenPopup), nameof(UI_TrialScreenPopup.Init))]
    internal static class PatchTabletQolScrollbarTrialScreenInit
    {
        [HarmonyPostfix]
        private static void Postfix(UI_TrialScreenPopup __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;
            TabletQolTrialScreen.AttachConfigured(__instance, "打开大屏");
        }
    }

    /// <summary>
    /// ① 滚动条：讲台大屏切页签时再确保一次（<c>SetSection</c> 后置，私有，0.2.0 :78475）。
    /// </summary>
    /// <remarks>
    /// 两份列表的可滚动轴与内容随页签切换而变（照片/线索各一套，照片相册还会分「我的/已提交」），
    /// 与平板那份一样在切页时补挂；已挂过是空操作，同时会把可见性按当前配置刷新。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialScreenPopup), "SetSection")]
    internal static class PatchTabletQolScrollbarTrialScreenSection
    {
        [HarmonyPostfix]
        private static void Postfix(UI_TrialScreenPopup __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;
            TabletQolTrialScreen.AttachConfigured(__instance, "切换页签");
        }
    }
}
