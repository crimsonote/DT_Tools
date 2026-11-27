using DT_Tools.Core;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 聊天历史导航（客户端）：对局/庭审聊天条、发信机（对讲机）公开频道、黑幕无线电秘密频道
    /// 输入框支持 ↑/↓ 键翻看并回填本机发送过的消息。
    /// </summary>
    /// <remarks>
    /// 0.2.0 游戏把聊天 UI 重构为三个独立输入面（三者互不继承）：
    /// <c>UI_TrialChat</c>（屏幕聊天条，0.2.0 UI_TrialChat.cs:97624）、
    /// <c>UI_ChatDevicePopup</c>（发信机，只保留公开频道，0.2.0 UI_ChatDevicePopup.cs:60852）、
    /// <c>UI_MastermindRadio</c>（黑幕无线电＝秘密频道，0.2.0 UI_MastermindRadio.cs:112286）。
    /// 旧的 UI_DirectChat（大厅/对局聊天条）与平板聊天页在该版本已删除，故不再有对应挂点。
    /// 三个输入面各有子开关；公开频道与秘密频道历史分开，且不与全局聊天混用。
    /// 挂载双保险：Init 补丁在对象初始化时即时挂载，另有常驻兜底挂载器节流扫描补漏
    /// （大厅启动场景的 UI Awake 可能早于补丁挂载，Init 补丁会错过）。热关闭由 OnDisabled
    /// 清理宿主与导航器，热重开由 OnPatched/兜底扫描重新挂载。
    /// </remarks>
    [PatchFeature(
        "聊天历史导航：对局/庭审聊天条、发信机公开频道、黑幕无线电秘密频道输入框支持 ↑/↓ 键翻看并回填本机发送过的消息" +
        "（三个输入面子开关独立；公开与秘密频道历史分开、不与聊天条混用；相邻重复自动跳过；" +
        "输入法组词中不劫持方向键。需先发送过消息，空历史无反应）。关闭即恢复原版。",
        defaultEnabled: false,
        side: FeatureSide.Client,
        Tags = FeatureTag.UiChat | FeatureTag.UiInput,
        Author = "梦初雪")]
    public sealed class ChatHistoryFeature
    {
        [Config("聊天条：对局与庭审的屏幕聊天条（UI_TrialChat）启用 ↑/↓ 历史（全局频道）。")]
        public static bool ChatBar = true;

        [Config("发信机：对讲机（发信机）公开频道输入框启用 ↑/↓ 历史（独立频道，不与聊天条混用）。")]
        public static bool Typewriter = true;

        [Config("黑幕无线电：黑幕无线电（秘密频道）输入框启用 ↑/↓ 历史（独立频道，不与公开频道混用）。")]
        public static bool Radio = true;

        [Config("历史条数上限：每个频道各自保留的最近发送消息条数，浏览从最新往最旧翻。", Min = 10f, Max = 500f)]
        public static int MaxHistory = 50;

        /// <summary>
        /// 启动读档与热重开路径：重建兜底挂载宿主（AGENTS.md §8）。
        /// </summary>
        private static void OnPatched()
        {
            if (Engine.Enabled<ChatHistoryFeature>())
                ChatHistoryMounter.EnsureHost();
        }

        /// <summary>
        /// 热关闭：销毁兜底宿主并移除导航器，输入框恢复原版（AGENTS.md §8）。
        /// </summary>
        private static void OnDisabled()
        {
            ChatHistoryMounter.Shutdown();
        }
    }
}
