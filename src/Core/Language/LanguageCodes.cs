// 作用：维护语言代码与游戏 ELanguage 的映射并规范化输入；不负责配置、命令与存储。
using System;
using System.Collections.Generic;

namespace DT_Tools.Core
{
    /// <summary>
    /// 语言代码目录：以游戏 <see cref="Define.ELanguage"/> 为唯一来源，补充 ISO 代码与显示名。
    /// </summary>
    /// <remarks>
    /// 运行时读取 <c>Enum.GetValues</c>，游戏新增语言时自动纳入；静态表只提供代码与显示名。
    /// 未登记的枚举值用枚举名兜底并记 Warning，不抛异常。结果缓存一次，之后只读。
    /// </remarks>
    public static class LanguageCodes
    {
        public sealed class Info
        {
            public Define.ELanguage Value;
            public string Name;
            public string Code;
            public string Display;
        }

        private static readonly (Define.ELanguage Value, string Code, string Display)[] Known =
        {
            (Define.ELanguage.KOR, "ko", "한국어"),
            (Define.ELanguage.ENG, "en", "English"),
            (Define.ELanguage.JPN, "ja", "日本語"),
            (Define.ELanguage.CHS, "zh", "简体中文"),
            (Define.ELanguage.CHT, "zh-TW", "繁體中文"),
            (Define.ELanguage.RUS, "ru", "Русский"),
            (Define.ELanguage.FRA, "fr", "Français"),
            (Define.ELanguage.ESL, "es", "Español"),
            (Define.ELanguage.PTB, "pt-BR", "Português"),
        };

        private static readonly Dictionary<string, string> Aliases =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["jp"] = "ja",
                ["kr"] = "ko",
                ["cn"] = "zh",
                ["tw"] = "zh-TW",
                ["pt"] = "pt-BR",
                ["zh-cn"] = "zh",
                ["zh-tw"] = "zh-TW",
            };

        private static List<Info> _all;
        private static Dictionary<string, Info> _lookup;

        /// <summary>游戏支持的全部语言，顺序与枚举声明一致。</summary>
        public static IReadOnlyList<Info> All
        {
            get
            {
                Ensure();
                return _all;
            }
        }

        /// <summary>按枚举值取语言信息；未登记时返回兜底项。</summary>
        public static Info FromELanguage(Define.ELanguage value)
        {
            Ensure();
            foreach (var info in _all)
            {
                if (info.Value == value)
                    return info;
            }
            return null;
        }

        /// <summary>解析代码、显示名、枚举名或别名；无法识别返回 null。</summary>
        public static Info Find(string text)
        {
            Ensure();
            if (string.IsNullOrWhiteSpace(text))
                return null;

            string key = text.Trim();
            if (_lookup.TryGetValue(key, out var info))
                return info;
            if (Aliases.TryGetValue(key, out string code) && _lookup.TryGetValue(code, out info))
                return info;
            return null;
        }

        /// <summary>规范化成内部代码；无法识别返回 null。</summary>
        public static string Normalize(string text) => Find(text)?.Code;

        private static void Ensure()
        {
            if (_all != null)
                return;

            _all = new List<Info>();
            _lookup = new Dictionary<string, Info>(StringComparer.OrdinalIgnoreCase);

            foreach (Define.ELanguage value in Enum.GetValues(typeof(Define.ELanguage)))
            {
                Info info = null;
                foreach (var known in Known)
                {
                    if (known.Value != value)
                        continue;
                    info = new Info { Value = value, Name = value.ToString(), Code = known.Code, Display = known.Display };
                    break;
                }

                if (info == null)
                {
                    info = new Info
                    {
                        Value = value,
                        Name = value.ToString(),
                        Code = value.ToString().ToLowerInvariant(),
                        Display = value.ToString(),
                    };
                    Log.Warn("Language", $"语言 {value} 未登记 ISO 代码，暂用 {info.Code}。");
                }

                _all.Add(info);
                _lookup[info.Code] = info;
                _lookup[info.Name] = info;
                if (!string.IsNullOrEmpty(info.Display))
                    _lookup[info.Display] = info;
            }

            foreach (var alias in Aliases)
            {
                if (_lookup.TryGetValue(alias.Value, out var target))
                    _lookup[alias.Key] = target;
            }
        }
    }
}
