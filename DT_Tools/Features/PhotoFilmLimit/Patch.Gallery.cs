using System;
using System.Collections.Generic;
using DT_Tools.Core;
using HarmonyLib;
using UnityEngine;

namespace DT_Tools.Features.PhotoFilmLimit
{
    /// <summary>
    /// 把聊天栏的照片缩略图栏位扩展到 <see cref="PhotoFilmLimitFeature.MaxFilm"/> 个。
    /// </summary>
    /// <remarks>
    /// 原版 <c>UI_GameTablet.InitPhotoGallery</c>（0.1.18c :56209）只挂 prefab 里固定的
    /// <c>PhotoThumb0..2</c> 三个缩略图：拍满 3 张后，第 4、5 张没有栏位可显示，也就发不出去。
    /// 这里在 Init 之后克隆最后一个缩略图补齐，并按原栏位间距外推新位置；
    /// 克隆体加入 <c>_galleryThumbs</c> 后，<c>RefreshGalleryThumbs</c> 会按新下标逐个
    /// <c>Bind(slotIndex)</c>，点击提交也仍然走原版 <c>UI_PhotoThumbSubItem</c> 的路径。
    /// </remarks>
    [HarmonyPatch(typeof(UI_GameTablet), "InitPhotoGallery")]
    internal static class PhotoGallerySlotsPatch
    {
        [HarmonyPostfix]
        private static void Postfix(UI_GameTablet __instance)
        {
            if (!Engine.Enabled<PhotoFilmLimitFeature>())
                return;

            try
            {
                Expand(__instance);
            }
            catch (Exception ex)
            {
                Log.Exception<PhotoFilmLimitFeature>(ex, "照片栏位扩展失败");
            }
        }

        private static void Expand(UI_GameTablet tablet)
        {
            int want = Mathf.Clamp(PhotoFilmLimitFeature.MaxFilm, 1, 20);
            var thumbs = Traverse.Create(tablet).Field("_galleryThumbs").GetValue<List<UI_PhotoThumbSubItem>>();
            if (thumbs == null || thumbs.Count < 2 || thumbs.Count >= want)
                return;

            // 以现有栏位的间距外推：原版 3 个缩略图在 prefab 里固定排列
            var last = thumbs[thumbs.Count - 1].transform as RectTransform;
            var prev = thumbs[thumbs.Count - 2].transform as RectTransform;
            if (last == null || prev == null)
                return;

            float step = last.anchoredPosition.x - prev.anchoredPosition.x;
            float y = last.anchoredPosition.y;
            Transform parent = last.parent;

            for (int i = thumbs.Count; i < want; i++)
            {
                GameObject clone = UnityEngine.Object.Instantiate(last.gameObject, parent);
                clone.name = $"PhotoThumb{i}";

                var rect = clone.transform as RectTransform;
                if (rect != null)
                {
                    rect.anchoredPosition = new Vector2(
                        last.anchoredPosition.x + step * (i - (thumbs.Count - 1)), y);
                }

                var thumb = Util.GetOrAddComponent<UI_PhotoThumbSubItem>(clone);
                thumb.Init();
                thumbs.Add(thumb);
            }

            Log.Info<PhotoFilmLimitFeature>(
                $"照片栏位已扩展到 {thumbs.Count} 个（MaxFilm={PhotoFilmLimitFeature.MaxFilm}）。");
        }
    }
}
