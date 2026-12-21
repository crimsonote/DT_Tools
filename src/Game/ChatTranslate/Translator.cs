// 作用：提供聊天翻译的 HTTP、缓存、分段、掩码与语言码映射；不声明配置、不挂补丁。
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using DT_Tools.Core;
using Newtonsoft.Json;

namespace DT_Tools.Game.ChatTranslate
{
    /// <summary>
    /// 翻译参数快照：调用方从自己的配置读出后传入，引擎不直接认识任何功能配置。
    /// </summary>
    public sealed class TranslateSettings
    {
        public string AppId = "";

        public string SecretKey = "";

        public bool WebApiFallback = true;

        public int TimeoutMs = 3000;

        public int CacheCapacity = 500;

        /// <summary>日志标签，通常传功能段名。</summary>
        public string LogTag = "ChatTranslate";

        /// <summary>整条任务的总时限；有值时每次 HTTP 只使用剩余时间，跨分段共享同一 deadline。</summary>
        public DateTime? DeadlineUtc;
    }

    /// <summary>
    /// 聊天翻译引擎：缓存、分段、标签/占位符掩码与百度接口。
    /// </summary>
    /// <remarks>
    /// 只依赖 BCL 与 Core；客户端和服务端各自持有配置，经 <see cref="TranslateSettings"/> 传入。
    /// 缓存为进程内共享，键是 (原文, 源语言, 目标语言)。
    /// 所有方法都不抛异常：失败返回 null，由调用方决定回退。
    /// </remarks>
    public static class Translator
    {
        private const string BaiduApi = "https://api.fanyi.baidu.com/api/trans/vip/translate";
        private const string BaiduWebApi = "https://fanyi.baidu.com/ait/text/translate";
        private const int FailLogIntervalSeconds = 30;
        private const int PlaceholderBase = 0xE000;
        private const int PlaceholderCount = 0x1900;

        private const string WebUserAgent =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36";

        private static readonly HttpClient Http = new HttpClient();
        private static readonly Dictionary<string, string> Cache =
            new Dictionary<string, string>(StringComparer.Ordinal);
        private static readonly object CacheGate = new object();
        private static readonly object FailLogGate = new object();
        private static DateTime _lastFailLogAt = DateTime.MinValue;

        static Translator()
        {
            try
            {
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            }
            catch
            {
            }
        }

        /// <summary>
        /// 翻译一段聊天文本。
        /// </summary>
        /// <param name="text">原文。</param>
        /// <param name="source">源语言代码；<paramref name="allowAutoSource"/> 为 true 时允许 auto。</param>
        /// <param name="target">目标语言代码。</param>
        /// <param name="maxSegmentLength">单段最大长度；小于等于 0 表示不分段。</param>
        /// <param name="settings">配置快照。</param>
        /// <param name="allowAutoSource">是否允许把 auto 交给接口（客户端旧行为；服务端应为 false）。</param>
        /// <returns>译文；失败返回 null。</returns>
        public static string Translate(
            string text,
            string source,
            string target,
            int maxSegmentLength,
            TranslateSettings settings,
            bool allowAutoSource = false)
        {
            if (string.IsNullOrWhiteSpace(text) || settings == null)
                return null;

            string key = $"{text}\u0001{source}\u0001{target}";
            lock (CacheGate)
            {
                if (Cache.TryGetValue(key, out string hit))
                    return hit;
            }

            string translated = TranslateCore(text, source, target, maxSegmentLength, settings, allowAutoSource);
            if (string.IsNullOrEmpty(translated)
                || string.Equals(translated, text, StringComparison.Ordinal))
                return null;

            int capacity = settings.CacheCapacity;
            if (capacity > 0 && !string.Equals(translated, text, StringComparison.Ordinal))
            {
                lock (CacheGate)
                {
                    if (Cache.Count >= capacity)
                        Cache.Clear();
                    Cache[key] = translated;
                }
            }
            return translated;
        }

