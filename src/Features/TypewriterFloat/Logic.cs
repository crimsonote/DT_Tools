// 作用：实现打字机消息浮文化的运行时逻辑；不负责补丁挂载与配置声明。
using System.Collections;
using System.Collections.Generic;
using DT_Tools.Core;
using TMPro;
using UnityEngine;
using UnityEngine.UI;

namespace DT_Tools.Features.TypewriterFloat
{
    /// <summary>
    /// 打字机浮文编排：自己回声识别（文本 + 3 秒窗口）、新鲜度/喂料面板过滤，
    /// 然后在自建覆盖层上生成一条匿名浮文（随机位置倾斜、逐字上屏后淡出）。
    /// </summary>
    /// <remarks>
    /// 0.2.0 删除了 <c>UI_SecretChatBubble</c> / <c>UI_SecretChatOverlay</c>（庭审聊天改用
    /// UI_TrialChat + UI_TrialChatBubble 体系），原版浮文组件不可复用，故只走本文件的自建覆盖层。
    /// 覆盖层不依赖任何游戏 prefab：Canvas(1999) + CanvasGroup（不拦射线）。
    /// </remarks>
    internal static class TypewriterFloatLogic
    {
        private const float SelfEchoWindow = 3f;
        private const float StaleWindow = 3f;
        private const float BubbleSeconds = 4f;
        private const float FadeSeconds = 0.4f;
        private const float RiseSpeed = 14f;
        private const float TypeSecondsPerChar = 0.05f;
        private const float BubbleWidth = 760f;
        private const float BubbleHeight = 120f;
        private const float BubbleGap = 96f;

        private static Transform _layer;
        private static readonly List<RectTransform> Active = new List<RectTransform>();

        private static string _lastSelfText = "";

        private static float _lastSelfRealtime = float.NegativeInfinity;

        public static void MarkSelfSend(string message)
        {
            _lastSelfText = message ?? "";
            _lastSelfRealtime = Time.unscaledTime;
        }

        /// <summary>
        /// 公开频道消息浮文化：过滤自己的回声、过期积压与已打开发信机面板的情况，其余生成浮文。
        /// </summary>
        /// <param name="time">消息的服务器时间戳（秒），用于过滤过期积压。</param>
        /// <param name="message">消息文字。</param>
        public static void OnDeviceChat(int time, string message)
        {
            if (string.IsNullOrWhiteSpace(message))
                return;
            if (Time.unscaledTime - _lastSelfRealtime <= SelfEchoWindow && message == _lastSelfText)
                return;    // 自己的消息回显：不浮文（与秘密通话无自身回声的行为对齐）
            if (Managers.Game != null && time < Managers.Game.SurvivalTime - StaleWindow)
                return;    // 过期积压（与原版覆盖层的新鲜度过滤一致）
            if (Managers.UI != null && Managers.UI.FindOpenInteractUI<UI_ChatDevicePopup>() != null)
                return;    // 发信机面板已打开：列表里看得到，不重复浮文

            Show(message);
        }

        /// <summary>
        /// 生成一条浮文：随机位置与倾斜，逐字上屏后停留、淡出并自毁。
        /// </summary>
        /// <param name="message">要显示的文本。</param>
        private static void Show(string message)
        {
            Transform layer = GetLayer();
            if (layer == null || string.IsNullOrEmpty(message))
                return;

            var go = new GameObject("DT_TypewriterFloatBubble", typeof(RectTransform), typeof(CanvasGroup));
            var rect = (RectTransform)go.transform;
            rect.SetParent(layer, false);
            rect.sizeDelta = new Vector2(BubbleWidth, BubbleHeight);
            rect.anchorMin = new Vector2(0.5f, 0.5f);
            rect.anchorMax = new Vector2(0.5f, 0.5f);
            rect.pivot = new Vector2(0.5f, 0.5f);
            rect.anchoredPosition = new Vector2(
                UnityEngine.Random.Range(-220f, 220f),
                UnityEngine.Random.Range(-80f, 180f) + Active.Count * BubbleGap);
            rect.localRotation = Quaternion.Euler(0f, 0f, UnityEngine.Random.Range(-8f, 8f));

            var text = go.AddComponent<TextMeshProUGUI>();
            text.SetFontAndMaterial(Define.EFontMaterialType.Thin);
            text.fontSize = 26f;
            text.alignment = TextAlignmentOptions.Center;
            text.color = new Color(1f, 1f, 1f, 0.95f);
            text.raycastTarget = false;
            text.textWrappingMode = TextWrappingModes.NoWrap;
            text.overflowMode = TextOverflowModes.Overflow;
            text.text = "";

            var shadow = go.AddComponent<Shadow>();
            shadow.effectColor = new Color(0f, 0f, 0f, 0.45f);
            shadow.effectDistance = new Vector2(2f, -3f);

            Active.Add(rect);
            CoroutineHost.Start(TypeOut(rect, text, message));
        }

        /// <summary>
        /// 逐字上屏，同时上浮并在末尾淡出。
        /// </summary>
        /// <param name="rect">浮文的矩形。</param>
        /// <param name="text">浮文的文本组件。</param>
        /// <param name="message">完整文本。</param>
        private static IEnumerator TypeOut(RectTransform rect, TMP_Text text, string message)
        {
            var group = rect.GetComponent<CanvasGroup>();
            float elapsed = 0f;
            int shown = 0;
            float typeEnd = Mathf.Min(message.Length * TypeSecondsPerChar, BubbleSeconds - FadeSeconds);
            while (elapsed < BubbleSeconds)
            {
                elapsed += Time.unscaledDeltaTime;
                if (rect == null)
                    yield break;
                rect.anchoredPosition += new Vector2(0f, RiseSpeed * Time.unscaledDeltaTime);
                int want = elapsed >= typeEnd
                    ? message.Length
                    : Mathf.Clamp(Mathf.FloorToInt(elapsed / TypeSecondsPerChar), 0, message.Length);
                if (want != shown && text != null)
                {
                    shown = want;
                    text.text = message.Substring(0, want);
                }
                if (group != null && elapsed > BubbleSeconds - FadeSeconds)
                    group.alpha = Mathf.Clamp01((BubbleSeconds - elapsed) / FadeSeconds);
                yield return null;
            }
            Active.Remove(rect);
            if (rect != null)
                Object.Destroy(rect.gameObject);
        }

        /// <summary>
        /// 浮文父容器：自建覆盖层（Canvas sortingOrder=1999，不拦射线），跨场景保留。
        /// </summary>
        /// <returns>浮文的父容器；创建失败时为 null。</returns>
        private static Transform GetLayer()
        {
            if (_layer != null)
                return _layer;

            var go = new GameObject("DT_TypewriterFloatOverlay", typeof(Canvas), typeof(CanvasScaler), typeof(CanvasGroup));
            var canvas = go.GetComponent<Canvas>();
            canvas.renderMode = RenderMode.ScreenSpaceOverlay;
            canvas.overrideSorting = true;
            canvas.sortingOrder = 1999;
            var scaler = go.GetComponent<CanvasScaler>();
            scaler.uiScaleMode = CanvasScaler.ScaleMode.ScaleWithScreenSize;
            scaler.referenceResolution = new Vector2(1920f, 1080f);
            scaler.matchWidthOrHeight = 0.5f;
            var group = go.GetComponent<CanvasGroup>();
            group.ignoreParentGroups = true;
            group.blocksRaycasts = false;
            group.interactable = false;
            Object.DontDestroyOnLoad(go);
            _layer = go.transform;
            return _layer;
        }
    }
}
