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
}