        /// <summary>
        /// 语言代码映射到百度代码；无法识别返回 null。同时接受游戏 ISO 代码与接口自身的代码。
        /// </summary>
        public static string ToBaiduCode(string code)
        {
            if (string.IsNullOrEmpty(code))
                return null;

            switch (code.ToLowerInvariant())
            {
                case "zh":
                    return "zh";
                case "zh-tw":
                case "cht":
                    return "cht";
                case "en":
                    return "en";
                case "ja":
                case "jp":
                    return "jp";
                case "ko":
                case "kor":
                    return "kor";
                case "ru":
                    return "ru";
                case "fr":
                case "fra":
                    return "fra";
                case "es":
                case "spa":
                    return "spa";
                case "pt":
                case "pt-br":
                    return "pt";
                case "ara":
                    return "ara";
                case "th":
                    return "th";
                case "he":
                    return "he";
                case "el":
                    return "el";
                case "de":
                    return "de";
                case "it":
                    return "it";
                case "nl":
                    return "nl";
                case "pl":
                    return "pl";
                case "vi":
                    return "vi";
                case "yue":
                    return "yue";
                case "wyw":
                    return "wyw";
                default:
                    return null;
            }
        }

        /// <summary>颜色合法时原样返回，否则返回兜底色。</summary>
        public static string NormalizeColor(string color, string fallback)
            => IsHexColor(color) ? color : fallback;

        private static bool IsHexColor(string color)
        {
            if (string.IsNullOrEmpty(color) || color.Length != 7 || color[0] != '#')
                return false;
            for (int i = 1; i < color.Length; i++)
            {
                char c = color[i];
                bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!hex)
                    return false;
            }
            return true;
        }

        private static string TranslateCore(
            string text,
            string source,
            string target,
            int maxSegmentLength,
            TranslateSettings settings,
            bool allowAutoSource)
        {
            int max = maxSegmentLength;
            string[] lines = max > 0 ? text.Split('\n') : new[] { text };
            var result = new StringBuilder(text.Length + 16);

            for (int lineIndex = 0; lineIndex < lines.Length; lineIndex++)
            {
                if (lineIndex > 0)
                    result.Append('\n');

                string line = lines[lineIndex];
                if (line.Length == 0)
                    continue;

                // 纯标签/纯标点的段不单独送翻译：并到下一段一起翻，避免译文丢掉 <color> 闭合标签。
                string carry = "";
                foreach (string segment in max > 0 ? SplitLine(line, max) : new List<string> { line })
                {
                    if (settings.DeadlineUtc.HasValue && DateTime.UtcNow >= settings.DeadlineUtc.Value)
                        return null;

                    string combined = carry + segment;
                    carry = "";
                    if (string.IsNullOrWhiteSpace(combined))
                    {
                        result.Append(combined);
                        continue;
                    }
                    if (!HasTranslatableText(combined))
                    {
                        carry = combined;
                        continue;
                    }

                    string masked = Mask(combined, out List<string> tokens);
                    string translated = TranslateRaw(masked, source, target, settings, allowAutoSource);
                    result.Append(string.IsNullOrEmpty(translated)
                        ? combined
                        : Unmask(translated, tokens));
                }
                result.Append(carry);
            }

            return result.ToString();
        }

        private static List<string> SplitLine(string line, int max)
        {
            var sentences = new List<string>();
            var current = new StringBuilder();
            int i = 0;
            while (i < line.Length)
            {
                int atom = AtomLength(line, i);
                current.Append(line, i, atom);
                bool end = atom == 1 && IsSentenceEnd(line, i);
                i += atom;
                if (end)
                {
                    sentences.Add(current.ToString());
                    current.Clear();
                }
            }
            if (current.Length > 0)
                sentences.Add(current.ToString());

            var pieces = new List<string>();
            foreach (string sentence in sentences)
                HardWrap(sentence, max, pieces);
            return pieces;
        }

