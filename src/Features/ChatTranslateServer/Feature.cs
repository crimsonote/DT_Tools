// 作用：声明服务端聊天翻译功能的配置与启用状态；不实现补丁与翻译逻辑。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Features.ChatTranslateServer
{
    /// <summary>
    /// 房主侧聊天翻译：原版普通聊天广播之外，按收件人语言补发译文。
    /// </summary>
    /// <remarks>
    /// 与客户端 <c>ChatTranslate</c> 是两个独立功能：各自有配置与开关，可单独部署。
    /// 翻译在后台线程执行，原文广播保持不变。
    /// </remarks>
    [PatchFeature(
        "服务端聊天翻译：房主侧在普通聊天广播之外，按收件人语言补发译文。\n收件人语言按「显式设置 → 房间语言 → 房主语言」解析；都取不到或翻译失败时只收原文。\n原版广播不变，不吞包；同语言收件人不重复发。",
        defaultEnabled: false,
        side: FeatureSide.Host,
        Tags = FeatureTag.UiChat | FeatureTag.SysHost,
        Author = "crimsonote")]
    public sealed class ChatTranslateServerFeature
    {
        [Config("百度翻译开放平台 应用ID（appid）。申请：https://fanyi-api.baidu.com，标准版免费。留空走免 key 模式。")]
        public static string BaiduAppId = "";

        [Config("百度翻译开放平台 应用密钥。与 appid 配套，留空走免 key 模式。")]
        public static string BaiduSecretKey = "";

        [Config("免 key 模式：未填 appid/密钥时走百度网页翻译接口（免费，接口为逆向实现，可能随官方调整失效）。关闭后必须填 key。")]
        public static bool WebApiFallback = true;

        [Config("单次翻译 HTTP 超时（毫秒）。", Min = 500, Max = 30000)]
        public static int RequestTimeoutMs = 3000;

        [Config("翻译结果缓存条数上限，超出后清空重建。", Min = 0, Max = 100000)]
        public static int CacheCapacity = 500;

        [Config("翻译版标签颜色（十六进制 #RRGGBB）。前缀格式：<color=#RRGGBB>[译]</color>译文。")]
        public static string TranslationTagColor = "#80D8FF";

        [Config("单段最大长度（字符）：超长聊天按换行、句末标点分段后逐段翻译。", Min = 50, Max = 5000)]
        public static int ServerMaxSegmentLength = 300;

        [Config("单条消息最多翻译的语言组数：超出组数的收件人只收原文。", Min = 1, Max = 16)]
        public static int MaxGroupsPerMessage = 4;

        [Config("熔断阈值：连续失败达到该次数后进入冷却，冷却期间只发原文。", Min = 1, Max = 20)]
        public static int FailThreshold = 3;

        [Config("熔断冷却（秒）：冷却期间不再请求翻译接口。", Min = 5, Max = 600)]
        public static int CooldownSeconds = 60;

        [Config("发送方式：Append=原版广播立即发出、译文随后补发；Delayed=等翻译完成或超时后按序号一起投递。")]
        public static ServerChatMode ServerMode = ServerChatMode.Append;

        [Config("Delayed 模式的单条任务总时限（毫秒）：从入队算起，超时发原文并丢弃迟到译文。", Min = 500, Max = 3000)]
        public static int JobTimeoutMs = 1500;
    }
}
