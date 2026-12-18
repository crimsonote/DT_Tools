using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.PhotoFilmLimit
{
    /// <summary>
    /// 拍照胶卷上限：把 <c>PhotoManager.MaxFilm</c>（0.1.18c PhotoManager.cs:32934，原版恒为 3）提高到配置值。
    /// </summary>
    /// <remarks>
    /// 原版 <c>MaxFilm =&gt; 3</c> 同时决定三处：每局补充的胶卷数（<c>RefillFilm</c>，:32970）、
    /// HUD 上的 <c>Film/MaxFilm</c> 文本（:82770）与拍照按钮可用性。改 getter 后三处一起生效，
    /// 不需要复制任何原版逻辑。
    /// </remarks>
    [PatchFeature(
        "拍照胶卷上限：把每局可拍照片数从原版 3 张提高到配置值（默认 5 张）。只改客户端显示与上限，服务端校验不变。",
        defaultEnabled: true,
        side: FeatureSide.Client,
        Tags = FeatureTag.GameEvidence | FeatureTag.UiHud,
        Author = "crimsonote")]
    public sealed class PhotoFilmLimitFeature
    {
        /// <summary>每局胶卷数上限。</summary>
        [Config("每局可拍照片数上限（原版 3）。", Min = 1, Max = 20)]
        public static int MaxFilm = 5;
    }
}
