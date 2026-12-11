using System;
using DT_Tools.Core;
using DT_Tools.Game.WebTablet;
using HarmonyLib;

namespace DT_Tools.Features.WebTablet
{
    /// <summary>
    /// 照片记录占位：0.2.2 平板 UI 重构，原 <c>UI_GameTablet.AddPhotoMessage</c>（0.1.18c UI_GameTablet.cs:2568）
    /// 已删除；这里挂到仍存在的 <c>DrainPendingPhotos</c>（private 无参），只保证本功能不被
    /// 「单个补丁失败 ⇒ 整个功能跳过」拖垮（0.2.2 下阶段同步补丁也会跟着不挂）。
    /// 照片采集待按新 UI（<c>RefreshPhotoList</c>/<c>AddAlbumPhoto</c>）另行适配。
    /// </summary>
    [HarmonyPatch(typeof(UI_GameTablet), "DrainPendingPhotos")]
    internal static class WebTabletPhotoPatch
    {
        private static void Postfix()
        {
        }
    }
}
