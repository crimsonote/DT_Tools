using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.ChatScrollbar
{
    /// <summary>
    /// 聊天面板滚动条（客户端）：给游戏内聊天面板的滚动区加一根可见、可拖拽的垂直滚动条。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的聊天面板是 <c>UI_TrialChat</c>（0.2.0 Assembly-CSharp.decompiled.cs:97624）：
    /// 它在 <c>BuildLog</c>（:97917）里**运行时自建** ScrollRect（挂在 ChatLog 上，:97943）+
    /// Viewport（RectMask2D）+ Content（ContentSizeFitter），
    /// 字段 <c>_scroll</c>（:97702）、<c>_content</c>（:97704）、<c>_contentMin</c>（:97706），
    /// 新消息由 <c>AddMessage</c>（:98248）追加、<c>ScrollToBottom</c>（:98345）吸底。
    /// 原版只给了滚轮/拖拽，没有可见滚动条（游戏全局不用 UnityEngine.UI.Scrollbar），
    /// 长会话翻页很难 ⇒ 这里在 Init 之后给 <c>_scroll</c> 挂一根自绘条。
    /// 父节点取 <c>_scroll.transform</c>（ChatLog）：它在 RectMask2D 之外、又在面板 CanvasGroup
    /// 之内，既不裁切也会随聊天面板淡入淡出。
    /// </remarks>
    [PatchFeature(
        "聊天面板滚动条：给游戏内聊天面板（对局/庭审聊天条）的滚动区加一根可见、可拖拽的垂直滚动条（贴右缘；默认只在消息超出可视范围时出现）。关闭即恢复原版（只能靠滚轮/拖拽翻页）。",
        defaultEnabled: true,
        side: FeatureSide.Client,
        Tags = FeatureTag.UiChat | FeatureTag.UiHud,
        Author = "crimsonote")]
    public sealed class ChatScrollbarFeature
    {
        [Config("滚动条宽度（像素）。", Min = 3, Max = 24)]
        public static int Width = 8;

        [Config("滚动条与聊天区右缘的距离（像素，0 = 贴边）。", Min = 0, Max = 40)]
        public static int Inset = 2;

        [Config("常驻显示。关闭 = 只在消息超出可视范围时出现（推荐）。")]
        public static bool AlwaysVisible = false;
    }
}
