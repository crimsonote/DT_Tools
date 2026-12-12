using System;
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
    /// 覆盖层不依赖任何游戏 prefab：Canvas(1999) + CanvasGroup（不拦射线），随场景销毁。
    /// </remarks>
    internal static class TypewriterFloatLogic
    {
        private const float SelfEchoWindow = 3f;

        private const float StaleWindow = 3f;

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

            Transform parent = GetOverlayTransform();
            if (parent == null)
                return;
            try
            {
                TypewriterFloatBubble.Spawn((RectTransform)parent, message);
            }
            catch (Exception ex)
            {
                Log.Warn<TypewriterFloatFeature>(ex, "生成打字机浮文失败");
            }
        }

        /// <summary>
        /// 浮文父容器：自建覆盖层（Canvas sortingOrder=1999，不拦射线），随场景销毁。
        /// </summary>
        /// <returns>浮文的父容器；创建失败时为 null。</returns>
        private static Transform GetOverlayTransform()
        {
            if (_fallback != null)
                return _fallback;

            var go = new GameObject("DT_TypewriterFloatOverlay");
            var canvas = go.AddComponent<Canvas>();
            canvas.overrideSorting = true;
            canvas.sortingOrder = 1999;
            var group = go.AddComponent<CanvasGroup>();
            group.ignoreParentGroups = true;
            group.blocksRaycasts = false;
            group.interactable = false;
            var rt = (RectTransform)go.transform;
            rt.anchorMin = Vector2.zero;
            rt.anchorMax = Vector2.one;
            rt.offsetMin = Vector2.zero;
            rt.offsetMax = Vector2.zero;
            _fallback = go.transform;
            return _fallback;
        }
    }

    /// <summary>
    /// 单条浮文：随机位置与倾斜，按 <see cref="TypeSecondsPerChar"/> 逐字上屏，停留后淡出并自毁。
    /// </summary>
    /// <remarks>
    /// 自建组件而非复用 UI_TrialChatBubble：后者绑定世界锚点/庭审透视，且在游戏内场景的资源
    /// 归属不确定（0.2.0 UI_TrialChatBubble.cs:98376 起，StartTyping 需要 RectTransform 锚点）。
    /// </remarks>
    internal sealed class TypewriterFloatBubble : MonoBehaviour
    {
        private const float TypeSecondsPerChar = 0.05f;
        private const float HoldSeconds = 2.2f;
        private const float FadeSeconds = 0.4f;

        private TMP_Text _text;

        private CanvasGroup _group;

        private string _message = "";

        private float _startAt;

        private float _fullAt;

        private float _fadeAt;

        private int _shown;

        private bool _fading;

        /// <summary>
        /// 在覆盖层上生成一条浮文。
        /// </summary>
        /// <param name="layer">父容器（覆盖层的 RectTransform）。</param>
        /// <param name="message">要显示的文本。</param>
        public static void Spawn(RectTransform layer, string message)
        {
            var go = new GameObject("DT_TypewriterFloat", typeof(RectTransform));
            var rt = (RectTransform)go.transform;
            rt.SetParent(layer, worldPositionStays: false);
            rt.anchorMin = new Vector2(0.5f, 0.5f);
            rt.anchorMax = new Vector2(0.5f, 0.5f);
            rt.pivot = new Vector2(0.5f, 0.5f);
            rt.sizeDelta = new Vector2(640f, 120f);
            rt.anchoredPosition = new Vector2(UnityEngine.Random.Range(-220f, 220f), UnityEngine.Random.Range(-80f, 180f));
            rt.localRotation = Quaternion.Euler(0f, 0f, UnityEngine.Random.Range(-8f, 8f));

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

            var group = go.AddComponent<CanvasGroup>();
            group.alpha = 1f;
            group.blocksRaycasts = false;
            group.interactable = false;
            group.ignoreParentGroups = true;

            var bubble = go.AddComponent<TypewriterFloatBubble>();
            bubble._text = text;
            bubble._group = group;
            bubble._message = message;
            bubble._startAt = Time.unscaledTime;
            bubble._fullAt = bubble._startAt + message.Length * TypeSecondsPerChar;
            bubble._fadeAt = bubble._fullAt + HoldSeconds;
        }

        private void Update()
        {
            if (_text == null)
            {
                Destroy(gameObject);
                return;
            }

            float now = Time.unscaledTime;
            if (!_fading)
            {
                int want = now >= _fullAt
                    ? _message.Length
                    : Mathf.Clamp(Mathf.FloorToInt((now - _startAt) / TypeSecondsPerChar), 0, _message.Length);
                if (want != _shown)
                {
                    _shown = want;
                    _text.text = _message.Substring(0, want);
                }
                if (now >= _fadeAt)
                    _fading = true;
                return;
            }

            if (_group != null)
            {
                _group.alpha -= Time.unscaledDeltaTime / FadeSeconds;
                if (_group.alpha > 0f)
                    return;
            }
            Destroy(gameObject);
        }
    }
}
