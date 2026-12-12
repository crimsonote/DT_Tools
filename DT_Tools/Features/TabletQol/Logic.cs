using System;
using System.Reflection;
using DT_Tools.Core;
using HarmonyLib;
using Protocol;
using TMPro;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.UI;

namespace DT_Tools.Features.TabletQol
{
    /// <summary>
    /// ② 「提交线索」二次确认栏。
    /// 提交动作走原版：确认后重放被拦下的原版点击方法（<c>UI_GameTablet.OnClickClueSubmit</c>
    /// 或 <c>UI_TrialScreenPopup.SubmitFocusedClue</c>），判据、发包、置标记、刷新列表都由原版负责。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的提交入口已不是卡片上的 <c>UI_ClueSubItem.OnClickPropositionButton</c>（该方法和按钮
    /// 一起被删除，卡片只剩 MousePanel/Clue 两个对象，:124878），改为平板与庭审屏各自的
    /// 「提交」按钮：<c>UI_GameTablet.OnClickClueSubmit</c>（:70500）与
    /// <c>UI_TrialScreenPopup.SubmitFocusedClue</c>（:79522），两者最终都走
    /// <c>UI_ClueSubItem.TrySubmitProposition</c>（:125207）。
    /// 因此这里拦的是这两个点击方法本身，确认后原样重放，UI 刷新与「提交后不可撤回」的置位
    /// 都与原版一致。
    ///
    /// 面板外观自绘：底板用配置的深蓝半透明色（PanelColorHex/PanelAlpha），内嵌一张原版
    /// 线索卡片（<c>Managers.UI.MakeSubItem&lt;UI_ClueSubItem&gt;</c> + <c>SetInfo</c>，卡片在
    /// 0.2.0 只作展示、没有自己的提交按钮，故无需关按钮）。挂在平板/弹窗自己的 transform 下，
    /// 关闭界面时确认栏一并消失。
    /// </remarks>
    internal static class TabletQolConfirm
    {
        private const string RootName = "DT_ClueSubmitConfirm";

        private const float Padding = 26f;
        private const float TitleH = 62f;
        private const float Gap = 16f;
        private const float MinPanelW = 420f;

        /// <summary>
        /// 为 true 时放行原方法（确认后重放点击的重入路径），避免递归弹框。
        /// </summary>
        public static bool Suppress;

        private static GameObject _root;

        /// <summary>
        /// 确认栏当前是否打开；平板据此在本栏打开期间跳过「点空白取消选中线索」。
        /// </summary>
        public static bool IsOpen => _root != null;

        /// <summary>
        /// 关闭并销毁确认栏。
        /// </summary>
        public static void Hide()
        {
            if (_root != null)
                UnityEngine.Object.Destroy(_root);
            _root = null;
        }

        /// <summary>
        /// 在指定父节点下弹出确认栏。
        /// </summary>
        /// <param name="clue">
        /// 要提交的线索，用于内嵌原版卡片展示；为 null 时只显示标题与按钮
        /// （庭审屏的 <c>_focusClue</c> 是 PropositionInfo，凑不出完整卡片，故传 null）。
        /// </param>
        /// <param name="parent">确认栏父节点（平板或庭审屏的 transform）。</param>
        /// <param name="onConfirm">确认后要重放的原版操作。</param>
        /// <returns>成功弹出确认栏时为 true；参数不足或异常时为 false（调用方应放行原版）。</returns>
        public static bool TryShow(ClueManager.Clue clue, Transform parent, Action onConfirm)
        {
            if (parent == null || onConfirm == null)
                return false;

            try
            {
                Show(clue, parent, onConfirm);
                return true;
            }
            catch (Exception ex)
            {
                Hide();
                Log.Warn<TabletQolFeature>(ex, "弹出提交确认栏失败，按原版直接提交");
                return false;
            }
        }

