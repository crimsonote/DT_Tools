using DT_Tools.Core;
using HarmonyLib;
using TMPro;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 挂载点一：屏幕聊天条 UI_TrialChat.Init。
    /// </summary>
    /// <remarks>
    /// 0.2.0 删除了 UI_DirectChat（大厅/对局共用的直聊条），直聊 UI 合并进
    /// <c>UI_TrialChat</c>（0.2.0 UI_TrialChat.cs:97624）：由 UI_GameScene（:104871）与
    /// UI_TrialEvent（:99177）各自取到并调用 <c>Setup</c>（:97842 → Init :97805）。
    /// 输入框是私有字段 <c>_input</c>（:97686），由 BuildInput 里的
    /// <c>GetInputField(0)</c>（InputFields.DirectChatField，:97926）取到，发送走
    /// <c>Managers.Voice.SendChatMessage</c>（:98156，EChatType.NormalChat）。
    /// 按 AGENTS.md §10 反射定位私有字段。
    /// </remarks>
    [HarmonyPatch(typeof(UI_TrialChat), nameof(UI_TrialChat.Init))]
    internal static class ChatHistoryMountTrialChatPatch
    {
        private static void Postfix(UI_TrialChat __instance)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            var input = Traverse.Create(__instance).Field<TMP_InputField>("_input").Value;   // 0.2.0 UI_TrialChat.cs:97686
            if (input == null)
                return;
            Util.GetOrAddComponent<ChatHistoryNavigator>(input.gameObject)
                .Bind(input, ChatHistorySource.ChatBar);
        }
    }

    /// <summary>
    /// 挂载点二：发信机（对讲机）公开频道输入框，UI_ChatDevicePopup.Init。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的发信机只剩公开频道：<c>Open(ChatDevice, bool readOnly)</c>（:60925）不再有
    /// isSecret 参数，<c>C_INTERACT_CHATDEVICE</c> 也不再带 IsSecret，秘密频道已独立成
    /// <c>UI_MastermindRadio</c>（另见挂载点三）。故此处频道恒为公开，不再随打开模式切换。
    /// 输入框 <c>_input</c> 为私有字段（:60878），Init 中写死 characterLimit=100（:60915）。
    /// </remarks>
    [HarmonyPatch(typeof(UI_ChatDevicePopup), nameof(UI_ChatDevicePopup.Init))]
    internal static class ChatHistoryMountInterphonePatch
    {
        private static void Postfix(UI_ChatDevicePopup __instance)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            var input = Traverse.Create(__instance).Field<TMP_InputField>("_input").Value;   // 0.2.0 UI_ChatDevicePopup.cs:60878
            if (input == null)
                return;
            var navigator = Util.GetOrAddComponent<ChatHistoryNavigator>(input.gameObject);
            navigator.Bind(input, ChatHistorySource.Interphone);
            navigator.Channel = ChatHistoryChannel.InterphoneOpen;
        }
    }

    /// <summary>
    /// 挂载点三：黑幕无线电（秘密频道）输入框，UI_MastermindRadio.Init。
    /// </summary>
    /// <remarks>
    /// 0.2.0 把秘密通话从发信机里拆成独立的 <c>UI_MastermindRadio</c>（:112286，MonoBehaviour），
    /// 由 UI_GameScene 在 Init 里 AddComponent 并调 <c>Init(clock)</c>（:105012 / :105013），
    /// 发送走 <c>Managers.Voice.SendRadioMessage</c>（:112783，EChatType.SecretChat）。
    /// 输入框 <c>_input</c> 私有（:112465），在 BuildInput 中新建并写死 characterLimit=100（:112627）。
    /// </remarks>
    [HarmonyPatch(typeof(UI_MastermindRadio), nameof(UI_MastermindRadio.Init))]
    internal static class ChatHistoryMountRadioPatch
    {
        private static void Postfix(UI_MastermindRadio __instance)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            var input = Traverse.Create(__instance).Field<TMP_InputField>("_input").Value;   // 0.2.0 UI_MastermindRadio.cs:112465
            if (input == null)
                return;
            var navigator = Util.GetOrAddComponent<ChatHistoryNavigator>(input.gameObject);
            navigator.Bind(input, ChatHistorySource.Radio);
            navigator.Channel = ChatHistoryChannel.InterphoneSecret;
        }
    }
}
