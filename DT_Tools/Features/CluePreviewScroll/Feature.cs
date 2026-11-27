using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.CluePreviewScroll
{
    /// <summary>
    /// 设备线索预览滚动（客户端）：给设备线索预览面板加可见、可拖拽的垂直滚动条，
    /// 并允许鼠标滚轮/拖动向上回看之前滑过去的线索卡片。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的预览面板是 <c>UI_DeviceCluePanel</c>（0.2.0 Assembly-CSharp.decompiled.cs:103548，
    /// 由 UI_GameScene 在 Init 里 AddComponent + <c>Init()</c>，:105005）：扫描设备时右下角滑出，
    /// 逐张列出该设备的线索卡片，卡片按 112px 步进竖排（CARD_STEP :103565 / CARD_HEIGHT :103564）。
    /// 原版只有「自动滑到底」：<c>Play</c>（:103783）在内容超出可视高度时用
    /// <c>_content.DOAnchorPosY(num, num/140f)</c> 以固定 140px/s（SCROLL_SPEED :103566）滑到最底，
    /// 之后既没有 ScrollRect 也没有滚动条，鼠标滚轮/拖拽都无效，想回看上面的线索只能等它再切一次。
    /// 本功能把它包成真正的滚动区：Content 高度按卡片数补齐，Viewport 上挂 ScrollRect，
    /// 右侧挂自绘滚动条（<see cref="DT_Tools.Game.ScrollbarFactory"/>）。
    /// 原版的自动滑动保留；一旦用户自己滚动/按下鼠标，立即停掉那个补间（否则它每帧覆盖手动滚动）。
    ///
    /// 副作用：面板可见期间会把它的 CanvasGroup 打开射线（原版恒为 false），否则滚轮与滚动条都收不到事件；
    /// 于是鼠标落在面板上时不再穿透到后面的世界对象。面板隐藏后立即恢复不拦射线。
    /// </remarks>
    [PatchFeature(
        "设备线索预览滚动：给设备线索预览面板（扫描设备时右下角滑出的线索卡片列表）加一根可见、可拖拽的垂直滚动条，"
        + "并支持鼠标滚轮/拖动向上回看（用户一动鼠标即停掉原版「固定速度自动滑到底」）。"
        + "关闭即恢复原版：只能看它自动滑到底、无法回看。",
        defaultEnabled: true,
        side: FeatureSide.Client,
        Tags = FeatureTag.UiHud | FeatureTag.GameEvidence,
        Author = "crimsonote")]
    public sealed class CluePreviewScrollFeature
    {
        [Config("滚动条宽度（像素）。", Min = 3, Max = 20)]
        public static int Width = 8;

        [Config("滚动条与面板右缘的距离（像素）。0 = 贴右缘，正好落在面板右侧 8px 留白里、不压卡片。", Min = 0, Max = 20)]
        public static int Inset = 0;

        [Config("滚轮速度：滚一格内容移动的像素。", Min = 5, Max = 200)]
        public static int WheelSpeed = 40;

        [Config("常驻显示。关闭 = 卡片超出可视范围时才出现（推荐）。")]
        public static bool AlwaysVisible = false;

        /// <summary>
        /// 热关闭：摘掉运行期加的滚动区与滚动条，面板恢复原版（AGENTS.md §8）。
        /// </summary>
        private static void OnDisabled() => CluePreviewScrollLogic.DisableAll();
    }
}
