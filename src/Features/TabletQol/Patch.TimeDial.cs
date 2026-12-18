using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：案情时间轴挂滑块（<c>UI_TimelineBar.Init</c> 后置，public，
    /// 0.2.0 Assembly-CSharp.decompiled.cs:114365）。
    /// </summary>
    /// <remarks>
    /// 非嵌入盘（<c>UI_GameScene</c> 的「TimelineBar」，:105001）走 <c>Init</c> 建盘。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TimelineBar), nameof(UI_TimelineBar.Init))]
    internal static class PatchTabletQolTimeDialInit
    {
        [HarmonyPostfix]
        private static void Postfix(UI_TimelineBar __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;
            TabletQolTimeDial.Attach(__instance);
        }
    }

    /// <summary>
    /// ① 滚动条：嵌入盘挂滑块（<c>UI_TimelineBar.InitEmbedded</c> 后置，public，
    /// 0.2.0 :114393）。
    /// </summary>
    /// <remarks>
    /// 平板「何时」盘（UI_GameTablet :70830/:70832）与讲台大屏盘（UI_TrialScreenPopup :78058/:78059）
    /// 都走 <c>InitEmbedded</c> 建盘；同一个控件，一处挂点全覆盖。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TimelineBar), nameof(UI_TimelineBar.InitEmbedded))]
    internal static class PatchTabletQolTimeDialEmbedded
    {
        [HarmonyPostfix]
        private static void Postfix(UI_TimelineBar __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;
            TabletQolTimeDial.Attach(__instance);
        }
    }

    /// <summary>
    /// ① 滚动条：视图被滑块接管期间，让原版「把视图拉回选中槽」的自动回中让位。
    /// </summary>
    /// <remarks>
    /// 目标：私有 <c>UI_TimelineBar.ScrollToSelected</c>（0.2.0 :115199）——它每帧把
    /// <c>_scroll</c> 向 <c>_selectedIndex*120</c> 插值。用户拖本功能的条只是想移动视图，
    /// 若不拦，条一松手就会被拉回当前选中时间（表现为「拖了又弹回去」）。
    /// 只在该盘已被滑块接管时拦截；其它情况（含原版拖动/回中）照旧。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TimelineBar), "ScrollToSelected")]
    internal static class PatchTabletQolTimeDialFreezeView
    {
        [HarmonyPrefix]
        private static bool Prefix(UI_TimelineBar __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return true;
            return !TabletQolTimeDial.IsViewLocked(__instance);
        }
    }
}