        private static void HardWrap(string sentence, int max, List<string> into)
        {
            var current = new StringBuilder();
            int i = 0;
            while (i < sentence.Length)
            {
                int atom = AtomLength(sentence, i);
                if (current.Length > 0 && current.Length + atom > max)
                {
                    into.Add(current.ToString());
                    current.Clear();
                }
                current.Append(sentence, i, atom);
                i += atom;
            }
            if (current.Length > 0)
                into.Add(current.ToString());
        }

        /// <summary>
        /// 是否含可翻译的字词；纯标签、纯标点、纯空白不单独送接口。
        /// </summary>
        private static bool HasTranslatableText(string text)
        {
            int i = 0;
            while (i < text.Length)
            {
                int atom = AtomLength(text, i);
                char c = text[i];
                bool protect = atom > 1
                    && ((c == '<' && text[i + atom - 1] == '>')
                        || (c == '{' && text[i + atom - 1] == '}')
                        || c == '%');
                if (!protect)
                {
                    for (int j = i; j < i + atom; j++)
                    {
                        if (char.IsLetterOrDigit(text[j]))
                            return true;
                    }
                }
                i += atom;
            }
            return false;
        }

        private static bool IsSentenceEnd(string line, int index)
        {
            char c = line[index];
            switch (c)
            {
                case '。':
                case '！':
                case '？':
                case '!':
                case '?':
                case '…':
                case '；':
                case ';':
                    return true;
                case '.':
                    return index + 1 >= line.Length || char.IsWhiteSpace(line[index + 1]);
                default:
                    return false;
            }
        }

