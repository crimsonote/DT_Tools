using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.CluePreviewScroll
{
    /// <summary>
    /// 建滚动区：<c>UI_DeviceCluePanel.Init</c> 后置（public，0.2.0 Assembly-CSharp.decompiled.cs:103608）。
    /// </summary>
    /// <remarks>
    /// 面板由 UI_GameScene 在 Init 里 AddComponent + 立刻 <c>Init()</c>（:105005/:105006），
    /// Init 建好 Header/Body/Viewport/Content，本补丁在其后挂 ScrollRect 与滚动条。
    /// </remarks>
    [HarmonyPatch(typeof(UI_DeviceCluePanel), nameof(UI_DeviceCluePanel.Init))]
    internal static class CluePreviewScrollSetupPatch
    {
        [HarmonyPostfix]
        private static void Postfix(UI_DeviceCluePanel __instance)
        {
            if (!Engine.Enabled<CluePreviewScrollFeature>())
                return;
            CluePreviewScrollLogic.Setup(__instance);
        }
    }

    /// <summary>
    /// 补齐滚动范围：<c>UI_DeviceCluePanel.Play</c> 后置（私有，0.2.0 :103783）。
    /// </summary>
    /// <remarks>
    /// Play 每次重建卡片、把 Content 摆回顶部并启动原版自动滑动补间；卡片只用 anchoredPosition
    /// 定位，Content 高度恒为 0，所以这里按卡片数把高度补齐，ScrollRect 才有可滚动范围。
    /// 原版补间不受影响（它的目标距离只与卡片数有关）。
    /// </remarks>
    [HarmonyPatch(typeof(UI_DeviceCluePanel), "Play")]
    internal static class CluePreviewScrollPlayPatch
    {
        [HarmonyPostfix]
        private static void Postfix(UI_DeviceCluePanel __instance)
        {
            if (!Engine.Enabled<CluePreviewScrollFeature>())
                return;
            CluePreviewScrollLogic.AfterPlay(__instance);
        }
    }
}
