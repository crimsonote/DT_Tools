// 作用：为打字机消息浮文化挂载补丁拦截；不负责配置声明与状态存储。
using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.TypewriterFloat
{
    /// <summary>
    /// 打字机（对讲机）消息浮文化触发：
    /// - EnqueueDeviceChat 后缀（0.2.0 VoiceManager.cs:56215，参数为 deviceId/time/message）——
    ///   对讲机公开频道（EChatType.DeviceChat）消息改走自建浮文；秘密通话在该版本已拆到
    ///   UI_MastermindRadio（SendRadioMessage → EChatType.SecretChat），不经本方法，天然不会重复。
    /// - SendDeviceChatMessage 前缀（0.2.0 :56174，参数为 deviceId/message）——记录本机发送的文本与时刻，
    ///   用于识别服务器回显的自己的公开消息（浮文只显示其他人的消息）。
    /// 消息只在对局生存阶段出现（服务端只中继给存活玩家）。
    /// </summary>
    [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.EnqueueDeviceChat))]
    internal static class TypewriterFloatDeviceChatPatch
    {
        private static void Postfix(int time, string message)
        {
            if (!Engine.Enabled<TypewriterFloatFeature>())
                return;
            if (string.IsNullOrEmpty(message))
                return;

            TypewriterFloatLogic.OnDeviceChat(time, message);
        }
    }

    [HarmonyPatch(typeof(VoiceManager), nameof(VoiceManager.SendDeviceChatMessage))]
    internal static class TypewriterFloatSelfSendPatch
    {
        private static void Prefix(string message)
        {
            TypewriterFloatLogic.MarkSelfSend(message);
        }
    }
}
