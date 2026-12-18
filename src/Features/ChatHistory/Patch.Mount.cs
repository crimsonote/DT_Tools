// 作用：为聊天历史导航挂载补丁拦截；不负责配置声明与状态存储。
using DT_Tools.Core;
using HarmonyLib;
using TMPro;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 挂载点一：屏幕聊天条与庭审聊天的 UI_TrialChat.Init。
    /// </summary>
    /// <remarks>
    /// 0.2.3 的 UI_TrialChat 同时服务大厅/对局聊天条与庭审聊天（0.2.3 UI_TrialChat.cs:194）：
    /// 由 UI_GameScene 与 UI_TrialEvent 各自取到并调用 Setup（→ Init）。
    /// 输入框是私有字段 _input（:72），由 BuildInput 里的 GetInputField(0)（:356）取到，
    /// 发送走 Managers.Voice.SendChatMessage（:544，EChatType.NormalChat）。
    /// Init 返回 bool，false 时 UI 未初始化成功，不挂载。
    /// 按 AGENTS.md §10 反射定位私有字段。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialChat), nameof(UI_TrialChat.Init))]
    internal static class ChatHistoryMountTrialChatPatch
    {
        private static void Postfix(UI_TrialChat __instance, bool __result)
        {
            if (!__result || !Engine.Enabled<ChatHistoryFeature>())
                return;
            var input = Traverse.Create(__instance).Field<TMP_InputField>("_input").Value;   // 0.2.3 UI_TrialChat.cs:72
            if (input == null)
                return;
            // 庭审实例挂在 UI_TrialEvent 下，大厅/对局实例挂在 UI_GameScene 下，按层级还原两个配置项。
            var source = __instance.GetComponentInParent<UI_TrialEvent>() != null
                ? ChatHistorySource.Tablet
                : ChatHistorySource.ChatBar;
            Util.GetOrAddComponent<ChatHistoryNavigator>(input.gameObject).Bind(input, source);
        }
    }

    /// <summary>
    /// 挂载点二：发信机（对讲机）公开频道输入框，UI_ChatDevicePopup.Init。
    /// </summary>
    /// <remarks>
    /// 0.2.3 的发信机只剩公开频道：<c>Open(ChatDevice, bool readOnly)</c>（:86）不再有
    /// isSecret 参数，秘密频道已独立成 <c>UI_MastermindRadio</c>（另见挂载点三）。
    /// 故此处频道恒为公开，不再随打开模式切换。输入框 <c>_input</c> 为私有字段（:36）。
    /// </remarks>
    [HarmonyPatch(typeof(UI_ChatDevicePopup), nameof(UI_ChatDevicePopup.Init))]
    internal static class ChatHistoryMountInterphonePatch
    {
        private static void Postfix(UI_ChatDevicePopup __instance, bool __result)
        {
            if (!__result || !Engine.Enabled<ChatHistoryFeature>())
                return;
            var input = Traverse.Create(__instance).Field<TMP_InputField>("_input").Value;   // 0.2.3 UI_ChatDevicePopup.cs:36
            if (input == null)
                return;
            var navigator = Util.GetOrAddComponent<ChatHistoryNavigator>(input.gameObject);
            navigator.Bind(input, ChatHistorySource.Interphone);
            navigator.Channel = ChatHistoryChannel.InterphoneOpen;
        }
    }

    [HarmonyPatch(typeof(UI_ChatDevicePopup), nameof(UI_ChatDevicePopup.Open))]
    internal static class ChatHistoryInterphoneChannelPatch
    {
        private static void Postfix(UI_ChatDevicePopup __instance)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            var input = Traverse.Create(__instance).Field<TMP_InputField>("_input").Value;
            var navigator = input == null ? null : input.GetComponent<ChatHistoryNavigator>();
            if (navigator != null)
                navigator.Channel = ChatHistoryChannel.InterphoneOpen;
        }
    }

    /// <summary>
    /// 挂载点三：黑幕无线电（秘密频道）输入框，UI_MastermindRadio.Init。
    /// </summary>
    /// <remarks>
    /// 0.2.3 的秘密通话是独立的 <c>UI_MastermindRadio</c>（:242，MonoBehaviour），
    /// 发送走 <c>Managers.Voice.SendRadioMessage</c>（:504，EChatType.SecretChat）。
    /// 输入框 <c>_input</c> 私有（:186），在 BuildInput 中新建并写死 characterLimit=100（:348）。
    /// </remarks>
    [HarmonyPatch(typeof(UI_MastermindRadio), nameof(UI_MastermindRadio.Init))]
    internal static class ChatHistoryMountRadioPatch
    {
        private static void Postfix(UI_MastermindRadio __instance)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            var input = Traverse.Create(__instance).Field<TMP_InputField>("_input").Value;   // 0.2.3 UI_MastermindRadio.cs:186
            if (input == null)
                return;
            var navigator = Util.GetOrAddComponent<ChatHistoryNavigator>(input.gameObject);
            navigator.Bind(input, ChatHistorySource.Radio);
            navigator.Channel = ChatHistoryChannel.InterphoneSecret;
        }
    }
}
