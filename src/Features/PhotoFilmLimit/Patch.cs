using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.PhotoFilmLimit
{
    /// <summary>
    /// <c>PhotoManager.MaxFilm</c> 的 getter 后缀（0.1.18c PhotoManager.cs:32934，原版为表达式体 <c>=&gt; 3</c>）。
    /// </summary>
    /// <remarks>
    /// 只抬高上限，不降低：配置值小于原版时按原版 3 走，避免把游戏原有玩法改弱。
    /// </remarks>
    [HarmonyPatch(typeof(PhotoManager), nameof(PhotoManager.MaxFilm), MethodType.Getter)]
    internal static class PhotoFilmLimitPatch
    {
        [HarmonyPostfix]
        private static void Postfix(ref int __result)
        {
            if (!Engine.Enabled<PhotoFilmLimitFeature>())
                return;

            if (PhotoFilmLimitFeature.MaxFilm > __result)
                __result = PhotoFilmLimitFeature.MaxFilm;
        }
    }
}
