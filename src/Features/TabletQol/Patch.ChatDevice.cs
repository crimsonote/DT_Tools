using DT_Tools.Core;
using HarmonyLib;
using UnityEngine.UI;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：发信机聊天栏挂滚动条。
    /// </summary>
    /// <remarks>
    /// 0.2.0 口径：发信机只剩公开频道——<c>UI_ChatDevicePopup.Open(ChatDevice device, bool readOnly = false)</c>
    /// （0.2.0 Assembly-CSharp.decompiled.cs:60928）不再有 isSecret 参数，<c>_isSecret</c> 字段也已删除；
    /// 秘密通话独立成黑幕无线电 UI_MastermindRadio（:112286）。所以这里不再需要区分频道。
    /// 列表滚动区是私有字段 <c>_scroll</c>（:60888），Init 里由 <c>GetObject(1)</c> 的父对象取到；
    /// 行数上限 MAX_ROWS = 100（:60867）。prefab 里这根 <c>ChatScrollView</c> 的 ScrollRect 是启用的，
    /// 只是原版没配滚动条，滚只能靠滚轮/拖动。
    /// </remarks>
    [HarmonyPatch(typeof(UI_ChatDevicePopup), nameof(UI_ChatDevicePopup.Open))]
    internal static class PatchTabletQolScrollbarChatDevice
    {
        [HarmonyPostfix]
        private static void Postfix(UI_ChatDevicePopup __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;
            if (!TabletQolFeature.ScrollbarChatDevice)
                return;

            // 私有字段，按名定位（0.2.0 UI_ChatDevicePopup.cs:60888）
            ScrollRect scroll = Traverse.Create(__instance).Field("_scroll").GetValue<ScrollRect>();

            TabletQolScrollbar.Attach(
                scroll,
                "发信机",
                "打开发信机");
        }
    }
}