        private static void Show(ClueManager.Clue clue, Transform parent, Action onConfirm)
        {
            Hide();

            float tabletW = (parent as RectTransform)?.rect.width ?? 0f;
            if (tabletW <= 1f)
                tabletW = 900f;
            float maxPanelW = tabletW * 0.80f;

            _root = new GameObject(RootName, typeof(RectTransform));
            RectTransform rootRt = (RectTransform)_root.transform;
            rootRt.SetParent(parent, false);
            rootRt.anchorMin = Vector2.zero;
            rootRt.anchorMax = Vector2.one;
            rootRt.offsetMin = Vector2.zero;
            rootRt.offsetMax = Vector2.zero;
            rootRt.localScale = Vector3.one;
            rootRt.SetAsLastSibling();

            GameObject dim = new GameObject("Dim", typeof(RectTransform), typeof(Image));
            RectTransform dimRt = (RectTransform)dim.transform;
            dimRt.SetParent(rootRt, false);
            dimRt.anchorMin = Vector2.zero;
            dimRt.anchorMax = Vector2.one;
            dimRt.offsetMin = Vector2.zero;
            dimRt.offsetMax = Vector2.zero;
            dimRt.localScale = Vector3.one;
            Image dimImg = dim.GetComponent<Image>();
            dimImg.color = new Color(0f, 0f, 0f, Mathf.Clamp01(TabletQolFeature.DimAlpha));
            dimImg.raycastTarget = true;
            Button dimBtn = dim.AddComponent<Button>();      // 点遮罩 = 取消
            dimBtn.targetGraphic = dimImg;
            dimBtn.transition = Selectable.Transition.None;
            dimBtn.navigation = new Navigation { mode = Navigation.Mode.None };
            dimBtn.onClick.RemoveAllListeners();
            dimBtn.onClick.AddListener(Hide);

            Vector2 cardSize = Vector2.zero;
            UI_ClueSubItem embedded = (clue != null && TabletQolFeature.ConfirmShowCard)
                ? EmbedCard(clue, rootRt, maxPanelW, out cardSize)
                : null;

            float btnH = Mathf.Clamp(cardSize.y > 1f ? cardSize.y * 0.9f : 60f, 48f, 96f);
            float contentW = Mathf.Max(cardSize.x, MinPanelW * 0.62f);
            float panelW = Mathf.Min(contentW + Padding * 2f, maxPanelW);
            float cardH = embedded != null ? cardSize.y : 0f;
            float panelH = Padding + TitleH + Gap + cardH + (embedded != null ? Gap : 0f) + btnH + Padding;

            GameObject panel = new GameObject("Panel", typeof(RectTransform), typeof(Image));
            RectTransform panelRt = (RectTransform)panel.transform;
            panelRt.SetParent(rootRt, false);
            panelRt.anchorMin = new Vector2(0.5f, 0.5f);
            panelRt.anchorMax = new Vector2(0.5f, 0.5f);
            panelRt.pivot = new Vector2(0.5f, 0.5f);
            panelRt.sizeDelta = new Vector2(panelW, panelH);
            panelRt.anchoredPosition = Vector2.zero;
            panelRt.localScale = Vector3.one;

            Image panelImg = panel.GetComponent<Image>();
            // 面板 = 半透明平板蓝，颜色取自游戏内平板线索卡片的实测色 #22303F（配置可改）。
            Color panelColor;
            if (!ColorUtility.TryParseHtmlString(TabletQolFeature.PanelColorHex, out panelColor))
                panelColor = new Color(0.133f, 0.188f, 0.247f, 1f);          // #22303F
            panelImg.color = new Color(panelColor.r, panelColor.g, panelColor.b,
                                       Mathf.Clamp01(TabletQolFeature.PanelAlpha));
            panelImg.raycastTarget = true;                // 面板吞点击：点面板不当作取消
            // 描边用游戏自己的灰 #9198A0（取自实测），平板那种细亮边
            AddBorder(panelRt, new Color(0.569f, 0.596f, 0.627f, 0.60f));

            MakeLabel(panelRt, "确认提交该线索？", 28f, Color.white, Padding + 2f);
            MakeLabel(panelRt, "提交后不可撤回", 20f, new Color(1f, 0.78f, 0.35f, 1f), Padding + 36f);

            if (embedded != null)
            {
                RectTransform crt = (RectTransform)embedded.transform;
                crt.SetParent(panelRt, false);
                crt.anchorMin = new Vector2(0.5f, 1f);
                crt.anchorMax = new Vector2(0.5f, 1f);
                crt.pivot = new Vector2(0.5f, 1f);
                crt.anchoredPosition = new Vector2(0f, -(Padding + TitleH + Gap));
            }

            float btnW = Mathf.Min(panelW * 0.32f, 260f);
            MakeButton(panelRt, "确认提交", new Vector2(-btnW * 0.58f, Padding), new Vector2(btnW, btnH),
                new Color(0.863f, 0.902f, 0.961f, Mathf.Clamp01(TabletQolFeature.ButtonAlpha)),
                () =>
                {
                    Hide();
                    onConfirm();
                });
            MakeButton(panelRt, "取消", new Vector2(btnW * 0.58f, Padding), new Vector2(btnW, btnH),
                new Color(0.72f, 0.75f, 0.80f, Mathf.Clamp01(TabletQolFeature.ButtonAlpha)),
                Hide);
        }

