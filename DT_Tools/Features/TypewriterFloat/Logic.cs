using System;
using UnityEngine;

namespace DT_Tools.Features.TypewriterFloat
{
    /// <summary>
    /// 打字机浮文编排：自己回声识别（文本+3 秒窗口）、新鲜度/喂料面板过滤、
    /// 复用 UI_SecretChatBubble 匿名浮文（随机位置倾斜逐字上屏后淡出）。
    /// </summary>
    internal static class TypewriterFloatLogic
    {
        private static Transform _fallback;

        private static string _lastSelfText = "";
        private static float _lastSelfRealtime = float.NegativeInfinity;

        /// <summary>
        /// 本机发送对讲机消息时记录（识别服务器回显的自己的消息）。
        /// </summary>
        /// <param name="message">本机发送的消息文字。</param>
        public static void MarkSelfSend(string message)
        {
            _lastSelfText = message ?? "";
            _lastSelfRealtime = Time.unscaledTime;
        }

        /// <summary>
        /// 公开频道消息浮文化：过滤自己的回声与过期积压、喂料面板打开时不重复显示，
        /// 其余复用秘密通话浮文组件（Spawn 路径与 UI_SecretChatOverlay.cs:80 一致）。
        /// </summary>
        /// <param name="time">消息的服务器时间戳，用于过滤过期积压。</param>
        /// <param name="message">消息文字。</param>
        public static void OnDeviceChat(int time, string message)
        {
            // 0.2.0 删了 UI_SecretChatBubble/UI_SecretChatOverlay（庭审聊天改用 UI_TrialChat 体系），
            // 浮文通道暂不可用；保留空实现，避免补丁抛异常。
        }

        /// <summary>
        /// 浮文父容器：优先复用场景内现成的 UI_SecretChatOverlay（sortingOrder=1999，
        /// UI_GameScene object30）；无覆盖层时按其 Init 装配方式惰性自建（随场景销毁）。
        /// </summary>
        /// <returns>浮文的父容器。</returns>
        private static Transform GetOverlayTransform()
        {
            if (_fallback == null)
            {
                var go = new GameObject("DT_TypewriterFloatOverlay");
                var canvas = go.AddComponent<Canvas>();
                canvas.overrideSorting = true;
                canvas.sortingOrder = 1999;
                var group = go.AddComponent<CanvasGroup>();
                group.ignoreParentGroups = true;
                group.blocksRaycasts = false;
                group.interactable = false;
                _fallback = go.transform;
            }
            return _fallback;
        }
    }
}
