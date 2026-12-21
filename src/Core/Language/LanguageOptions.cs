// 作用：声明跨模组语言表的配置；不负责读写、命令与显示。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Core
{
    /// <summary>
    /// 语言表与 <c>/lang</c> 命令的配置段。
    /// </summary>
    /// <remarks>
    /// 表在内存中维护；<c>Persist</c> 为 true 时才写盘。
    /// </remarks>
    [ConfigSection("跨模组语言表与 /lang 命令。", Group = "system")]
    public static class LanguageOptions
    {
        [Config("默认语言：房间语言与房主语言都不可用时使用。")]
        public static string DefaultLanguage = "zh";

        [Config("启用原版房间语言（Steam 大厅数据键 lang）作为回退。")]
        public static bool UseRoomLanguage = true;

        [Config("允许玩家用 /lang <语言> 设置自己。")]
        public static bool AllowSelfSet = true;

        [Config("允许房主用 /lang set 调整他人的语言。")]
        public static bool AllowHostOverride = true;

        [Config("把语言表写入 lang-table.json（默认只在内存中，重启即重建）。")]
        public static bool Persist = false;
    }
}
