using Protocol;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 发信机公开频道记录点：SendDeviceChatMessage 无本地拒绝分支
    /// （0.2.0 VoiceManager.cs:56174 直接 SendChatPacket(EChatType.DeviceChat, …)），Postfix 即实际发出。
    /// </summary>
    /// <remarks>
    /// 发信机历史独立成池，不与全局聊天混用。
    /// </remarks>
    [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.SendDeviceChatMessage))]
    internal static class ChatHistoryRecordInterphoneOpenPatch
    {
        private static void Postfix(string message)
        {
            if (!Engine.Enabled<ChatHistoryFeature>())
                return;
            ChatHistoryStore.Record(ChatHistoryChannel.InterphoneOpen, message);
        }
    }

    /// <summary>
    /// 秘密频道记录点：SendChatPacket(EChatType.SecretChat, …) 是统一出口
    /// （0.2.0 VoiceManager.cs:56179，SendRadioMessage 自 :56226 进入），按 type 过滤即只记真要发的密聊。
    /// </summary>
    /// <remarks>
    /// 0.2.0 删除了 SendSecretChatMessage 与 IsSecretChatReady，秘密通话也改走 SendChatPacket；
    /// 空消息在原方法内被丢弃，而 <see cref="ChatHistoryStore.Record"/> 本身忽略空串，故无副作用。
    /// </remarks>
    [HarmonyPatch(typeof(VoiceManager), "SendChatPacket")]
    internal static class ChatHistoryRecordRadioPatch
    {
        private static void Prefix(EChatType type, out bool __state)
        {
            __state = Engine.Enabled<ChatHistoryFeature>() && type == EChatType.SecretChat;
        }

        private static void Postfix(string message, bool __state)
        {
            if (!__state)
                return;
            ChatHistoryStore.Record(ChatHistoryChannel.InterphoneSecret, message);
        }
    }
}
