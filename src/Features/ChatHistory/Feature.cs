// 作用：声明聊天历史导航功能、配置项与启用状态；不实现补丁与运行时逻辑。
using DT_Tools.Core;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 聊天历史导航（客户端）：对局/庭审聊天条、庭审聊天、发信机公开频道、黑幕无线电秘密频道
    /// 输入框支持 ↑/↓ 键翻看并回填本机发送过的消息。
    /// </summary>
    /// <remarks>
    /// 0.2.3 游戏有三个独立聊天输入面（三者互不继承）：
    /// <c>UI_TrialChat</c>（屏幕聊天条与庭审聊天共用，0.2.3 UI_TrialChat.cs:194）、
    /// <c>UI_ChatDevicePopup</c>（发信机，只保留公开频道，0.2.3 UI_ChatDevicePopup.cs:52）、
    /// <c>UI_MastermindRadio</c>（黑幕无线电＝秘密频道，0.2.3 UI_MastermindRadio.cs:242）。
    /// UI_TrialChat 实例挂在 UI_TrialEvent 下时为庭审聊天，否则为聊天条。
    /// 各输入面有独立子开关；公开频道与秘密频道历史分开，且不与全局聊天混用。
    /// 挂载双保险：Init 补丁在对象初始化时即时挂载，另有常驻兜底挂载器节流扫描补漏
    /// （大厅启动场景的 UI Awake 可能早于补丁挂载，Init 补丁会错过）。热关闭由 OnDisabled
    /// 清理宿主与导航器，热重开由 OnPatched/兜底扫描重新挂载。
    /// </remarks>
    [PatchFeature(
        "聊天历史导航：对局/庭审聊天条、庭审聊天、发信机公开频道、黑幕无线电秘密频道输入框支持 ↑/↓ 键翻看并回填本机发送过的消息" +
        "（各输入面子开关独立；公开与秘密频道历史分开、不与聊天条混用；相邻重复自动跳过；" +
        "输入法组词中不劫持方向键。需先发送过消息，空历史无反应）。关闭即恢复原版。",
        defaultEnabled: false,
        side: FeatureSide.Client,
        Tags = FeatureTag.UiChat | FeatureTag.UiInput,
        Author = "梦初雪")]
    public sealed class ChatHistoryFeature
    {
        [Config("聊天条：对局与庭审的屏幕聊天条（UI_TrialChat）启用 ↑/↓ 历史（全局频道）。")]
        public static bool ChatBar = true;

        [Config("庭审聊天：庭审界面聊天输入框启用 ↑/↓ 历史（全局频道，与聊天条共用历史）。")]
        public static bool Tablet = true;

        [Config("发信机：对讲机（发信机）公开频道输入框启用 ↑/↓ 历史（独立频道，不与聊天条混用）。")]
        public static bool Typewriter = true;

        [Config("黑幕无线电：黑幕无线电（秘密频道）输入框启用 ↑/↓ 历史（独立频道，不与公开频道混用）。")]
        public static bool Radio = true;

        [Config("历史条数上限：每个频道各自保留的最近发送消息条数，浏览从最新往最旧翻。", Min = 10f, Max = 500f)]
        public static int MaxHistory = 50;

        private static void OnPatched()
        {
            if (Engine.Enabled<ChatHistoryFeature>())
                ChatHistoryMounter.EnsureHost();
        }

        private static void OnDisabled()
        {
            ChatHistoryMounter.Shutdown();
        }
    }
}
