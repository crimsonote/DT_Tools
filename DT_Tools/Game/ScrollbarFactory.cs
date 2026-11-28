using UnityEngine;
using UnityEngine.UI;

namespace DT_Tools.Game
{
    /// <summary>
    /// 滚动条装配：给游戏内 ScrollRect 补一根自绘的可拖拽滚动条。
    /// </summary>
    /// <remarks>
    /// 游戏从不用 <c>UnityEngine.UI.Scrollbar</c>，也没有可复用的滚动条 prefab，
    /// 所以在这里自建：轨道（背景 Image）+ 手柄（子 Image）+ <c>Scrollbar</c>，
    /// 交给 <c>ScrollRect.verticalScrollbar</c>/<c>horizontalScrollbar</c> 驱动。
    /// 两个功能共用（TabletQol 的列表条与 ChatScrollbar 的聊天条），故上浮到 Game 层（AGENTS.md §4）。
    ///
    /// 轴以 ScrollRect 当前真实轴为准；两个轴都没开时按竖排处理（游戏的列表都是竖排，
    /// verticalNormalizedPosition 与 UI_SmoothScroll.ScrollToVertical 都按竖排算）。
    /// 都没开通常只是内容还短或还没刷新，跳过会永远挂不上（同一 ClueSrollRect 会议阶段有条、
    /// 调查阶段没条）。可见性交给 <c>ScrollRect.verticalScrollbarVisibility</c>：
    /// uGUI 的 <c>ScrollRect.LateUpdate</c> 每帧调 <c>UpdateScrollbarVisibility</c>，AutoHide 会生效。
    /// </remarks>
    internal static class ScrollbarFactory
    {
        /// <summary>一次挂载的结果，供调用方决定日志与后续处理。</summary>
        internal sealed class Result
        {
            /// <summary>本次是否新挂上（已挂过或原版自带的条未动时为 false）。</summary>
            public bool Attached;

            /// <summary>目标上已是我们挂过的同名条，本次未改动。</summary>
            public bool AlreadyOurs;

            /// <summary>实际挂载的条；未挂上时为 null。</summary>
            public Scrollbar Bar;

            /// <summary>被换下的原版滚动条；调用方负责隐藏它（本次未换下时为 null）。</summary>
            public Scrollbar Replaced;

            /// <summary>是否按竖排处理。</summary>
            public bool Vertical;

            /// <summary>ScrollRect 两个轴都没开、按竖排兜底处理。</summary>
            public bool AxisForced;
        }

        /// <summary>
        /// 给 ScrollRect 挂一根滚动条；目标已有本功能的条时空操作。
        /// </summary>
        /// <param name="scroll">目标滚动区。</param>
        /// <param name="parent">
        /// 条的父节点；为 null 时挂到 <c>scroll.viewport</c>（没有再退回 scroll 自身）。
        /// 想挂到遮罩外（不被 RectMask2D 裁切）时显式传 scroll.transform 等节点。
        /// </param>
        /// <param name="barName">条的 GameObject 名；同名即视为本功能已挂过。</param>
        /// <param name="width">条宽（像素）。</param>
        /// <param name="inset">与可视区边缘的距离（像素，0 = 贴边）。</param>
        /// <param name="alwaysVisible">true = 常驻显示；false = 内容超出时才出现（AutoHide）。</param>
        /// <param name="trackClick">轨道是否吃点击（false = 不抢底下按钮的点击，只留手柄可拖）。</param>
        /// <param name="replaceExisting">
        /// 目标已有别的滚动条时：true = 摘掉原版那根、换上本功能的（返回值 <see cref="Result.Replaced"/>
        /// 由调用方隐藏）；false = 不动原版。
        /// </param>
        /// <returns>挂载结果。</returns>
        public static Result Attach(
            ScrollRect scroll,
            Transform parent,
            string barName,
            float width,
            float inset,
            bool alwaysVisible,
            bool trackClick,
            bool replaceExisting)
        {
            var result = new Result();
            if (scroll == null)
                return result;

            Scrollbar current = scroll.verticalScrollbar ?? scroll.horizontalScrollbar;
            if (current != null)
            {
                if (current.name == barName)
                {
                    result.AlreadyOurs = true;      // 本功能挂过了（被销毁时 Unity 的 null 语义会让这里重新挂）
                    result.Bar = current;
                    result.Vertical = scroll.vertical || (!scroll.vertical && !scroll.horizontal);
                    // 已挂过也重写可见性：常驻/自动隐藏是热改配置，重新调一次 Attach 就能生效，
                    // 不必等场景重载或条被销毁后重挂。
                    ApplyVisibility(scroll, result.Vertical, alwaysVisible);
                    return result;
                }
                if (!replaceExisting)
                    return result;                  // 原版自带的滚动条：不动
                result.Replaced = current;          // replaceExisting：先摘掉，挂完由调用方隐藏
                scroll.verticalScrollbar = null;
                scroll.horizontalScrollbar = null;
            }

            result.AxisForced = !scroll.vertical && !scroll.horizontal;
            bool vertical = result.Vertical = scroll.vertical || result.AxisForced;

            float w = Mathf.Clamp(width, 1f, 40f);
            float pad = Mathf.Clamp(inset, 0f, 60f);
            Transform host = parent != null ? parent : (scroll.viewport != null ? scroll.viewport : scroll.transform);

            GameObject go = new GameObject(barName, typeof(RectTransform));
            RectTransform rt = (RectTransform)go.transform;
            rt.SetParent(host, false);
            rt.localScale = Vector3.one;
            if (vertical)
            {
                rt.anchorMin = new Vector2(1f, 0f);
                rt.anchorMax = new Vector2(1f, 1f);
                rt.pivot = new Vector2(1f, 0.5f);
                rt.sizeDelta = new Vector2(w, 0f);
                rt.anchoredPosition = new Vector2(-pad, 0f);
            }
            else
            {
                rt.anchorMin = new Vector2(0f, 0f);
                rt.anchorMax = new Vector2(1f, 0f);
                rt.pivot = new Vector2(0.5f, 0f);
                rt.sizeDelta = new Vector2(0f, w);
                rt.anchoredPosition = new Vector2(0f, pad);
            }

            Scrollbar bar = SetupBarOn(go, vertical, trackClick);

            if (vertical)
            {
                scroll.verticalScrollbar = bar;
                scroll.verticalScrollbarSpacing = 2f;
            }
            else
            {
                scroll.horizontalScrollbar = bar;
                scroll.horizontalScrollbarSpacing = 2f;
            }
            ApplyVisibility(scroll, vertical, alwaysVisible);

            result.Attached = true;
            result.Bar = bar;
            return result;
        }

