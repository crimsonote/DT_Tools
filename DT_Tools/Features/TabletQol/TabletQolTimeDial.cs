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
    /// ① 滚动条：给横向时间盘补一根「视图滑块」。
    /// </summary>
    /// <remarks>
    /// 游戏的时间盘是手绘控件 <c>UI_TimelineBar</c>（0.2.0 Assembly-CSharp.decompiled.cs:113947），
    /// **不是 ScrollRect**：盘面 840×84（Build :114440）、槽位间距 120px、一屏 7 格
    /// （<c>SLOT_GAP</c> :113953 / <c>VISIBLE_SLOTS</c> :113949），只能一格一格拖。
    ///
    /// 语义是**移动视图，不改选中**：原版把「视图位置」存在私有 <c>_scroll</c>（:114313）里，
    /// 并每帧用 <c>ScrollToSelected</c>（:115199）把它拉回选中槽；
    /// 用户拖本功能的条时只写 <c>_scroll</c> + <c>_labelsDirty</c>（<c>LayoutLabels</c> :115219
    /// 据此重排刻度/分隔/把手），同时把该盘登记为「视图已接管」，由
    /// <c>ScrollToSelected</c> 的前缀让位；等用户点选某个槽位（原版 <c>OnStripClick</c> → <c>SelectAt</c>）
    /// 使选中槽变化后立刻交还原版，视图再自行回中。
    /// 这样拖条期间不会顺带切换焦点时间，符合「拖到期望位置后，再点选来聚焦」的用法。
    ///
    /// 位置：贴在盘面（<c>_strip</c>，:114183）**下缘内侧**，高度取 BarWidth。
    /// 早前版本放在盘外下方：平板与讲台大屏的时间条下方就是地图，条被地图盖住看不见；
    /// 挪进盘内后三处（平板「何时」盘 :70830 / 讲台大屏盘 :78058 / 案情时间轴 :105001）一致可见。
    ///
    /// 教程里的 <c>UI_TutorialTimelineBar</c>（:119742）是另一套独立实现（TutorialTimeline + 自带建盘），
    /// 字段与入口都不同，本功能不覆盖。
    /// </remarks>
    internal static class TabletQolTimeDial
    {
        private const string HostName = "DT_TimeDialScrollbar";

        private const float StripWidth = 840f;

        /// <summary>一屏可见槽位数（0.2.0 :113949）。</summary>
        internal const float VisibleSlots = 7f;

        private static readonly HashSet<UI_TimelineBar> ViewLocked = new HashSet<UI_TimelineBar>();

        /// <summary>
        /// 该盘的视图是否已被本功能的滑块接管（接管期间原版 ScrollToSelected 让位）。
        /// </summary>
        /// <param name="dial">时间盘实例。</param>
        /// <returns>被接管时为 true。</returns>
        internal static bool IsViewLocked(UI_TimelineBar dial) => dial != null && ViewLocked.Contains(dial);

        /// <summary>
        /// 登记视图接管。
        /// </summary>
        /// <param name="dial">时间盘实例。</param>
        internal static void LockView(UI_TimelineBar dial)
        {
            if (dial != null)
                ViewLocked.Add(dial);
        }

        /// <summary>
        /// 解除视图接管，原版回中逻辑恢复。
        /// </summary>
        /// <param name="dial">时间盘实例。</param>
        internal static void UnlockView(UI_TimelineBar dial)
        {
            if (dial != null)
                ViewLocked.Remove(dial);
        }

        /// <summary>
        /// 给一个时间盘挂横条；已挂过是空操作（但会重新激活被关掉的条）。
        /// </summary>
        /// <param name="dial">时间盘实例。</param>
        public static void Attach(UI_TimelineBar dial)
        {
            if (dial == null || !TabletQolFeature.Scrollbar || !TabletQolFeature.ScrollbarTimeDial)
                return;

            RectTransform strip = Traverse.Create(dial).Field<RectTransform>("_strip").Value;   // 0.2.0 :114183
            if (strip == null)
                return;

            // 已挂过。历史版本把脚本挂在条自己身上，`LateUpdate` 一关条就永久醒不过来；
            // 这里顺手把 inactive 的旧条重新激活（挂点已改成时间盘根节点，见下）。
            Transform existing = strip.Find(HostName);
            if (existing != null)
            {
                if (!existing.gameObject.activeSelf)
                    existing.gameObject.SetActive(true);
                return;
            }

            float thickness = Mathf.Clamp(TabletQolFeature.BarWidth, 5f, 12f);
            float inset = Mathf.Clamp(TabletQolFeature.BarOffset, 0f, 60f);

            GameObject host = new GameObject(HostName, typeof(RectTransform));
            RectTransform rt = (RectTransform)host.transform;
            rt.SetParent(strip, false);
            rt.localScale = Vector3.one;
            rt.anchorMin = new Vector2(0.5f, 0f);            // 盘面下缘
            rt.anchorMax = new Vector2(0.5f, 0f);
            rt.pivot = new Vector2(0.5f, 0f);
            rt.sizeDelta = new Vector2(StripWidth - inset * 2f, thickness);
            rt.anchoredPosition = new Vector2(0f, 8f);        // 下缘内侧，让开底部刻度齿

            Scrollbar bar = ScrollbarFactory.SetupBarOn(host, vertical: false, trackClick: true);

            // 盘面本身是半透明深色，工厂的默认透明度（轨道 0.10 / 手柄 0.45）在这里太淡，
            // 单独提亮这一根，保证「看得见、能拖」。
            if (host.GetComponent<Image>() is Image track)
            {
                Color c = track.color;
                c.a = 0.40f;
                track.color = c;
            }
            if (bar.targetGraphic is Image handle)
            {
                Color c = handle.color;
                c.a = 0.92f;
                handle.color = c;
            }

            // ⚠️ 脚本必须挂在时间盘根节点（永远 active），不能挂在 host 上：
            // LateUpdate 会用 host.SetActive 按「是否可滑」开关条本身，挂 host 上会把
            // 脚本一起关掉，之后再也没人能把条打开（0.2.0 实机：三处盘全部永久消失）。
            var scrub = dial.gameObject.AddComponent<TabletQolTimeDialScrub>();
            scrub.Bind(dial, bar, host);

            string owner = dial.transform.parent != null ? dial.transform.parent.name : dial.name;
            Log.Info<TabletQolFeature>(
                $"时间盘[{owner}]已挂横向滚动条（盘面下缘内侧：{Mathf.RoundToInt(rt.sizeDelta.x)}×{Mathf.RoundToInt(thickness)}px，拖条只移动视图）");
        }

        /// <summary>
        /// 热关闭：摘掉所有时间盘上的滑块。
        /// </summary>
        /// <remarks>
        /// 脚本挂在时间盘根节点上，所以只能销毁它持有的 <see cref="TabletQolTimeDialScrub.Host"/>，
        /// 不能 `Destroy(scrub.gameObject)`（那会连同时间盘本体一起删掉）。
        /// </remarks>
        public static void DetachAll()
        {
            foreach (var scrub in UnityEngine.Object.FindObjectsByType<TabletQolTimeDialScrub>(
                UnityEngine.FindObjectsInactive.Include, UnityEngine.FindObjectsSortMode.None))
            {
                if (scrub == null)
                    continue;

                if (scrub.Host != null)
                    UnityEngine.Object.Destroy(scrub.Host);
                UnityEngine.Object.Destroy(scrub);
            }
        }
    }

    /// <summary>
    /// 时间盘的视图滑块：值 = 视图在整条时间轴上的位置，拖动只改 <c>_scroll</c>，不改选中/焦点。
    /// </summary>
    /// <remarks>
    /// 反射目标（0.2.0 UI_TimelineBar.cs）：<c>_scroll</c>（:114313）、<c>_labelsDirty</c>（:114325）、
    /// <c>_slots</c>（:114307）、<c>_hasPresent</c>（:114309）、<c>_selectedIndex</c>（:114311）。
    /// 选中槽只在用户点槽位时由原版改；本组件发现选中槽变了就解除接管，交还原版回中。
    /// </remarks>
    internal sealed class TabletQolTimeDialScrub : MonoBehaviour, IPointerClickHandler
    {
        /// <summary>槽位间距（0.2.0 :113953）。</summary>
        private const float SlotGap = 120f;

        private UI_TimelineBar _dial;

        private Scrollbar _bar;

        /// <summary>条自己的节点（脚本挂在时间盘根节点上，开关的是它，不是脚本宿主）。</summary>
        private GameObject _host;

        /// <summary>条自己的节点（<see cref="TabletQolTimeDial.DetachAll"/> 销毁时用）。</summary>
        internal GameObject Host => _host;

        private FieldInfo _scrollField;

        private FieldInfo _labelsDirtyField;

        private FieldInfo _slotsField;

        private FieldInfo _hasPresentField;

        private FieldInfo _selectedIndexField;

        private bool _viewOwned;

        private int _lastSelected;

        /// <summary>
        /// 绑定时间盘与滑块。
        /// </summary>
        /// <param name="dial">时间盘实例。</param>
        /// <param name="bar">本功能挂的横条。</param>
        /// <param name="host">横条自己的节点（脚本宿主是时间盘根节点，两者分开）。</param>
        public void Bind(UI_TimelineBar dial, Scrollbar bar, GameObject host)
        {
            _dial = dial;
            _bar = bar;
            _host = host;
            _scrollField = AccessTools.Field(typeof(UI_TimelineBar), "_scroll");
            _labelsDirtyField = AccessTools.Field(typeof(UI_TimelineBar), "_labelsDirty");
            _slotsField = AccessTools.Field(typeof(UI_TimelineBar), "_slots");
            _hasPresentField = AccessTools.Field(typeof(UI_TimelineBar), "_hasPresent");
            _selectedIndexField = AccessTools.Field(typeof(UI_TimelineBar), "_selectedIndex");
            if (_scrollField == null || _labelsDirtyField == null || _slotsField == null
                || _hasPresentField == null || _selectedIndexField == null)
            {
                Log.Warn<TabletQolFeature>("时间盘结构变化：找不到 _scroll/_labelsDirty/_slots/_hasPresent/_selectedIndex，滑块不生效");
                enabled = false;
                return;
            }

            _bar.onValueChanged.AddListener(OnValueChanged);
            _lastSelected = SelectedIndex();
        }

        private void OnDestroy()
        {
            if (_bar != null)
                _bar.onValueChanged.RemoveListener(OnValueChanged);
            ReleaseView();

            // 脚本挂在时间盘根节点上，销毁脚本时把条一起收掉（不能反过来删脚本宿主）。
            if (_host != null)
                UnityEngine.Object.Destroy(_host);
        }

        private void LateUpdate()
        {
            if (_dial == null || _bar == null || _host == null)
                return;

            float maxScroll = MaxScroll();
            bool usable = maxScroll > 1f;                    // 一屏放得下时没有可滑的
            if (_host.activeSelf != usable)
                _host.SetActive(usable);                     // ⚠️ 只开关条自己，脚本宿主始终 active
            if (!usable)
            {
                ReleaseView();
                return;
            }

            // 手柄长度 ≈ 一屏在整条时间轴上的占比
            float size = Mathf.Clamp(TabletQolTimeDial.VisibleSlots / (MaxIndex() + 1f), 0.08f, 1f);
            if (!Mathf.Approximately(_bar.size, size))
                _bar.size = size;

            // 用户点了槽位/箭头（选中变了）⇒ 交还原版回中
            if (_viewOwned && SelectedIndex() != _lastSelected)
                ReleaseView();

            _bar.SetValueWithoutNotify(Mathf.Clamp01(Scroll() / maxScroll));   // 镜像视图位置，不回灌
        }

        /// <summary>
        /// 点轨道：让手柄中心跳到点击处（只移动视图，不改选中）。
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
            float size = _bar.size;
            float value = size >= 0.999f ? 0f : Mathf.Clamp01((t - size * 0.5f) / (1f - size));
            _bar.value = value;                              // 触发 OnValueChanged
        }

        private void OnValueChanged(float value)
        {
            if (_dial == null)
                return;
            float maxScroll = MaxScroll();
            if (maxScroll <= 1f)
                return;

            // 只写视图位置与脏标记（LayoutLabels 据此重排），不碰选中/焦点
            _scrollField.SetValue(_dial, Mathf.Clamp01(value) * maxScroll);
            _labelsDirtyField.SetValue(_dial, true);

            if (!_viewOwned)
            {
                _lastSelected = SelectedIndex();
                _viewOwned = true;
            }
            TabletQolTimeDial.LockView(_dial);               // 接管期间原版 ScrollToSelected 让位，视图不被拉回
        }

        private void ReleaseView()
        {
            if (!_viewOwned)
                return;
            _viewOwned = false;
            TabletQolTimeDial.UnlockView(_dial);
        }

        private float Scroll()
        {
            return _dial == null || _scrollField == null ? 0f : (float)_scrollField.GetValue(_dial);
        }

        private float MaxScroll() => MaxIndex() * SlotGap;

        /// <summary>
        /// 可滑的最大槽位下标：有「现在」格时就是槽数（末位 -1 代表现在），否则槽数 -1。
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
