using Protocol;
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.ChatHistory
{
    /// <summary>
    /// 打字机公开频道记录点：SendDeviceChatMessage 无本地拒绝分支（0.1.18c VoiceManager.cs:1286
    /// 直接 SendChatPacket），Postfix 即实际发出。
    /// </summary>
    /// <remarks>
    /// 打字机历史独立成池，不与全局聊天混用。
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
    /// 打字机秘密频道记录点：SendSecretChatMessage 冷却未就绪时静默拒绝不发包
    /// （0.1.18c VoiceManager.cs:1293-1297），故 Prefix 存 IsSecretChatReady 快照、
    /// Postfix 仅在就绪时记录，避免把被拒消息写进历史。
    /// </summary>
    /// <remarks>
    /// IsSecretChatReady 为公开属性
    /// （0.1.18c VoiceManager.cs，UI_ChatDevicePopup.cs:278 亦调用）。
    /// </remarks>
    /// <summary>
    /// 打字机秘密频道记录点（0.2.0）：SendChatPacket(EChatType.SecretChat, …) 是统一出口，
    /// 原版冷却/预算拒绝发生在它内部，这里按 type 过滤即只记真要发的密聊。
    /// </summary>
    [HarmonyPatch(typeof(VoiceManager), "SendChatPacket")]
    internal static class ChatHistoryRecordInterphoneSecretPatch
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
    }}