        /// <summary>
        /// 在已摆好 RectTransform 的节点上装出条体（轨道 Image + 手柄 + Scrollbar），
        /// 供非 ScrollRect 的场景复用（例如时间盘的槽位滑块）。
        /// </summary>
        /// <param name="go">已带 RectTransform 的节点（尺寸/锚点由调用方决定）。</param>
        /// <param name="vertical">true = 竖条，false = 横条。</param>
        /// <param name="trackClick">轨道是否吃点击。</param>
        /// <returns>装好的滚动条组件。</returns>
        public static Scrollbar SetupBarOn(GameObject go, bool vertical, bool trackClick)
        {
            Image track = Util.GetOrAddComponent<Image>(go);
            track.color = new Color(1f, 1f, 1f, TrackAlpha);
            track.raycastTarget = trackClick;

            GameObject handleHost = new GameObject("Handle", typeof(RectTransform));
            RectTransform hrt = (RectTransform)handleHost.transform;
            hrt.SetParent(go.transform, false);
            hrt.localScale = Vector3.one;
            hrt.anchorMin = Vector2.zero;
            hrt.anchorMax = Vector2.one;
            hrt.offsetMin = new Vector2(1f, 1f);
            hrt.offsetMax = new Vector2(-1f, -1f);
            Image hi = Util.GetOrAddComponent<Image>(handleHost);
            hi.color = new Color(1f, 1f, 1f, HandleAlpha);
            hi.raycastTarget = true;                 // 手柄始终可拖

            Scrollbar bar = Util.GetOrAddComponent<Scrollbar>(go);
            bar.handleRect = hrt;
            bar.targetGraphic = hi;
            bar.direction = vertical ? Scrollbar.Direction.BottomToTop : Scrollbar.Direction.LeftToRight;
            bar.navigation = new Navigation { mode = Navigation.Mode.None };
            return bar;
        }

        /// <summary>
        /// 把「常驻 / 内容超出才出现」写到 ScrollRect 上；重复调用安全，用于热改配置生效。
        /// </summary>
        /// <param name="scroll">目标滚动区。</param>
        /// <param name="vertical">true = 竖条，false = 横条。</param>
        /// <param name="alwaysVisible">true = Permanent；false = AutoHide（uGUI 每帧在
        /// <c>ScrollRect.LateUpdate</c> 里按是否可滚动切换条的 active）。</param>
        private static void ApplyVisibility(ScrollRect scroll, bool vertical, bool alwaysVisible)
        {
            ScrollRect.ScrollbarVisibility visibility = alwaysVisible
                ? ScrollRect.ScrollbarVisibility.Permanent
                : ScrollRect.ScrollbarVisibility.AutoHide;
            if (vertical)
                scroll.verticalScrollbarVisibility = visibility;
            else
                scroll.horizontalScrollbarVisibility = visibility;
        }

        private const float TrackAlpha = 0.10f;
        private const float HandleAlpha = 0.45f;
    }
}
