// 作用：按聊天栏显示宽度折行与截断文本；不负责发包与界面。
using System.Collections.Generic;
using System.Text;

namespace DT_Tools.Game
{
    /// <summary>
    /// 聊天文本的宽度估算与折行。中文/全角按 2 格、ASCII 按 1 格，富文本标签不计宽。
    /// </summary>
    /// <remarks>
    /// 新版本聊天条目最多显示 2 行，超宽会被 TMP 直接截断；发信机（DeviceChat）沿用 1.x 的 3 行口径，
    /// 需要时调用方显式传 <c>maxLines: 3</c>。命令输出在写入日志/回包前统一经过
    /// <see cref="Wrap"/>，避免半行被吃掉。标签按整体复制，不在标签内部断开。
    /// </remarks>
    public static class ChatText
    {
        public const int DefaultMaxWidth = 50;
        public const int DefaultMaxLines = 2;

        /// <summary>发信机频道沿用的行数上限（1.x 口径）。</summary>
        public const int DeviceChatMaxLines = 3;

        /// <summary>显示宽度：全角 2、半角 1，跳过 &lt;…&gt; 标签。</summary>
        public static int WidthOf(string text)
        {
            if (string.IsNullOrEmpty(text))
                return 0;

            int width = 0;
            for (int i = 0; i < text.Length; i++)
            {
                char c = text[i];
                if (c == '<')
                {
                    int end = text.IndexOf('>', i + 1);
                    if (end > i)
                    {
                        i = end;
                        continue;
                    }
                }
                width += IsWide(c) ? 2 : 1;
            }
            return width;
        }

        /// <summary>按行截断：每行超宽时从末尾截，最多 <paramref name="maxLines"/> 行，截断处加省略号。</summary>
        /// <remarks>
        /// 不做硬折行：折行会把「… at 07:30 am」拆成半行加一个孤零零的 am。
        /// 原文本的换行视为条目边界，逐行保留或截断。
        /// </remarks>
        public static string Wrap(
            string text, int maxWidth = DefaultMaxWidth, int maxLines = DefaultMaxLines)
        {
            if (string.IsNullOrEmpty(text) || maxWidth <= 0 || maxLines <= 0)
                return text;

            string[] raw = text.Replace("\r", "").Split('\n');
            var lines = new List<string>();
            bool truncated = raw.Length > maxLines;

            for (int i = 0; i < raw.Length && lines.Count < maxLines; i++)
            {
                string line = raw[i];
                if (WidthOf(line) > maxWidth)
                {
                    lines.Add(Truncate(line, maxWidth));
                    truncated = true;
                }
                else
                {
                    lines.Add(line);
                }
            }

            if (truncated && lines.Count > 0)
                lines[lines.Count - 1] += "…";

            return string.Join("\n", lines);
        }

        private static string Truncate(string line, int maxWidth)
        {
            var sb = new StringBuilder();
            int width = 0;
            for (int i = 0; i < line.Length; i++)
            {
                char c = line[i];
                if (c == '<')
                {
                    int end = line.IndexOf('>', i + 1);
                    if (end > i)
                    {
                        sb.Append(line, i, end - i + 1);
                        i = end;
                        continue;
                    }
                }

                int charWidth = IsWide(c) ? 2 : 1;
                if (width + charWidth > maxWidth - 1)   // 留一格给省略号
                    break;
                sb.Append(c);
                width += charWidth;
            }
            return sb.ToString();
        }

        private static bool IsWide(char c)
        {
            return (c >= '\u1100' && c <= '\u115F')
                   || (c >= '\u2E80' && c <= '\uA4CF')
                   || (c >= '\uAC00' && c <= '\uD7A3')
                   || (c >= '\uF900' && c <= '\uFAFF')
                   || (c >= '\uFE30' && c <= '\uFE4F')
                   || (c >= '\uFF00' && c <= '\uFF60')
                   || (c >= '\uFFE0' && c <= '\uFFE6');
        }
    }
}