        /// <summary>
        /// 重放被拦下的原版点击方法（Suppress 期间放行 Prefix，避免又弹一次确认栏）；
        /// 原版入口若被状态判据静默吞掉，再按确认时的命题直接补发一次。
        /// </summary>
        /// <remarks>
        /// 兜底存在的理由：原版点击方法自己有 <c>_clueSubmitEnabled</c>/<c>_selectedClue</c>
        /// （或 <c>_focusClue</c>）判据，只要其中一个在弹出确认栏之后被别处清掉，重放就会静默返回。
        /// 判据「是否真的发出」用游戏自己的 <c>Managers.Game.IsSubmitProposition</c>
        /// （0.2.0 :125064，TrySubmitProposition 成功后置位），置位了就不再补发，避免重复发包。
        /// </remarks>
        /// <param name="original">被拦下的原版方法；取不到时为 null。</param>
        /// <param name="target">方法所属实例。</param>
        /// <param name="info">确认时捕获的命题副本，用于兜底提交。</param>
        public static void Replay(MethodInfo original, object target, PropositionInfo info)
        {
            if (original != null && target != null)
            {
                Suppress = true;
                try
                {
                    original.Invoke(target, null);
                }
                catch (Exception ex)
                {
                    Log.Error<TabletQolFeature>(ex, "确认后重放原版提交失败，改用直接提交");
                }
                finally
                {
                    Suppress = false;
                }
            }

            if (Managers.Game == null || Managers.Game.IsSubmitProposition || info == null)
                return;

            // 原版入口没有真的发包（通常是选中态被清空）⇒ 按确认时的命题直接提交
            if (UI_ClueSubItem.TrySubmitProposition(info))      // 0.2.0 :125207
                Log.Warn<TabletQolFeature>("原版提交入口未发送（选中态已被清空），已按确认时的命题补发");
            else
                Log.Warn<TabletQolFeature>("确认后仍无法提交：命题已失效或不在可提交阶段");
        }

        /// <summary>
        /// 把原版线索卡片嵌进来量尺寸（0.2.0 卡片只作展示，没有自己的提交按钮）。
        /// </summary>
        /// <param name="clue">要展示的线索。</param>
        /// <param name="parent">嵌入的父节点。</param>
        /// <param name="maxW">最大宽度，单位像素。</param>
        /// <param name="size">卡片量得的尺寸，单位像素。</param>
        /// <returns>嵌入后的卡片展示实例；失败时为 null。</returns>
        private static UI_ClueSubItem EmbedCard(ClueManager.Clue clue, RectTransform parent, float maxW, out Vector2 size)
        {
            size = Vector2.zero;
            try
            {
                UI_ClueSubItem embedded = Managers.UI.MakeSubItem<UI_ClueSubItem>(parent);
                embedded.SetInfo(clue);       // SetInfo 内部已 Init + Refresh

                RectTransform rt = (RectTransform)embedded.transform;
                rt.anchorMin = new Vector2(0.5f, 0.5f);
                rt.anchorMax = new Vector2(0.5f, 0.5f);
                rt.pivot = new Vector2(0.5f, 0.5f);
                rt.anchoredPosition = Vector2.zero;
                rt.localScale = Vector3.one;

                LayoutRebuilder.ForceRebuildLayoutImmediate(rt);
                float w = rt.rect.width;
                float h = rt.rect.height;
                float scale = (w > maxW && maxW > 1f) ? (maxW / w) : 1f;
                if (scale < 1f)
                    rt.localScale = new Vector3(scale, scale, 1f);
                size = new Vector2(w * scale, h * scale);
                return embedded;
            }
            catch (Exception ex)
            {
                Log.Warn<TabletQolFeature>(ex, "内嵌原版线索卡片失败（确认栏仍可用）");
                return null;
            }
        }

        /// <summary>
        /// 平板那种细亮边：四条 2px 细边贴在面板四边（不用 sprite，颜色/粗细都确定）。
        /// </summary>
        /// <param name="parent">要加边框的面板。</param>
        /// <param name="color">边框颜色。</param>
        private static void AddBorder(RectTransform parent, Color color)
        {
            const float t = 2f;
            AddEdge(parent, "BorderTop", new Vector2(0f, 1f), new Vector2(1f, 1f), new Vector2(0f, t), new Vector2(0f, -t * 0.5f), color);
            AddEdge(parent, "BorderBottom", new Vector2(0f, 0f), new Vector2(1f, 0f), new Vector2(0f, t), new Vector2(0f, t * 0.5f), color);
            AddEdge(parent, "BorderLeft", new Vector2(0f, 0f), new Vector2(0f, 1f), new Vector2(t, 0f), new Vector2(-t * 0.5f, 0f), color);
            AddEdge(parent, "BorderRight", new Vector2(1f, 0f), new Vector2(1f, 1f), new Vector2(t, 0f), new Vector2(t * 0.5f, 0f), color);
        }

