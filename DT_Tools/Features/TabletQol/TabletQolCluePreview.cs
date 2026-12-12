using System.Collections.Generic;
using DG.Tweening;
using DT_Tools.Core;
using DT_Tools.Game;
using HarmonyLib;
using UnityEngine;
using UnityEngine.UI;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ① 滚动条：把设备线索预览面板从「只会自动滑到底」包成真正的滚动区。
    /// </summary>
    /// <remarks>
    /// 面板是 <c>UI_DeviceCluePanel</c>（0.2.0 Assembly-CSharp.decompiled.cs:103548）：扫描设备时
    /// 右下角滑出，逐张列出该设备的线索卡片，卡片按 112px 步进竖排
    /// （CARD_STEP :103565 / CARD_HEIGHT :103564）。
    /// 原版只有「自动滑到底」：<c>Play</c>（:103783）在内容超高时用
    /// <c>_content.DOAnchorPosY(num, num/140f)</c> 以固定 140px/s（SCROLL_SPEED :103566）滑到最底，
    /// 之后既没有 ScrollRect 也没有滚动条，滚轮/拖拽都无效，想回看上面的线索只能等它再切一次。
    ///
    /// 结构由 <c>Init</c>（:103608）自建：根 → Header / Body（Image _box，原版 raycastTarget=false）
    /// → Viewport（RectMask2D）→ Content。私有字段 <c>_group</c>（:103580）、<c>_body</c>（:103586）、
    /// <c>_content</c>（:103590）按名反射定位。Content 原版高度恒为 0，必须按卡片数补齐，
    /// 否则 ScrollRect 算出的可滚动范围是 0。
    /// </remarks>
    internal static class TabletQolCluePreview
    {
        private const string BarName = "DT_CluePreviewScrollbar";

        // 原版卡片步进与卡高（0.2.0 UI_DeviceCluePanel.cs:103565 / :103564）
        private const float CardStep = 112f;

        private const float CardHeight = 104f;

        /// <summary>
        /// 在面板 Init 之后建滚动区：Body 上挂 ScrollRect，打开面板背景的射线，再挂滚动条。
        /// </summary>
        /// <param name="panel">线索预览面板实例。</param>
        public static void Setup(UI_DeviceCluePanel panel)
        {
            if (panel == null)
                return;

            GameObject body = Traverse.Create(panel).Field<GameObject>("_body").Value;             // 0.2.0 :103586
            CanvasGroup group = Traverse.Create(panel).Field<CanvasGroup>("_group").Value;         // 0.2.0 :103580
            RectTransform content = Traverse.Create(panel).Field<RectTransform>("_content").Value; // 0.2.0 :103590
            if (body == null || group == null || content == null)
                return;

            var viewport = body.transform.Find("Viewport") as RectTransform;
            if (viewport == null)
                return;

            ScrollRect scroll = body.GetComponent<ScrollRect>();
            if (scroll == null)
            {
                scroll = body.AddComponent<ScrollRect>();
                scroll.horizontal = false;
                scroll.vertical = true;
                scroll.movementType = ScrollRect.MovementType.Clamped;
                scroll.inertia = false;
                scroll.scrollSensitivity = Mathf.Clamp(TabletQolFeature.CluePreviewWheelSpeed, 5, 200);
                scroll.viewport = viewport;
                scroll.content = content;

                // 面板背景原本不吃射线（CanvasGroup 也整体关着）：打开它当滚轮/拖动的捕获面，
                // 事件会从命中的 Graphic 冒泡到 Body 上的 ScrollRect。
                Image box = body.GetComponent<Image>();
                if (box != null)
                    box.raycastTarget = true;
            }

            var result = ScrollbarFactory.Attach(
                scroll,
                body.transform,          // 挂在 Body：不在 Viewport 的 RectMask2D 里，落在面板右侧留白处
                BarName,
                TabletQolFeature.BarWidth,
                TabletQolFeature.BarOffset,
                TabletQolFeature.CluePreviewAlwaysVisible,     // 面板通常只有一两条线索：默认自动隐藏，不跟段内共用键
                TabletQolFeature.BarTrackClickPages,
                replaceExisting: false);

            Canvas canvas = group.GetComponentInParent<Canvas>();
            TabletQolCluePreviewHost host = panel.GetComponent<TabletQolCluePreviewHost>();
            if (host == null)
                host = panel.gameObject.AddComponent<TabletQolCluePreviewHost>();
            host.Bind(group, (RectTransform)panel.transform, content, scroll, result.Attached ? result.Bar : null, canvas);

            if (result.Attached)
            {
                Log.Info<TabletQolFeature>(
                    $"设备线索预览面板已挂滚动条（右侧竖条，宽 {Mathf.Clamp(TabletQolFeature.BarWidth, 4, 40)}px，" +
                    $"内缩 {Mathf.Clamp(TabletQolFeature.BarOffset, 0, 60)}px，" +
                    $"{(TabletQolFeature.CluePreviewAlwaysVisible ? "常驻" : "内容超出时才出现")}）");
            }
        }

        /// <summary>
        /// 每次重建卡片后补齐 Content 高度，让 ScrollRect 拿到真实的可滚动范围。
        /// </summary>
        /// <param name="panel">线索预览面板实例。</param>
        public static void AfterPlay(UI_DeviceCluePanel panel)
        {
            if (panel == null)
                return;

            RectTransform content = Traverse.Create(panel).Field<RectTransform>("_content").Value;               // 0.2.0 :103590
            List<UI_ClueAddSubItem> cards = Traverse.Create(panel).Field<List<UI_ClueAddSubItem>>("_cards").Value;
            if (content == null || cards == null)
                return;

            int count = cards.Count;
            float height = count > 0 ? (count - 1) * CardStep + CardHeight : 0f;
            // 横向是 stretch（sizeDelta.x 保持 0），纵向用 fixed 高度
            content.sizeDelta = new Vector2(content.sizeDelta.x, height);
        }

        /// <summary>
        /// 热关闭：摘掉所有实例上本功能加的滚动区与滚动条。
        /// </summary>
        public static void DisableAll()
        {
            foreach (var host in UnityEngine.Object.FindObjectsByType<TabletQolCluePreviewHost>(UnityEngine.FindObjectsSortMode.None))
                UnityEngine.Object.Destroy(host);
        }
    }

    /// <summary>
    /// 线索预览面板的滚动宿主：面板可见时开启射线（滚轮/滚动条要能收到事件），
    /// 用户一动鼠标就停掉原版固定速度的自动滑动补间。
    /// </summary>
    /// <remarks>
    /// 为什么必须在用户交互时杀补间：原版 <c>Play</c>（0.2.0 :103783）用
    /// <c>_content.DOAnchorPosY(...)</c> 每帧写 anchoredPosition，会和 ScrollRect 的滚轮/拖动互相覆盖，
    /// 表现为「手动滚一下又被拽回底部」。
    /// 打开 <c>blocksRaycasts</c> 的代价：面板可见时鼠标不再穿透到后面的世界对象——面板本身就是 UI，
    /// 隐藏后立刻恢复为不拦射线。
    /// </remarks>
    internal sealed class TabletQolCluePreviewHost : MonoBehaviour
    {
        private CanvasGroup _group;

        private RectTransform _panelRect;

        private RectTransform _content;

        private ScrollRect _scroll;

        private Scrollbar _bar;

        private Camera _camera;

        /// <summary>
        /// 绑定面板组件与引用。
        /// </summary>
        /// <param name="group">面板的 CanvasGroup（原版恒 blocksRaycasts=false）。</param>
        /// <param name="panelRect">面板根 RectTransform，用于判定鼠标是否落在面板上。</param>
        /// <param name="content">卡片容器。</param>
        /// <param name="scroll">本功能加的滚动区。</param>
        /// <param name="bar">本功能加的滚动条；未挂上时为 null。</param>
        /// <param name="canvas">面板所在画布，用于换算鼠标坐标。</param>
        public void Bind(CanvasGroup group, RectTransform panelRect, RectTransform content, ScrollRect scroll, Scrollbar bar, Canvas canvas)
        {
            _group = group;
            _panelRect = panelRect;
            _content = content;
            _scroll = scroll;
            _bar = bar;
            _camera = canvas != null && canvas.renderMode != RenderMode.ScreenSpaceOverlay ? canvas.worldCamera : null;
        }

        private void LateUpdate()
        {
            if (_group == null)
                return;

            bool visible = _group.alpha > 0.01f;
            if (_group.blocksRaycasts != visible)
                _group.blocksRaycasts = visible;
            if (!visible || _content == null || _panelRect == null)
                return;

            // 常驻/自动隐藏是热改配置：面板可见期间每帧对齐一次（Setter 内部判等，值没变时零开销），
            // 这样在 WebUI 改完立刻看得到，不用等下一次 Play 重建卡片。
            if (_scroll != null)
                _scroll.verticalScrollbarVisibility = TabletQolFeature.CluePreviewAlwaysVisible
                    ? ScrollRect.ScrollbarVisibility.Permanent
                    : ScrollRect.ScrollbarVisibility.AutoHide;

            // 只有鼠标落在面板上才算「用户要自己滚」，否则会误杀别的界面里的补间
            if (Input.mouseScrollDelta.y == 0f && !Input.GetMouseButtonDown(0))
                return;
            if (!RectTransformUtility.RectangleContainsScreenPoint(_panelRect, Input.mousePosition, _camera))
                return;

            DOTween.Kill(_content);
        }

        private void OnDestroy()
        {
            if (_bar != null)
                Destroy(_bar.gameObject);
            if (_scroll != null)
                Destroy(_scroll);
            if (_group != null)
                _group.blocksRaycasts = false;    // 恢复原版：面板不拦射线
        }
    }
}
