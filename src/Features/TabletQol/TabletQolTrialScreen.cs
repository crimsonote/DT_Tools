using System;
using DT_Tools.Core;
using HarmonyLib;
using UnityEngine.UI;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：给讲台大屏（<c>UI_TrialScreenPopup</c>）的线索列表与照片列表挂滚动条。
    /// </summary>
    /// <remarks>
    /// 「讲台」= 学级裁判里操作大屏的那个位置：服务端 <c>TrialManager.TryOccupyScreen</c>
    /// （0.2.0 Assembly-CSharp.decompiled.cs:233597）判定玩家站在 <c>TrialCourtLayout.IsNearPodium</c>
    /// 后把屏主设为自己，客户端随即打开 <c>UI_TrialScreenPopup</c>（:41554/:41561）。
    /// 该弹窗的列表与平板同构：线索 <c>_clueScroll</c>（:77804，InitList 里 <c>GetObject(22)</c> 取到 :78410）、
    /// 照片 <c>_photoScroll</c>（:77802，<c>GetObject(15)</c> :78409），原版没有可见滚动条，
    /// 线索一多（或相册长了）只能靠滚轮/拖拽翻，与平板列表是同一个毛病。
    /// </remarks>
    internal static class TabletQolTrialScreen
    {
        /// <summary>
        /// 按配置给大屏的两份列表挂滚动条；已挂过是空操作。
        /// </summary>
        /// <param name="popup">讲台大屏弹窗。</param>
        /// <param name="reason">触发原因，用于日志。</param>
        public static void AttachConfigured(UI_TrialScreenPopup popup, string reason)
        {
            if (popup == null || !TabletQolFeature.Scrollbar || !TabletQolFeature.ScrollbarTrialScreen)
                return;

            Attach(ClueScroll(popup), "线索", reason);
            Attach(PhotoScroll(popup), "照片", reason);
        }

        /// <summary>
        /// 热关闭：摘掉所有大屏实例上本功能挂的条，恢复原版。
        /// </summary>
        public static void DetachAll()
        {
            // 大屏弹窗关着时 GameObject 会是 inactive，热关闭清理要把它们也算上
            foreach (var popup in UnityEngine.Object.FindObjectsByType<UI_TrialScreenPopup>(
                UnityEngine.FindObjectsInactive.Include, UnityEngine.FindObjectsSortMode.None))
            {
                Detach(ClueScroll(popup));
                Detach(PhotoScroll(popup));
            }
        }

        private static void Attach(ScrollRect scroll, string label, string reason)
            => TabletQolScrollbar.Attach(scroll, label, reason, replaceExisting: false, owner: "讲台大屏");

        private static void Detach(ScrollRect scroll)
        {
            if (scroll == null)
                return;
            Scrollbar bar = scroll.verticalScrollbar;
            if (bar == null || bar.name != TabletQolScrollbar.BarName)
                return;
            scroll.verticalScrollbar = null;
            UnityEngine.Object.Destroy(bar.gameObject);
        }

        /// <summary>
        /// 取线索列表滚动区（私有字段 <c>_clueScroll</c>，0.2.0 :77804）。
        /// </summary>
        /// <param name="popup">讲台大屏弹窗。</param>
        /// <returns>滚动区；未初始化时为 null。</returns>
        private static ScrollRect ClueScroll(UI_TrialScreenPopup popup)
        {
            try
            {
                return Traverse.Create(popup).Field<ScrollRect>("_clueScroll").Value;
            }
            catch (Exception ex)
            {
                Log.Warn<TabletQolFeature>(ex, "取讲台大屏线索列表失败");
                return null;
            }
        }

        /// <summary>
        /// 取照片列表滚动区（私有字段 <c>_photoScroll</c>，0.2.0 :77802）。
        /// </summary>
        /// <param name="popup">讲台大屏弹窗。</param>
        /// <returns>滚动区；未初始化时为 null。</returns>
        private static ScrollRect PhotoScroll(UI_TrialScreenPopup popup)
        {
            try
            {
                return Traverse.Create(popup).Field<ScrollRect>("_photoScroll").Value;
            }
            catch (Exception ex)
            {
                Log.Warn<TabletQolFeature>(ex, "取讲台大屏照片列表失败");
                return null;
            }
        }
    }
}
