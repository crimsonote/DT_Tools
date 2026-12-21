// 作用：为外部模组分配标签位并追加标签目录；不负责配置段与界面。
using System;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.CompilerServices;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Api
{
    internal static class ExternalTagAllocator
    {
        internal const string ExternalGroup = "外部程序";

        private static readonly object Gate = new object();
        private static readonly Dictionary<string, FeatureTag> Declared =
            new Dictionary<string, FeatureTag>(StringComparer.Ordinal);

        // FeatureTagCatalog.AllBits 是 static readonly：Mono 的 JIT 可能把它当常量，
        // 反射写回后直接读仍是旧值，导致两次分配拿到同一位、两个模组串标签。
        // 分配器是进程内唯一实现，自己记一份已分配集合即可。
        private static ulong _allocated;

        /// <summary>注册标签：已存在返回原位，否则从空余位分配并写入目录。</summary>
        internal static FeatureTag Declare(string key, string group, string label, string description)
        {
            if (string.IsNullOrWhiteSpace(key))
                return FeatureTag.None;

            lock (Gate)
            {
                if (Declared.TryGetValue(key, out var existing))
                    return existing;

                FeatureTag tag = Allocate();
                if (tag == FeatureTag.None)
                {
                    Log.Warn("ExternalConfig", "标签位已用尽，外部模组的段将不带标签。");
                    return FeatureTag.None;
                }

                try
                {
                    AppendEntry(tag, key,
                        string.IsNullOrWhiteSpace(group) ? ExternalGroup : group,
                        string.IsNullOrWhiteSpace(label) ? key : label,
                        description ?? "");
                }
                catch (Exception ex)
                {
                    Log.Warn("ExternalConfig", ex, "写入标签目录失败");
                    return FeatureTag.None;
                }

                Declared[key] = tag;
                return tag;
            }
        }

        /// <summary>查询已注册的标签位。</summary>
        internal static bool TryGet(string key, out FeatureTag tag)
        {
            lock (Gate)
                return Declared.TryGetValue(key ?? "", out tag);
        }

        /// <summary>从 bit 0 起找第一个未被占用的位；不设固定起点。</summary>
        private static FeatureTag Allocate()
        {
            // Mono 的 FieldInfo.GetValue 不触发 beforefieldinit 静态构造，先显式跑一次。
            RuntimeHelpers.RunClassConstructor(typeof(FeatureTagCatalog).TypeHandle);

            ulong used = FeatureTagCatalog.AllBits | _allocated;
            for (int i = 0; i < 64; i++)
            {
                ulong bit = 1UL << i;
                if ((used & bit) == 0)
                {
                    _allocated |= bit;
                    return (FeatureTag)bit;
                }
            }
            return FeatureTag.None;
        }

        private static void AppendEntry(
            FeatureTag tag, string key, string group, string label, string description)
        {
            Type catalog = typeof(FeatureTagCatalog);
            Type entryType = catalog.GetNestedType("Entry", BindingFlags.Public);
            FieldInfo entriesField = catalog.GetField(
                "Entries", BindingFlags.Public | BindingFlags.Static);
            FieldInfo allBitsField = catalog.GetField(
                "AllBits", BindingFlags.Public | BindingFlags.Static);
            if (entryType == null || entriesField == null)
                throw new InvalidOperationException("标签目录结构不符");

            var current = entriesField.GetValue(null) as Array;
            if (current == null)
                throw new InvalidOperationException("标签目录尚未初始化");

            Array grown = Array.CreateInstance(entryType, current.Length + 1);
            Array.Copy(current, grown, current.Length);

            object entry = Activator.CreateInstance(entryType);
            entryType.GetField("Tag")?.SetValue(entry, tag);
            entryType.GetField("Key")?.SetValue(entry, key);
            entryType.GetField("Group")?.SetValue(entry, group);
            entryType.GetField("Label")?.SetValue(entry, label);
            entryType.GetField("Description")?.SetValue(entry, description);
            grown.SetValue(entry, current.Length);

            // 字段是 static readonly；Mono 下反射赋值可行，与外部模组此前的做法一致。
            entriesField.SetValue(null, grown);
            allBitsField?.SetValue(null, FeatureTagCatalog.AllBits | _allocated);
        }
    }
}
