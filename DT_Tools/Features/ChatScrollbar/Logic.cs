using DT_Tools.Core;
using DT_Tools.Game;
using HarmonyLib;
using UnityEngine;
using UnityEngine.UI;

namespace DT_Tools.Features.ChatScrollbar
{
    /// <summary>
    /// 聊天面板滚动条装配：取 <c>UI_TrialChat._scroll</c> 并挂一根竖条。
    /// </summary>
    /// <remarks>
    /// <c>UI_TrialChat</c> 在 <c>Init</c>（0.2.0 Assembly-CSharp.decompiled.cs:97806）里调
    /// <c>BuildLog</c>（:97917）建好 ScrollRect（挂在 ChatLog 上，:97943），
    /// 字段名 <c>_scroll</c>（:97702），故 Init 的 Postfix 是稳定挂点；
    /// <c>Setup</c>（:97836）内部也会调一次 Init，两条实例化路径都能覆盖。
    /// </remarks>
    internal static class ChatScrollbarLogic
    {
        private const string BarName = "DT_ChatScrollbar";

        /// <summary>
        /// 给聊天面板的滚动区挂竖条；已挂过是空操作。
        /// </summary>
        /// <param name="panel">聊天面板实例。</param>
        public static void Attach(UI_TrialChat panel)
        {
            if (panel == null)
                return;

            // 私有字段，按名定位（0.2.0 UI_TrialChat.cs:97702）
            ScrollRect scroll = Traverse.Create(panel).Field<ScrollRect>("_scroll").Value;
            if (scroll == null)
                return;

            var result = ScrollbarFactory.Attach(
                scroll,
                scroll.transform,        // ChatLog：在 RectMask2D 之外、面板 CanvasGroup 之内
                BarName,
                ChatScrollbarFeature.Width,
                ChatScrollbarFeature.Inset,
                ChatScrollbarFeature.AlwaysVisible,
                trackClick: false,       // 轨道不吃点击：不挡消息点击/拖拽选择
                replaceExisting: false);

            if (result.AlreadyOurs || !result.Attached)
                return;

            Log.Info<ChatScrollbarFeature>(
                $"聊天面板已挂滚动条（{(result.Vertical ? "右侧竖条" : "底部横条")}，" +
                $"宽 {Mathf.Clamp(ChatScrollbarFeature.Width, 3, 24)}px，" +
                $"内缩 {Mathf.Clamp(ChatScrollbarFeature.Inset, 0, 40)}px，" +
                $"{(ChatScrollbarFeature.AlwaysVisible ? "常驻" : "内容超出时才出现")}）");
        }
    }
}
