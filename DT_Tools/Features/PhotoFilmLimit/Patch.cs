using DT_Tools.Core;
using HarmonyLib;

namespace DT_Tools.Features.PhotoFilmLimit
{
    /// <summary>
    /// <c>PhotoManager.MaxFilm</c> 的 getter 后缀（0.2.0 Assembly-CSharp.decompiled.cs:42734，
    /// 原版为表达式体 <c>=&gt; Managers.Game.PhotoLimit</c>，跟随房主预设 1～5）。
    /// </summary>
    /// <remarks>
    /// 只抬高上限，不降低：配置值小于原版时按原版走，避免把游戏原有玩法改弱。
    /// 抬起后 RefillFilm、HUD 文本与拍照预算令牌同时跟随（都读同一个 getter）。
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