        private static void AddEdge(RectTransform parent, string name, Vector2 anchorMin, Vector2 anchorMax,
            Vector2 size, Vector2 pos, Color color)
        {
            GameObject go = new GameObject(name, typeof(RectTransform), typeof(Image));
            RectTransform rt = (RectTransform)go.transform;
            rt.SetParent(parent, false);
            rt.anchorMin = anchorMin;
            rt.anchorMax = anchorMax;
            rt.pivot = new Vector2(0.5f, 0.5f);
            rt.sizeDelta = size;
            rt.anchoredPosition = pos;
            rt.localScale = Vector3.one;
            Image img = go.GetComponent<Image>();
            img.color = color;
            img.raycastTarget = false;
        }

        private static void MakeLabel(Transform parent, string text, float size, Color color, float topOffset)
        {
            GameObject go = new GameObject("Label", typeof(RectTransform), typeof(TextMeshProUGUI));
            RectTransform rt = (RectTransform)go.transform;
            rt.SetParent(parent, false);
            rt.anchorMin = new Vector2(0f, 1f);
            rt.anchorMax = new Vector2(1f, 1f);
            rt.pivot = new Vector2(0.5f, 1f);
            rt.sizeDelta = new Vector2(-Padding * 2f, size + 10f);
            rt.anchoredPosition = new Vector2(0f, -topOffset);
            rt.localScale = Vector3.one;

            TextMeshProUGUI t = go.GetComponent<TextMeshProUGUI>();
            t.SetFontAndMaterial(Define.EFontMaterialType.Normal);
            t.text = text;
            t.fontSize = size;
            t.alignment = TextAlignmentOptions.Center;
            t.color = color;
            t.raycastTarget = false;
        }

        /// <summary>
        /// 自绘按钮：底色 Image + 原版字体标签 + 点击回调。
        /// </summary>
        /// <param name="parent">父节点。</param>
        /// <param name="label">按钮文字。</param>
        /// <param name="pos">相对面板左下角的偏移。</param>
        /// <param name="size">按钮尺寸。</param>
        /// <param name="color">按钮底色。</param>
        /// <param name="onClick">点击回调。</param>
        private static void MakeButton(Transform parent, string label, Vector2 pos, Vector2 size, Color color, Action onClick)
        {
            GameObject go = new GameObject($"Button_{label}", typeof(RectTransform), typeof(Image));
            RectTransform rt = (RectTransform)go.transform;
            rt.SetParent(parent, false);
            rt.anchorMin = new Vector2(0.5f, 0f);
            rt.anchorMax = new Vector2(0.5f, 0f);
            rt.pivot = new Vector2(0.5f, 0f);
            rt.sizeDelta = size;
            rt.anchoredPosition = pos;
            rt.localScale = Vector3.one;
            Image img = go.GetComponent<Image>();
            img.color = color;
            img.raycastTarget = true;

            GameObject textGo = new GameObject("Text", typeof(RectTransform), typeof(TextMeshProUGUI));
            RectTransform trt = (RectTransform)textGo.transform;
            trt.SetParent(rt, false);
            trt.anchorMin = Vector2.zero;
            trt.anchorMax = Vector2.one;
            trt.offsetMin = Vector2.zero;
            trt.offsetMax = Vector2.zero;
            trt.localScale = Vector3.one;
            TextMeshProUGUI t = textGo.GetComponent<TextMeshProUGUI>();
            t.SetFontAndMaterial(Define.EFontMaterialType.Normal);
            t.text = label;
            t.fontSize = 24f;
            t.alignment = TextAlignmentOptions.Center;
            t.color = new Color(0.106f, 0.145f, 0.192f, 1f);   // 深蓝字，和 #22303F 面板同调
            t.raycastTarget = false;

            // 用 Button.onClick 绑定：新建对象本无监听，仍显式清一次，避免将来改成克隆按钮时
            // 带进原版按钮的监听（AGENTS 铁律：克隆按钮先 RemoveAllListeners 再重绑）。
            Button btn = go.AddComponent<Button>();
            btn.targetGraphic = img;
            btn.transition = Selectable.Transition.None;
            btn.navigation = new Navigation { mode = Navigation.Mode.None };
            btn.onClick.RemoveAllListeners();
            btn.onClick.AddListener(() => onClick());
        }
    }
}
