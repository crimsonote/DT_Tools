using System;
using System.Collections.Generic;
using System.IO;
using DT_Tools.Core;

namespace DT_Tools.Game.WebTablet
{
    /// <summary>
    /// 平板电脑聊天历史的落盘与恢复（跨重启）。
    /// </summary>
    /// <remarks>
    /// 文件是 <c>BepInEx/config/DT_Tools/tablet/history.json</c>（<see cref="DtPaths.WebTabletHistory"/>）。
    /// 只存文本类条目：聊天、命题、阶段、进出通知、表情；照片是 JPEG 字节，不落盘，恢复时丢弃。
    /// 启动只把最近 <see cref="LoadLimit"/> 条放进 <see cref="WebTabletStore"/> 显示，其余留在
    /// <c>_archive</c> 里等界面往上翻；保存时把 <c>_archive</c> 与显示区合并，旧历史不会被覆盖。
    /// 保存由 HTTP 线程在每次 <c>/api/tablet/state</c> 轮询时顺带执行，所以不依赖 Unity 协程。
    /// </remarks>
    public static class WebTabletHistory
    {
        /// <summary>历史文件格式版本；结构变化时递增，旧版本直接忽略。</summary>
        private const int Version = 1;

        /// <summary>启动时显示的历史条数；更早的条目留在归档里，往上翻时再取。</summary>
        public const int LoadLimit = 300;

        /// <summary>启动时一次最多解析多少条磁盘历史（防止文件被手工改成超大后卡启动）。</summary>
        private const int ParseLimit = 20000;

        /// <summary>未显示的历史（比显示区更早的条目），按 Seq 升序。</summary>
        private static readonly List<WebTabletLine> _archive = new List<WebTabletLine>();

        private static readonly object _sync = new object();

        private sealed class FileDto
        {
            public int Version;
            public long Seq;
            public int Round;
            public List<WebTabletLine> Lines;
        }

        /// <summary>
        /// 从磁盘恢复：解析全量文件，只把最近 <see cref="LoadLimit"/> 条放进显示区，
        /// 更早的条目放进归档，等 <see cref="TakeOlder"/> 按需取。
        /// </summary>
        public static void Load()
        {
            string path = DtPaths.WebTabletHistory;
            try
            {
                if (!File.Exists(path))
                    return;

                string text = File.ReadAllText(path);
                if (!Json.TryFrom(text, out FileDto dto) || dto == null || dto.Lines == null)
                {
                    Log.Warn("WebTablet", $"聊天历史文件无法解析，已忽略：{path}");
                    return;
                }

                if (dto.Version != Version)
                {
                    Log.Warn("WebTablet", $"聊天历史版本 {dto.Version} 与当前 {Version} 不一致，已忽略。");
                    return;
                }

                var all = new List<WebTabletLine>(Math.Min(dto.Lines.Count, ParseLimit));
                for (int i = 0; i < dto.Lines.Count && all.Count < ParseLimit; i++)
                {
                    var line = dto.Lines[i];
                    if (line == null || line.Kind == WebTabletKind.Photo)
                        continue;   // 照片字节不落盘
                    all.Add(line);
                }

                all.Sort((a, b) => a.Seq.CompareTo(b.Seq));

                int start = Math.Max(0, all.Count - LoadLimit);
                var tail = all.GetRange(start, all.Count - start);

                lock (_sync)
                {
                    _archive.Clear();
                    _archive.AddRange(all.GetRange(0, start));
                }

                WebTabletStore.LoadHistory(tail, dto.Seq, dto.Round);
                Log.Info("WebTablet", $"已恢复聊天历史：显示 {tail.Count} 条，归档 {start} 条。");
            }
            catch (Exception ex)
            {
                Log.Warn("WebTablet", ex, "聊天历史读取失败");
            }
        }

        /// <summary>
        /// 取比 <paramref name="before"/> 更早的条目（界面往上翻）。
        /// </summary>
        /// <param name="before">当前已显示的最早序号。</param>
        /// <param name="limit">最多返回条数。</param>
        /// <returns>按序号升序的条目；这些条目同时被移出归档并前插到显示区。</returns>
        public static List<WebTabletLine> TakeOlder(long before, int limit)
        {
            var result = new List<WebTabletLine>();
            if (limit <= 0)
                return result;

            lock (_sync)
            {
                int start = _archive.Count;
                while (start > 0 && _archive[start - 1].Seq >= before)
                    start--;

                int take = Math.Min(limit, start);
                if (take <= 0)
                    return result;

                int from = start - take;
                result.AddRange(_archive.GetRange(from, take));
                _archive.RemoveRange(from, take);
            }

            WebTabletStore.PrependOlder(result);
            return result;
        }

        /// <summary>清空归档（界面「清理聊天记录」时与显示区一起清）。</summary>
        public static void ClearArchive()
        {
            lock (_sync)
            {
                _archive.Clear();
            }
        }

        /// <summary>
        /// 有未保存改动时写盘。
        /// </summary>
        public static void SaveIfDirty()
        {
            if (!WebTabletStore.Dirty)
                return;

            try
            {
                Save();
            }
            catch (Exception ex)
            {
                Log.Warn("WebTablet", ex, "聊天历史保存失败");
            }
        }

        /// <summary>
        /// 立即写盘（关闭功能前调用）。写的是「归档 + 显示区」的并集，旧历史不会被截断。
        /// </summary>
        public static void Save()
        {
            if (!WebTabletStore.Dirty)
                return;

            var snap = WebTabletStore.Snapshot(0);
            var lines = new List<WebTabletLine>(snap.Lines.Count + _archive.Count);

            lock (_sync)
            {
                lines.AddRange(_archive);
            }
            lines.AddRange(snap.Lines);

            var dto = new FileDto
            {
                Version = Version,
                Seq = snap.Seq,
                Round = WebTabletStore.Round,
                Lines = lines,
            };

            string path = DtPaths.WebTabletHistory;
            DtPaths.EnsureParentOf(path);
            string tmp = path + ".tmp";
            File.WriteAllText(tmp, Json.To(dto));

            if (File.Exists(path))
            {
                try
                {
                    File.Replace(tmp, path, null);
                }
                catch (Exception)
                {
                    // 某些文件系统不支持 Replace，退回删除后移动
                    File.Delete(path);
                    File.Move(tmp, path);
                }
            }
            else
            {
                File.Move(tmp, path);
            }

            WebTabletStore.MarkClean();
        }
    }
}
