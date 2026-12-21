// 作用：声明服务端聊天翻译的发送方式；不实现投递逻辑。
namespace DT_Tools.Features.ChatTranslateServer
{
    /// <summary>
    /// 服务端翻译的发送方式。
    /// </summary>
    public enum ServerChatMode
    {
        /// <summary>原版广播立即发出，译文随后补发。</summary>
        Append,

        /// <summary>先等翻译完成或超时，再按序号投递原文与译文。</summary>
        Delayed,
    }
}
