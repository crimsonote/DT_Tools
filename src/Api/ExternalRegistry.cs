// 作用：维护外部模组的注册表并把它们的配置接入 DT；不负责标签位分配与命令。
using System;
using System.Collections.Generic;
using System.Linq;
using BepInEx.Configuration;
using DT_Tools.Core;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Api
{
    internal static class ExternalRegistry
    {
        private static readonly object Gate = new object();
        private static readonly Dictionary<string, ExternalHandle> Handles =
            new Dictionary<string, ExternalHandle>(StringComparer.Ordinal);
        private static readonly Dictionary<string, string> SectionOwners =
            new Dictionary<string, string>(StringComparer.Ordinal);

        internal static ExternalHandle Register(ExternalModDescriptor descriptor)
        {
            if (descriptor == null || string.IsNullOrWhiteSpace(descriptor.Id))
                return new ExternalHandle { Id = "", Error = "缺少模组 Id" };

            lock (Gate)
            {
                if (!Handles.TryGetValue(descriptor.Id, out var handle))
                {
                    handle = new ExternalHandle { Id = descriptor.Id };
                    Handles[descriptor.Id] = handle;
                }
                handle.DisplayName = string.IsNullOrWhiteSpace(descriptor.DisplayName)
                    ? descriptor.Id
                    : descriptor.DisplayName;
                handle.Finish();
                return handle;
            }
        }

        internal static ExternalHandle Attach(ExternalHandle handle, ConfigFile file)
        {
            if (handle == null)
                return null;
            if (file == null)
            {
                handle.Finish("配置对象为空");
                return handle;
            }

            // 写 ConfigFile 与段元数据必须在主线程；Post 在主线程会直接执行。
            CoroutineHost.Post(() =>
            {
                try
                {
                    AttachNow(handle, file);
                    handle.Finish();
                }
                catch (Exception ex)
                {
                    Log.Warn("ExternalConfig", ex, "接入外部配置失败");
                    handle.Finish(ex.Message);
                }
            });
            return handle;
        }

        internal static ConfigEntry<T> Bind<T>(
            ExternalHandle handle, string section, string key, T defaultValue,
            string description, AcceptableValueBase acceptable)
        {
            if (handle == null || string.IsNullOrEmpty(section) || string.IsNullOrEmpty(key))
                return null;

            if (!ClaimSection(handle.Id, section))
            {
                Log.Warn("ExternalConfig", $"段名 {section} 已被其它模组占用，拒绝注册。");
                return null;
            }

            var entry = Engine.Config.Bind(
                section, key, defaultValue, new ConfigDescription(description ?? "", acceptable));
            RegisterSection(handle.Id, section, handle.DisplayName ?? handle.Id);
            return entry;
        }

        internal static void Unregister(ExternalHandle handle)
        {
            if (handle == null)
                return;

            CoroutineHost.Post(() =>
            {
                lock (Gate)
                {
                    Handles.Remove(handle.Id ?? "");
                    var owned = SectionOwners
                        .Where(pair => pair.Value == handle.Id)
                        .Select(pair => pair.Key)
                        .ToList();
                    foreach (var section in owned)
                        SectionOwners.Remove(section);
                }
                Log.Info("ExternalConfig", $"已注销外部模组 {handle.Id} 的页面登记（外部条目本身保留）。");
            });
        }

        private static void AttachNow(ExternalHandle handle, ConfigFile file)
        {
            var dtEntries = ConfigEntriesAccess.Of(Engine.Config);
            var ownEntries = ConfigEntriesAccess.Of(file);
            if (dtEntries == null || ownEntries == null)
                throw new InvalidOperationException("取不到 BepInEx 配置条目表");

            int added = 0;
            foreach (var pair in ownEntries)
            {
                if (dtEntries.ContainsKey(pair.Key))
                    continue;
                dtEntries[pair.Key] = pair.Value;
                added++;
            }

            var sections = ownEntries.Keys
                .Select(definition => definition.Section)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            foreach (var section in sections)
            {
                if (!ClaimSection(handle.Id, section))
                    continue;
                RegisterSection(handle.Id, section, handle.DisplayName ?? handle.Id);
            }

            Log.Info("ExternalConfig",
                $"已接入外部模组 {handle.Id}：{added} 条配置、{sections.Count} 个段。");
        }

        private static bool ClaimSection(string modId, string section)
        {
            lock (Gate)
            {
                if (SectionOwners.TryGetValue(section, out string owner))
                    return owner == modId;
                SectionOwners[section] = modId;
                return true;
            }
        }

        private static void RegisterSection(string modId, string section, string displayName)
        {
            FeatureTag tag = ExternalTagAllocator.Declare(
                modId, ExternalTagAllocator.ExternalGroup, displayName,
                $"外部模组 {displayName} 的配置。");
            Engine.RegisterExternalSection(
                section, tag, FeatureSide.Both, ExternalTagAllocator.ExternalGroup);
        }

        /// <summary>保存配置时把外部条目临时摘出，避免写进 DT_Tools.cfg。</summary>
        internal static void SaveIsolated(ConfigFile config)
        {
            var detached = DetachAll();
            try
            {
                config.Save();
            }
            finally
            {
                Reattach(detached);
            }
        }

        /// <summary>在摘除外部条目的状态下执行一段读取（导出用）。</summary>
        internal static T Isolated<T>(Func<T> action)
        {
            var detached = DetachAll();
            try
            {
                return action();
            }
            finally
            {
                Reattach(detached);
            }
        }

        private static List<KeyValuePair<ConfigDefinition, ConfigEntryBase>> DetachAll()
        {
            var entries = ConfigEntriesAccess.Of(Engine.Config);
            if (entries == null)
                return null;

            List<KeyValuePair<ConfigDefinition, ConfigEntryBase>> detached = null;
            lock (Gate)
            {
                var owned = entries.Keys
                    .Where(definition => SectionOwners.ContainsKey(definition.Section))
                    .ToList();
                foreach (var definition in owned)
                {
                    detached ??= new List<KeyValuePair<ConfigDefinition, ConfigEntryBase>>();
                    detached.Add(new KeyValuePair<ConfigDefinition, ConfigEntryBase>(
                        definition, entries[definition]));
                    entries.Remove(definition);
                }
            }
            return detached;
        }

        private static void Reattach(List<KeyValuePair<ConfigDefinition, ConfigEntryBase>> detached)
        {
            if (detached == null)
                return;

            var entries = ConfigEntriesAccess.Of(Engine.Config);
            if (entries == null)
                return;

            lock (Gate)
            {
                foreach (var pair in detached)
                    entries[pair.Key] = pair.Value;
            }
        }
    }
}
