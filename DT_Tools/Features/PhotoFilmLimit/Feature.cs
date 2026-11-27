using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.PhotoFilmLimit
{
    /// <summary>
    /// 拍照胶卷上限：把 <c>PhotoManager.MaxFilm</c> 提高到配置值。
    /// </summary>
    /// <remarks>
    /// 0.2.0 的 <c>MaxFilm</c> 不再是常量 3，而是跟随房主预设
    /// <c>Managers.Game.PhotoLimit</c>（表达式体，0.2.0 Assembly-CSharp.decompiled.cs:42734；
    /// PhotoLimit 取值 1～5、缺省 3，见同文件 :40959 与预设面板 :74169）。
    /// 抬高 getter 后三处一起生效：每局补充胶卷数（RefillFilm）、HUD 的 Film/MaxFilm 文本、
    /// 拍照预算令牌（_budgetTokens = MaxFilm）。
    ///
    /// 栏位方面**不需要**再扩展：0.2.0 相册是动态网格，
    /// <c>UI_GameTablet.BuildPhotoAlbum</c>（:69951）按 <c>Managers.Photo.Shots</c> 逐张
    /// <c>AddAlbumPhoto</c>（:70103），每个玩家一个 <c>AlbumBlock</c>（:70020）、内部
    /// <c>GridLayoutGroup</c> 自动换行并跟随 <c>_photoScroll</c>（:65494）滚动，
    /// 不存在 0.1.x 那种 prefab 里固定 3 个缩略图的上限
    /// （旧 Patch.Gallery.cs 依赖的 <c>_galleryThumbs</c>/<c>InitPhotoGallery</c> 均已删除）。
    ///
    /// 仍未放开的是**提交**张数：房主侧校验
    /// <c>Handle_C_CHAT_PHOTO</c>（:227587）要求
    /// <c>SubmittedPhotoCount &lt; room.PhotoLimit</c>（:227639），
    /// 超出预设的照片拍得到、相册里也看得到，但提交会被服务端静默丢弃。
    /// 这是客户端功能，不改服务端校验。
    /// </remarks>
    [PatchFeature(
        "拍照胶卷上限：把每局可拍照片数从房主预设的胶卷数（0.2.0 起 1～5，默认 3）提高到配置值。"
        + "只改客户端显示与可拍张数；可提交张数仍由房主预设 PhotoLimit 决定，超出的照片提交会被服务端静默丢弃。",
        defaultEnabled: true,
        side: FeatureSide.Client,
        Tags = FeatureTag.GameEvidence | FeatureTag.UiHud,
        Author = "crimsonote")]
    public sealed class PhotoFilmLimitFeature
    {
        /// <summary>每局胶卷数上限。</summary>
        [Config("每局可拍照片数上限（原版跟随房主预设，0.2.0 起预设范围 1～5）。", Min = 1, Max = 20)]
        public static int MaxFilm = 5;
    }
}