        /// <summary>
        /// 一个不可再分的显示单元长度：富文本标签、占位符、代理对整体算一个。
        /// </summary>
        private static int AtomLength(string text, int index)
        {
            char c = text[index];
            if (c == '<')
            {
                int close = text.IndexOf('>', index + 1);
                if (close > index)
                    return close - index + 1;
            }
            if (c == '{')
            {
                int close = text.IndexOf('}', index + 1);
                if (close > index && close - index <= 64)
                    return close - index + 1;
            }
            if (c == '%' && index + 1 < text.Length)
            {
                int j = index + 1;
                while (j < text.Length && (char.IsDigit(text[j]) || text[j] == '$'))
                    j++;
                if (j < text.Length && (text[j] == 's' || text[j] == 'd' || text[j] == 'i' || text[j] == 'f'))
                    return j - index + 1;
            }
            if (char.IsHighSurrogate(c) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1]))
                return 2;
            return 1;
        }

        private static string Mask(string text, out List<string> tokens)
        {
            tokens = new List<string>();
            var masked = new StringBuilder(text.Length);

            int i = 0;
            while (i < text.Length)
            {
                int atom = AtomLength(text, i);
                char c = text[i];
                bool protect = atom > 1
                    && ((c == '<' && text[i + atom - 1] == '>')
                        || (c == '{' && text[i + atom - 1] == '}')
                        || c == '%');

                if (protect && tokens.Count < PlaceholderCount)
                {
                    masked.Append((char)(PlaceholderBase + tokens.Count));
                    tokens.Add(text.Substring(i, atom));
                    i += atom;
                    continue;
                }

                masked.Append(text, i, atom);
                i += atom;
            }
            return masked.ToString();
        }

        private static string Unmask(string text, List<string> tokens)
        {
            if (tokens.Count == 0)
                return text;

            var result = new StringBuilder(text.Length);
            foreach (char c in text)
            {
                int index = c - PlaceholderBase;
                if (index >= 0 && index < tokens.Count && c <= 0xF8FF)
                    result.Append(tokens[index]);
                else
                    result.Append(c);
            }
            return result.ToString();
        }

        private static string TranslateRaw(
            string text,
            string source,
            string target,
            TranslateSettings settings,
            bool allowAutoSource)
        {
            bool hasKey = !string.IsNullOrEmpty(settings.AppId)
                && !string.IsNullOrEmpty(settings.SecretKey);
            return hasKey
                ? TranslateByApi(text, source, target, settings, allowAutoSource)
                : TranslateByWeb(text, source, target, settings, allowAutoSource);
        }

        private static string TranslateByApi(
            string text,
            string source,
            string target,
            TranslateSettings settings,
            bool allowAutoSource)
        {
            string to = ToBaiduCode(target);
            if (to == null)
            {
                LogFail(settings, $"目标语言 {target} 没有对应的百度语言代码");
                return null;
            }

            string from = ResolveSource(source, allowAutoSource);
            if (from == null)
            {
                LogFail(settings, $"源语言 {source} 没有对应的百度语言代码");
                return null;
            }

            string appId = settings.AppId;
            string secret = settings.SecretKey;
            string salt = Guid.NewGuid().ToString("N").Substring(0, 8);
            string sign = Md5Hex(appId + text + salt + secret);

            var content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["q"] = text,
                ["from"] = from,
                ["to"] = to,
                ["appid"] = appId,
                ["salt"] = salt,
                ["sign"] = sign,
            });

            int timeout = TimeoutMs(settings);
            if (timeout <= 0)
            {
                LogFail(settings, "翻译总时限已到");
                return null;
            }

            try
            {
                using (var cts = new CancellationTokenSource(timeout))
                {
                    HttpResponseMessage resp = Http.PostAsync(BaiduApi, content, cts.Token).GetAwaiter().GetResult();
                    string body = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                    if (Json.TryFrom<BaiduResp>(body, out BaiduResp parsed)
                        && parsed?.trans_result != null && parsed.trans_result.Length > 0)
                    {
                        var parts = new List<string>(parsed.trans_result.Length);
                        foreach (BaiduTrans item in parsed.trans_result)
                        {
                            if (!string.IsNullOrEmpty(item?.dst))
                                parts.Add(item.dst);
                        }
                        if (parts.Count > 0)
                            return string.Join("\n", parts);
                    }

                    if (parsed != null && !string.IsNullOrEmpty(parsed.error_msg))
                        LogFail(settings, $"百度正式 API 返回错误 {parsed.error_code}：{parsed.error_msg}");
                    else
                        LogFail(settings, "百度正式 API 响应解析失败");
                    return null;
                }
            }
            catch (Exception ex)
            {
                LogFail(settings, $"百度正式 API 请求失败：{ex.Message}");
                return null;
            }
        }

        private static string TranslateByWeb(
            string text,
            string source,
            string target,
            TranslateSettings settings,
            bool allowAutoSource)
        {
            if (!settings.WebApiFallback)
            {
                LogFail(settings, "未配置百度 appid/密钥且免 key 模式已关闭");
                return null;
            }

            string to = ToBaiduCode(target);
            if (to == null)
            {
                LogFail(settings, $"目标语言 {target} 没有对应的百度语言代码");
                return null;
            }

            string from = ResolveSource(source, allowAutoSource);
            if (from == null)
            {
                LogFail(settings, $"源语言 {source} 没有对应的百度语言代码");
                return null;
            }

            long ts = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

            object payload = new
            {
                needNewlineCombine = false,
                disableCache = false,
                isAi = false,
                sseStartTime = ts,
                query = text,
                from,
                to,
                reference = "",
                corpusIds = new int[0],
                needPhonetic = false,
                domain = "common",
                detectLang = "",
                isIncognitoAI = false,
                milliTimestamp = ts,
            };

            var content = new StringContent(Json.To(payload), Encoding.UTF8, "application/json");
            string referer = $"https://fanyi.baidu.com/mtpe-individual/transText?query={Uri.EscapeDataString(text)}&lang={from}2{to}";

            int timeout = TimeoutMs(settings);
            if (timeout <= 0)
            {
                LogFail(settings, "翻译总时限已到");
                return null;
            }

            try
            {
                using (var cts = new CancellationTokenSource(timeout))
                {
                    var request = new HttpRequestMessage(HttpMethod.Post, BaiduWebApi);
                    request.Headers.TryAddWithoutValidation("accept", "text/event-stream");
                    request.Headers.TryAddWithoutValidation("acs-token", "400");
                    request.Headers.TryAddWithoutValidation("referer", referer);
                    request.Headers.TryAddWithoutValidation("user-agent", WebUserAgent);
                    request.Content = content;

                    HttpResponseMessage resp = Http.SendAsync(request, cts.Token).GetAwaiter().GetResult();
                    if (!resp.IsSuccessStatusCode)
                    {
                        LogFail(settings, $"百度网页接口 HTTP {(int)resp.StatusCode}");
                        return null;
                    }

                    using (Stream stream = resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult())
                    using (var reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        List<string> parts = null;
                        string lastErr = null;
                        string line;
                        while ((line = reader.ReadLine()) != null)
                        {
                            if (!line.StartsWith("data:", StringComparison.Ordinal))
                                continue;

                            string json = line.Substring(5).Trim();
                            if (json.Length == 0)
                                continue;
                            if (!Json.TryFrom<WebEvt>(json, out WebEvt ev) || ev == null)
                                continue;
                            if (ev.errno != 0)
                            {
                                lastErr = ev.errmsg;
                                break;
                            }
                            if (ev.data != null && ev.data.EventName == "Translating" && ev.data.list != null)
                            {
                                parts ??= new List<string>();
                                foreach (WebList item in ev.data.list)
                                {
                                    if (!string.IsNullOrEmpty(item?.dst))
                                        parts.Add(item.dst);
                                }
                            }
                        }

                        if (parts != null && parts.Count > 0)
                            return string.Join("\n", parts);

                        LogFail(settings, lastErr != null
                            ? $"百度网页接口返回错误：{lastErr}"
                            : "百度网页接口没有返回译文");
                        return null;
                    }
                }
            }
            catch (Exception ex)
            {
                LogFail(settings, $"百度网页接口请求失败：{ex.Message}");
                return null;
            }
        }

        private static string ResolveSource(string source, bool allowAuto)
        {
            if (allowAuto && string.Equals(source, "auto", StringComparison.OrdinalIgnoreCase))
                return "auto";
            return ToBaiduCode(source);
        }

        private static int TimeoutMs(TranslateSettings settings)
        {
            int timeout = Math.Max(500, settings.TimeoutMs);
            if (!settings.DeadlineUtc.HasValue)
                return timeout;

            double remaining = (settings.DeadlineUtc.Value - DateTime.UtcNow).TotalMilliseconds;
            if (remaining <= 0)
                return 0;
            return Math.Min(timeout, Math.Max(1, (int)remaining));
        }

        private static string Md5Hex(string input)
        {
            using (MD5 md5 = MD5.Create())
            {
                byte[] hash = md5.ComputeHash(Encoding.UTF8.GetBytes(input));
                var sb = new StringBuilder(hash.Length * 2);
                foreach (byte b in hash)
                    sb.Append(b.ToString("x2"));
                return sb.ToString();
            }
        }

        private static void LogFail(TranslateSettings settings, string detail)
        {
            DateTime now = DateTime.UtcNow;
            lock (FailLogGate)
            {
                if ((now - _lastFailLogAt).TotalSeconds < FailLogIntervalSeconds)
                    return;
                _lastFailLogAt = now;
            }
            Log.Warn(settings.LogTag ?? "ChatTranslate", $"{detail}（回退原文）");
        }

        private sealed class BaiduTrans
        {
            public string src { get; set; }

            public string dst { get; set; }
        }

        private sealed class BaiduResp
        {
            public string error_code { get; set; }

            public string error_msg { get; set; }

            public BaiduTrans[] trans_result { get; set; }
        }

        private sealed class WebList
        {
            public string dst { get; set; }
        }

        private sealed class WebData
        {
            [JsonProperty("event")]
            public string EventName { get; set; }

            public WebList[] list { get; set; }
        }

        private sealed class WebEvt
        {
            public int errno { get; set; }

            public string errmsg { get; set; }

            public WebData data { get; set; }
        }
    }
}
