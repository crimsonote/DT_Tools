// 作用：访问 BepInEx ConfigFile 的条目表；不负责配置值与界面。
using System;
using System.Collections.Generic;
using System.Reflection;
using BepInEx.Configuration;

namespace DT_Tools.Api
{
    internal static class ConfigEntriesAccess
    {
        private static FieldInfo _entries;

        /// <summary>取 ConfigFile 的条目字典；结构不符时返回 null。</summary>
        internal static Dictionary<ConfigDefinition, ConfigEntryBase> Of(ConfigFile file)
        {
            if (file == null)
                return null;

            if (_entries == null)
            {
                _entries = typeof(ConfigFile).GetField(
                               "<Entries>k__BackingField",
                               BindingFlags.Instance | BindingFlags.NonPublic)
                           ?? typeof(ConfigFile).GetField(
                               "_entries", BindingFlags.Instance | BindingFlags.NonPublic);
            }

            return _entries?.GetValue(file) as Dictionary<ConfigDefinition, ConfigEntryBase>;
        }
    }
}
