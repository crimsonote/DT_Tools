using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：设备线索预览面板建滚动区。
    /// 目标：<c>UI_DeviceCluePanel.Init</c> 后置（public，0.2.0 Assembly-CSharp.decompiled.cs:103608）。
    /// </summary>
    /// <remarks>
    /// 面板由 UI_GameScene 在 Init 里 AddComponent + 立刻 <c>Init()</c>（:105005/:105006），
    /// Init 建好 Header/Body/Viewport/Content，本补丁在其后挂 ScrollRect 与滚动条。
    /// </remarks>
    [HarmonyPatch(typeof(UI_DeviceCluePanel), nameof(UI_DeviceCluePanel.Init))]
    internal static class PatchTabletQolCluePreviewInit
    {
        [HarmonyPostfix]
        private static void Postfix(UI_DeviceCluePanel __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;
            if (!TabletQolFeature.Scrollbar || !TabletQolFeature.ScrollbarCluePreview)
                return;
            TabletQolCluePreview.Setup(__instance);
        }
    }

    /// <summary>
    /// ① 滚动条：补齐线索预览面板的滚动范围。
    /// 目标：<c>UI_DeviceCluePanel.Play</c> 后置（私有，0.2.0 :103783）。
    /// </summary>
    /// <remarks>
    /// Play 每次重建卡片、把 Content 摆回顶部并启动原版自动滑动补间；卡片只用 anchoredPosition
    /// 定位，Content 高度恒为 0，所以这里按卡片数把高度补齐，ScrollRect 才有可滚动范围。
    /// 原版补间不受影响（它的目标距离只与卡片数有关）。
    /// 同时再调一次幂等的 <see cref="TabletQolCluePreview.Setup"/>：功能热开启后（Init 早已跑过）
    /// 下一次重建卡片就能把滚动区补上，不必等换场景。
    /// </remarks>
    [HarmonyPatch(typeof(UI_DeviceCluePanel), "Play")]
    internal static class PatchTabletQolCluePreviewPlay
    {
        [HarmonyPostfix]
        private static void Postfix(UI_DeviceCluePanel __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;
            if (!TabletQolFeature.Scrollbar || !TabletQolFeature.ScrollbarCluePreview)
                return;
            TabletQolCluePreview.Setup(__instance);      // 幂等：热开启后补建滚动区
            TabletQolCluePreview.AfterPlay(__instance);
        }
    }
}
