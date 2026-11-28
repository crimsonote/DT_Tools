using System;
using System.Collections.Generic;
using System.Reflection;
using DT_Tools.Core;
using DT_Tools.Game;
using HarmonyLib;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.UI;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：给横向时间盘补一根「槽位滑块」。
    /// </summary>
    /// <remarks>
    /// 游戏的时间盘是手绘控件 <c>UI_TimelineBar</c>（0.2.0 Assembly-CSharp.decompiled.cs:113947），
    /// **不是 ScrollRect**：盘面 840×84、槽位间距 120px、一屏可见 7 格
    /// （<c>SLOT_GAP</c> :113953 / <c>VISIBLE_SLOTS</c> :113949），只能一格一格拖。
    /// 所以这里不做 <c>ScrollRect.verticalScrollbar</c>，而是自绘一根横条，语义是**槽位下标**：
    /// 拖手柄或点轨道 → 换算成下标 → 调原版私有 <c>SelectAt(int)</c>（:115528），
    /// 完全复用原版选择链路（<c>TimelineManager.IsLocked/CanSelect</c> 校验、<c>C_TRIAL_SCREEN_TIME</c>
    /// 发包去重都照旧，本功能不碰这些逻辑）；每帧把当前选中槽镜像回手柄（<c>SetValueWithoutNotify</c>，不回灌）。
    ///
    /// 覆盖：同一个控件的三处盘——平板「何时」盘（UI_GameTablet :70830）、
    /// 讲台大屏盘（UI_TrialScreenPopup :78058）、案情时间轴（UI_GameScene :105001）。
    /// 教程里的 <c>UI_TutorialTimelineBar</c>（:119742）是另一套独立实现（TutorialTimeline + 自带建盘），
    /// 挂点与字段都不同，本功能不覆盖。
    /// </remarks>
    internal static class TabletQolTimeDial
    {
        private const string HostName = "DT_TimeDialScrollbar";

        // UI_TimelineBar.Build（:114424）把盘面建成 840×84 且中心落在 _content 原点 ⇒ 下缘在 -42
        private const float StripHalfHeight = 42f;

        private const float Gap = 6f;

        private const float StripWidth = 840f;

        /// <summary>
        /// 给一个时间盘挂横条；已挂过是空操作。
        /// </summary>
        /// <param name="dial">时间盘实例。</param>
        public static void Attach(UI_TimelineBar dial)
        {
            if (dial == null || !TabletQolFeature.Scrollbar || !TabletQolFeature.ScrollbarTimeDial)
                return;

            GameObject content = Traverse.Create(dial).Field<GameObject>("_content").Value;   // 0.2.0 UI_TimelineBar.cs:114179
            if (content == null)
                return;
            if (content.transform.Find(HostName) != null)
                return;                                                                     // 已挂过

            float thickness = Mathf.Clamp(TabletQolFeature.BarWidth, 3f, 16f);
            float inset = Mathf.Clamp(TabletQolFeature.BarOffset, 0f, 60f);

            GameObject host = new GameObject(HostName, typeof(RectTransform));
            RectTransform rt = (RectTransform)host.transform;
            rt.SetParent(content.transform, false);
            rt.localScale = Vector3.one;
            rt.anchorMin = new Vector2(0.5f, 0.5f);
            rt.anchorMax = new Vector2(0.5f, 0.5f);
            rt.pivot = new Vector2(0.5f, 1f);
            rt.sizeDelta = new Vector2(StripWidth - inset * 2f, thickness);
            // 盘面下缘 (-42) 再往下 6px：落在盘外，不压中间的槽位文字与底部刻度
            rt.anchoredPosition = new Vector2(0f, -(StripHalfHeight + Gap));

            Scrollbar bar = ScrollbarFactory.SetupBarOn(host, vertical: false, trackClick: true);
            var scrub = host.AddComponent<TabletQolTimeDialScrub>();
            scrub.Bind(dial, bar);

            Log.Info<TabletQolFeature>(
                $"时间盘已挂横向滚动条（槽位滑块：{Mathf.RoundToInt(rt.sizeDelta.x)}×{Mathf.RoundToInt(thickness)}px）");
        }

        /// <summary>
        /// 热关闭：摘掉所有时间盘上的滑块。
        /// </summary>
        public static void DetachAll()
        {
            foreach (var scrub in UnityEngine.Object.FindObjectsByType<TabletQolTimeDialScrub>(
                UnityEngine.FindObjectsInactive.Include, UnityEngine.FindObjectsSortMode.None))
            {
                if (scrub != null)
                    UnityEngine.Object.Destroy(scrub.gameObject);
            }
        }
    }

    /// <summary>
    /// 时间盘的槽位滑块：值 ↔ 槽位下标，拖动/点轨道调原版 <c>SelectAt</c>，每帧把真实选中槽镜像回手柄。
    /// </summary>
    /// <remarks>
    /// 反射目标（0.2.0 UI_TimelineBar.cs）：私有方法 <c>SelectAt</c>（:115528）、
    /// 私有字段 <c>_slots</c>（:114307）/ <c>_hasPresent</c>（:114309）/ <c>_selectedIndex</c>（:114311，
    /// 取值 = 选中槽下标，等于槽数时代表「现在」格，见 Refresh :114874-114885）。
    /// 只读这些状态并调原版入口，不写 <c>_scroll</c>、不改锁定与发包逻辑：
    /// 原版拒绝（锁定 / <c>CanSelect</c> 不通过）时选中槽不变，下一帧镜像会把滑块拨回去。
    /// </remarks>
    internal sealed class TabletQolTimeDialScrub : MonoBehaviour, IPointerClickHandler
    {
        private UI_TimelineBar _dial;

        private Scrollbar _bar;

        private MethodInfo _selectAt;

        private FieldInfo _slotsField;

        private FieldInfo _hasPresentField;

        private FieldInfo _selectedIndexField;

        /// <summary>
        /// 绑定时间盘与滑块。
        /// </summary>
        /// <param name="dial">时间盘实例。</param>
        /// <param name="bar">本功能挂的横条。</param>
        public void Bind(UI_TimelineBar dial, Scrollbar bar)
        {
            _dial = dial;
            _bar = bar;
            _selectAt = AccessTools.Method(typeof(UI_TimelineBar), "SelectAt");
            _slotsField = AccessTools.Field(typeof(UI_TimelineBar), "_slots");
            _hasPresentField = AccessTools.Field(typeof(UI_TimelineBar), "_hasPresent");
            _selectedIndexField = AccessTools.Field(typeof(UI_TimelineBar), "_selectedIndex");
            if (_selectAt == null || _slotsField == null || _hasPresentField == null || _selectedIndexField == null)
            {
                Log.Warn<TabletQolFeature>("时间盘结构变化：找不到 SelectAt/_slots/_hasPresent/_selectedIndex，滑块不生效");
                enabled = false;
                return;
            }
            _bar.onValueChanged.AddListener(OnValueChanged);
            _bar.SetValueWithoutNotify(0f);
        }

        private void OnDestroy()
        {
            if (_bar != null)
                _bar.onValueChanged.RemoveListener(OnValueChanged);
        }

        private void LateUpdate()
        {
            if (_dial == null || _bar == null)
                return;

            int max = MaxIndex();
            bool usable = max > 0;                       // 只有一格（或没有槽）时没有可滑的
            if (_bar.gameObject.activeSelf != usable)
                _bar.gameObject.SetActive(usable);
            if (!usable)
                return;

            int index = Mathf.Clamp(SelectedIndex(), 0, max);
            _bar.SetValueWithoutNotify((float)index / max);   // 镜像，不回灌（不触发 onValueChanged）
        }

        /// <summary>
        /// 点轨道跳转：按点击位置换算成值，交给 <c>onValueChanged</c> 走同一条选择链路。
        /// </summary>
        /// <param name="evt">指针事件。</param>
        public void OnPointerClick(PointerEventData evt)
        {
            if (_bar == null || evt == null || evt.dragging)
                return;
            var rt = (RectTransform)transform;
            if (!RectTransformUtility.ScreenPointToLocalPointInRectangle(rt, evt.position, evt.pressEventCamera, out var local))
                return;
            float width = rt.rect.width;
            if (width <= 1f)
                return;
            float t = Mathf.Clamp01((local.x - rt.rect.xMin) / width);
            _bar.value = t;                              // 触发 OnValueChanged → SelectAt
        }

        private void OnValueChanged(float value)
        {
            if (_dial == null)
                return;
            int max = MaxIndex();
            if (max <= 0)
                return;
            int index = Mathf.Clamp(Mathf.RoundToInt(value * max), 0, max);
            try
            {
                _selectAt.Invoke(_dial, new object[] { index });   // 原版入口：锁定/可选中校验都在里面
            }
            catch (Exception ex)
            {
                Log.Warn<TabletQolFeature>(ex, "时间盘跳转失败");
            }
        }

        /// <summary>
        /// 可滑的最大下标：有「现在」格时就是槽数（末位是 -1 代表现在），否则槽数 -1。
        /// </summary>
        /// <returns>最大下标；无槽时为 0。</returns>
        private int MaxIndex()
        {
            if (_dial == null || _slotsField == null || _hasPresentField == null)
                return 0;
            var slots = _slotsField.GetValue(_dial) as IReadOnlyList<int>;
            if (slots == null || slots.Count == 0)
                return 0;
            bool hasPresent = (bool)_hasPresentField.GetValue(_dial);
            return hasPresent ? slots.Count : Mathf.Max(0, slots.Count - 1);
        }

        private int SelectedIndex()
        {
            if (_dial == null || _selectedIndexField == null)
                return 0;
            return (int)_selectedIndexField.GetValue(_dial);
        }
    }
}
