// 作用：声明 /lang 命令的元数据；不负责参数解析与执行。
using DT_Tools.Commands;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Commands.Language
{
    /// <summary>
    /// /lang — 查看或调整跨模组语言表。
    /// </summary>
    /// <remarks>
    /// WebUI 命令只处理房主端；玩家自己的聊天入口在 LanguageChat 功能段里，两者共用同一份语言表。
    /// </remarks>
    internal sealed class LanguageCommand : ICommand
    {
        public string Name => "lang";

        public string[] Aliases => new[] { "language", "语言" };

        public string Usage =>
            "lang [<语言>|set <玩家> <语言>|clear <玩家>|list|room <语言|any>|reload]";

        public string Description =>
            "跨模组语言表：查看/设置语言、房主调整他人、修改房间语言。语言取自游戏支持的列表（如 zh、en、ja、ko）。";

        public string Author => "crimsonote";

        public FeatureTag Tags => FeatureTag.SysData | FeatureTag.UiChat;

        public bool RequireHost => true;

        public CommandResult Execute(CommandContext ctx) => LanguageCommandLogic.Run(ctx);
    }
}
