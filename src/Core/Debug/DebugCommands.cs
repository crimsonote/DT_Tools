// 作用：声明调试命令的配置开关；不负责命令注册与执行。
using DT_Tools.Core.Attributes;

namespace DT_Tools.Core
{
    /// <summary>
    /// 调试命令配置段。关闭后对应命令不注册，需重启插件。
    /// </summary>
    [ConfigSection("调试命令开关。", Group = "system")]
    public static class DebugCommands
    {
        [Config("启用 translate_probe（trp）调试命令（重启插件生效）。")]
        public static bool EnableTranslateProbe = true;
    }
}
