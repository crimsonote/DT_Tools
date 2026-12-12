using DT_Tools.Core;
using HarmonyLib;
using UnityEngine.UI;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：给平板列表挂滚动条（重复调用安全）。两个挂点：
    /// 1. <c>Init()</c> 的 Postfix：三个 ScrollRect（<c>_photoScroll</c>、<c>ClueSrollRect</c>）
    ///    都在这里取到，最早可用时机。
    /// 2. <c>Section</c> setter 的 Postfix：每次切页签都重跑，因为列表内容与可滚动轴是后来才变的
    ///    （同一 ClueSrollRect 会议阶段有条、调查阶段没条）。
    /// </summary>
    /// <remarks>
    /// 0.2.0 口径：平板的聊天页与 <c>_chatScroll</c> 已随聊天 UI 重构删除（全局聊天移到
    /// UI_TrialChat 覆盖条，UI_GameTablet 的 GameObjects 里已无 Chat 相关项），
    /// 现存的滚动列表是「照片」<c>_photoScroll</c>（0.2.0 Assembly-CSharp.decompiled.cs:65494，
    /// 由 GetObject(80) 取到，:66635）与「线索」<c>ClueSrollRect</c>（公开属性，:66099）。
    /// 故原「聊天列表」开关改为「照片列表」。
    /// </remarks>
    [HarmonyPatch(typeof(UI_GameTablet), nameof(UI_GameTablet.Init))]
    internal static class PatchTabletQolScrollbar
    {
        [HarmonyPostfix]
        private static void Postfix(UI_GameTablet __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;

            AttachConfigured(__instance, "Init");
        }

        /// <summary>
        /// 按配置确保列表都挂上滚动条；已挂过是空操作。
        /// </summary>
        /// <param name="tablet">平板界面。</param>
        /// <param name="reason">触发原因，用于日志。</param>
        internal static void AttachConfigured(UI_GameTablet tablet, string reason)
        {
            if (tablet == null || !TabletQolFeature.Scrollbar)
                return;

            if (TabletQolFeature.ScrollbarPhoto)
            {
                // 私有字段，按名定位（0.2.0 UI_GameTablet.cs:65494）
                ScrollRect photo = Traverse.Create(tablet).Field("_photoScroll").GetValue<ScrollRect>();
                TabletQolScrollbar.Attach(photo, "照片", reason);
            }

            if (TabletQolFeature.ScrollbarClue)
                TabletQolScrollbar.Attach(tablet.ClueSrollRect, "线索", reason);
        }
    }

    /// <summary>
    /// 切页签（`Section` setter）时再确保一次 —— 见 <see cref="PatchTabletQolScrollbar"/>。
    /// </summary>
    [HarmonyPatch(typeof(UI_GameTablet), nameof(UI_GameTablet.Section), MethodType.Setter)]
    internal static class PatchTabletQolScrollbarOnSection
    {
        [HarmonyPostfix]
        private static void Postfix(UI_GameTablet __instance)
        {
            if (!Engine.Enabled<TabletQolFeature>())
                return;

            PatchTabletQolScrollbar.AttachConfigured(__instance, "切换页签");
        }
    }
}
