// 作用：承载命令的会话上下文与回复；不负责命令注册与执行。
using System;
using DT_Tools.Core;

namespace DT_Tools.Commands
{
    public sealed class CommandContext
    {
        private readonly string _tag;
        private readonly string _session;

        public string[] Args { get; }

        internal CommandContext(string tag, string[] args)
        {
            _tag = tag;
            Args = args ?? Array.Empty<string>();
            _session = CommandSession.Current;
        }

        public void Reply(string message) => Write(m => Log.Info(_tag, m), message);

        public void Warn(string message) => Write(m => Log.Warn(_tag, m), message);

        public CommandResult Defer()
        {
            var sink = DeferredCompletion.Current;
            return sink == null ? null : CommandResult.Defer(sink);
        }

        private void Write(Action<string> write, string message)
        {
            // 聊天条目最多 3 行，超宽会被 TMP 截断；统一按显示宽度压缩。
            message = DT_Tools.Game.ChatText.Wrap(message);
            if (CommandSession.Current == _session)
            {
                write(message);
                return;
            }
            string prev = CommandSession.Current;
            CommandSession.Begin(_session);
            try
            {
                write(message);
            }
            finally
            {
                CommandSession.Begin(prev);
            }
        }
    }
}
