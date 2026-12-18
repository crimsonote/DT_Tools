// 作用：声明会议/调查阶段平板两项优化功能、配置项与启用状态；不实现补丁与运行时逻辑。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// 游戏内几处列表的客户端体验优化，**合成一个配置段**：
    ///
    /// ① **滚动条**：给列表挂可拖拽滚动条。游戏自己从不用 <c>UnityEngine.UI.Scrollbar</c>，
    ///    列表只靠 <c>ScrollRect</c> 的拖拽/滚轮，长列表翻页很累 ⇒ 自己拼一根条挂上。
    ///    默认贴边（<c>BarOffset = 0</c>）、可点轨道翻页（<c>BarTrackClickPages</c>）。
    ///
    ///    挂了四处，各自的依据（行号均为 0.2.0 反编译源码）：
    ///    - 平板「照片」列表（<c>UI_GameTablet._photoScroll</c>，:65494，GetObject(80) :66635）——
    ///      0.2.0 相册是动态网格，张数多时会很长。
    ///    - 平板「线索」列表（<c>UI_GameTablet.ClueSrollRect</c>，公开属性 :66099）——会议与调查
    ///      共用同一块 UI，两个阶段默认都开「线索」页 ⇒ 挂两个点（Init :66702 与 Section setter）
    ///      才能两阶段都生效。
    ///    - 横向时间盘（<c>UI_TimelineBar</c>，:113947）——不是 ScrollRect 的手绘控件（840×84、槽位 120px、
    ///      一屏 7 格）。条做成「**视图滑块**」：贴在盘面下缘内侧，拖动/点轨道只写私有
    ///      <c>_scroll</c>（:114313）以移动视图，**不改选中/焦点**；期间让原版
    ///      <c>ScrollToSelected</c>（:115199）让位，等用户点选槽位后再交还原版回中。
    ///      覆盖三处同控件：平板「何时」盘（UI_GameTablet :70830）、讲台大屏盘（UI_TrialScreenPopup :78058）、
    ///      案情时间轴（UI_GameScene :105001）。教程的 <c>UI_TutorialTimelineBar</c>（:119742）是独立实现，不覆盖。
    ///    - 讲台大屏（<c>UI_TrialScreenPopup</c>，:77571）——学级裁判里站在讲台操作大屏时打开的弹窗，
    ///      线索 <c>_clueScroll</c>（:77804）与照片 <c>_photoScroll</c>（:77802）两份列表原版都没有可见滚动条，
    ///      线索一多只能靠滚轮/拖拽翻。挂点用 Init（:77914）与 SetSection（:78475），切页签时补挂。
    ///    - 发信机聊天栏（<c>UI_ChatDevicePopup._scroll</c> :60888）——公共频道与秘密频道在 0.2.0
    ///      已拆开：发信机只剩公开频道（<c>Open(ChatDevice, bool readOnly)</c> :60928），
    ///      秘密通话走黑幕无线电 <c>UI_MastermindRadio</c>（另一套 UI，无此滚动列表）。
    ///      最多 100 行（MAX_ROWS :60867）。
    ///    - 设备线索预览面板（<c>UI_DeviceCluePanel</c>，:103548；常驻显示用独立键 <c>CluePreviewAlwaysVisible</c>，
    ///      默认自动隐藏——该面板通常只有一两条线索）——扫描设备时右下角滑出的线索卡片列表，
    ///      原版只有「以固定 140px/s 自动滑到底」（<c>Play</c> :103783 的 <c>DOAnchorPosY</c>，SCROLL_SPEED :103566），
    ///      滑完既不能拖也不能滚轮回看；这里补 ScrollRect + 滚动条，并在用户一动鼠标时停掉那个补间。
    ///      面板原版 <c>blocksRaycasts=false</c>（:103580），可见期间临时打开以接收滚轮/拖动，隐藏即恢复。
    ///    - 设置→举报页玩家列表（<c>UI_Setting_Report.Refresh</c> → GetObject(1) 的父级 ScrollRect）——
    ///      那根 ScrollRect 在 prefab 里是禁用状态，自带的 Scrollbar 透明却吃点击，
    ///      所以先打开 enabled，再用 <c>replaceExisting</c> 换成可见的条并藏掉原版那根。
    ///
    ///    **没做**：平板聊天列表（0.2.0 已删除该页）与大厅/局内直聊（0.2.0 起直聊改为
    ///    UI_TrialChat 的自绘浮层，其列表是代码新建的 ScrollRect，行数上限 100，无固定栏位概念）。
    ///
    /// ② **「提交线索」二次确认**：0.1.x 是卡片上的 PropositionButton 一点就提交且不可撤回；
    ///    0.2.0 把提交按钮移到平板（<c>UI_GameTablet.OnClickClueSubmit</c> :70500）与庭审屏
    ///    （<c>UI_TrialScreenPopup.SubmitFocusedClue</c> :79522），卡片本身不再带提交按钮
    ///    ⇒ 拦这两个点击方法，先弹确认栏，确认后原样重放，视觉与行为都与原版一致。
    /// </summary>
    /// <remarks>
    /// 纯客户端（FeatureSide.Client）：只改自己屏幕上的 UI，不影响别人，也不需要房主装。
    /// ② 的判据统一由原版 <c>UI_ClueSubItem.CanSubmitProposition</c>（0.2.0 :125055）与调用点自己维护的
    /// <c>_clueSubmitEnabled</c>/<c>_focusClue</c> 决定，本模块不重复推断「现在能不能提交」。
    /// ⚠️ 确认栏是模态：打开期间必须跳过平板原版的「点空白取消选中线索」（<c>UpdateClueDeselect</c>，:68596），
    /// 否则按下「确认」的那一帧选中态被清空，重放的原版提交入口会静默返回、什么也不发（2026-11 实机 bug）。
    /// 兜底：原版入口没真的发包时，按确认时克隆的命题直接调 <c>TrySubmitProposition</c> 补发一次。
    /// 两个列表在会议与调查里是同一个 UI_GameTablet 的同一块，因此滚动条挂 Init 与 Section setter 两个点。
    /// </remarks>
    [PatchFeature(
        "客户端体验优化：① 给平板照片/线索列表、讲台大屏（学级裁判操作大屏时的线索/照片列表）、发信机聊天栏（公开频道）、设置→举报页玩家列表、设备线索预览面板挂可拖拽滚动条，并给横向时间盘（平板「何时」盘 / 讲台大屏盘 / 案情时间轴）加视图滑块（拖条只移动视图，不改选中时间）（贴边；举报页的滚动区在游戏内本是禁用状态，挂条时会一并打开；线索预览面板同时支持滚轮/拖动回看）；② 点「提交线索」先弹二次确认栏（平板内嵌一张原版线索卡片，庭审屏只显示标题；确认后才提交）。两项可分别开关（客户端，自己装生效）。",
        defaultEnabled: false,
        side: FeatureSide.Client,
        Tags = FeatureTag.UiTablet | FeatureTag.UiPopup | FeatureTag.UiChat,
        Author = "crimsonote")]
    public sealed class TabletQolFeature
    {
        // ── ① 滚动条 ──────────────────────────────────────────────────
        [Config("① 滚动条：给游戏内列表加可拖拽滚动条。")]
        public static bool Scrollbar = true;

        [Config("① 滚动条：给平板「照片」列表挂（0.2.0 相册是动态网格，照片多时列表很长）。")]
        public static bool ScrollbarPhoto = true;

        [Config("① 滚动条：给平板「线索」列表挂。")]
        public static bool ScrollbarClue = true;

        [Config("① 滚动条：给发信机聊天栏挂（0.2.0 起发信机只有公开频道，秘密通话是黑幕无线电的独立 UI）。")]
        public static bool ScrollbarChatDevice = true;

        [Config("① 滚动条：给设置→举报页的玩家列表挂（原版这个滚动区在游戏内是禁用状态，人多时列表被裁掉、看不全；挂条时会一并打开它）。")]
        public static bool ScrollbarReport = true;

        [Config("① 滚动条：给讲台大屏挂（学级裁判里站在讲台操作大屏时打开的弹窗：线索列表与照片列表各一根）。")]
        public static bool ScrollbarTrialScreen = true;

        [Config("① 滚动条：给横向时间盘加视图滑块（平板「何时」盘、讲台大屏盘、案情时间轴；贴在盘面下缘内侧。拖条/点轨道只移动视图，不会顺带切换选中的时间——拖到想看的位置后再点那一格来聚焦）。教程里的时间盘不覆盖。")]
        public static bool ScrollbarTimeDial = true;

        [Config("① 滚动条：给设备线索预览面板挂（扫描设备时右下角滑出的线索卡片列表）。原版只会以固定速度自动滑到底，挂上后可滚轮/拖动向上回看；一动鼠标即停掉自动滑动。")]
        public static bool ScrollbarCluePreview = true;

        [Config("① 滚动条：宽度（像素）。", Min = 4, Max = 40)]
        public static int BarWidth = 10;

        [Config("① 滚动条：与列表边缘的距离（像素，0 = 贴边）。", Min = 0, Max = 60)]
        public static int BarOffset = 0;

        [Config("① 滚动条：常驻显示（平板、发信机、举报页共用；设备线索预览面板用下面独立的「预览面板常驻」键）。关闭 = 只在列表内容超出可视范围时出现。")]
        public static bool BarAlwaysVisible = true;

        [Config("① 滚动条：轨道吃点击（true = 轨道拦截点击；false = 轨道不抢底下按钮的点击，只留手柄可拖）。Unity 原生 Scrollbar 不支持「点轨道翻页」，这里只是轨道是否拦射线。")]
        public static bool BarTrackClickPages = true;

        [Config("① 滚动条：设备线索预览面板的条常驻显示。关闭 = 卡片超出可视范围时才出现（该面板通常只有一两条线索，不需要条时更干净；平板/发信机/举报页仍跟随上面的「常驻显示」）。")]
        public static bool CluePreviewAlwaysVisible = false;

        [Config("① 滚动条：设备线索预览面板的滚轮速度（滚一格内容移动的像素）。", Min = 5, Max = 200)]
        public static int CluePreviewWheelSpeed = 40;

        // ── ② 提交线索二次确认 ────────────────────────────────────────
        [Config("② 二次确认：点「提交线索」先弹确认栏（提交不可撤回）。")]
        public static bool ConfirmSubmit = true;

        [Config("② 二次确认：确认栏里内嵌一张原版线索卡片（显示该线索的谁/在哪/何时与正文；庭审屏的提交入口拿不到完整线索对象，不内嵌）。")]
        public static bool ConfirmShowCard = true;

        [Config("② 二次确认：遮罩不透明度（0–1）。", Min = 0f, Max = 1f)]
        public static float DimAlpha = 0.45f;

        [Config("② 二次确认：确认栏面板底色（HTML 颜色）。默认 #22303F = 从游戏内平板线索卡片上取到的同一支蓝。")]
        public static string PanelColorHex = "#22303F";

        [Config("② 二次确认：确认栏面板的不透明度（0–1，1 = 完全不透明）。", Min = 0f, Max = 1f)]
        public static float PanelAlpha = 0.86f;

        [Config("② 二次确认：两个按钮的不透明度（0–1，1 = 纯白实心）。", Min = 0.2f, Max = 1f)]
        public static float ButtonAlpha = 0.85f;

        /// <summary>
        /// 热关闭：确认栏、线索预览面板的滚动区、讲台大屏的两根条、时间盘的槽位滑块都是运行期自建对象，随功能关闭一并清理（AGENTS.md §8）。
        /// </summary>
        private static void OnDisabled()
        {
            TabletQolConfirm.Hide();
            TabletQolCluePreview.DisableAll();
            TabletQolTrialScreen.DetachAll();
            TabletQolTimeDial.DetachAll();
        }
    }
}
