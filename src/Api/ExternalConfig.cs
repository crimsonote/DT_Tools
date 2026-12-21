// 作用：为外部模组提供配置段与标签注册入口；不负责命令与界面。
using BepInEx.Configuration;
using DT_Tools.Core.Attributes;

namespace DT_Tools.Api
{
    /// <summary>外部模组的注册句柄。</summary>
    /// <remarks>
    /// <see cref="IsReady"/> 为 true 表示注册/接入已完成；<see cref="Error"/> 非空表示失败原因。
    /// <see cref="Completed"/> 可能在调用线程或主线程触发，回调内不要做重活。
    /// </remarks>
    public sealed class ExternalHandle
    {
        public string Id;
        public bool IsReady;
        public string Error;
        internal string DisplayName;
        public event global::System.Action<ExternalHandle> Completed;

        internal void Finish(string error = null)
        {
            Error = error;
            IsReady = error == null;
            Completed?.Invoke(this);
        }
    }

    /// <summary>外部模组的描述信息。</summary>
    public sealed class ExternalModDescriptor
    {
        public string Id;
        public string DisplayName;
        public string Author;
        public string[] SectionOrder;
    }

    /// <summary>
    /// 外部配置注册门面：配置段、条目与标签都由它统一登记。
    /// </summary>
    /// <remarks>
    /// 本类型由 DT_Tools 提供，外部模组通过反射调用，保持零编译依赖。
    /// 同步方法（<see cref="Bind{T}"/>、<see cref="DeclareTag"/>、<see cref="TryGetTag"/>）可立即使用返回值；
    /// 异步方法（<see cref="Attach"/>、<see cref="Unregister"/>）把写操作排队到主线程。
    /// </remarks>
    public static class ExternalConfig
    {
        /// <summary>注册或更新一个外部模组。</summary>
        public static ExternalHandle Register(ExternalModDescriptor descriptor)
            => ExternalRegistry.Register(descriptor);

        /// <summary>把外部已有的 ConfigFile 条目接入 DT 配置页（异步，主线程应用）。</summary>
        public static ExternalHandle Attach(ExternalHandle handle, ConfigFile file)
            => ExternalRegistry.Attach(handle, file);

        /// <summary>由 DT 托管创建一条配置（同步返回，外部可立即读值）。</summary>
        public static ConfigEntry<T> Bind<T>(
            ExternalHandle handle, string section, string key, T defaultValue,
            string description = null, AcceptableValueBase acceptable = null)
            => ExternalRegistry.Bind(handle, section, key, defaultValue, description, acceptable);

        /// <summary>注册一个标签；DT 自动分配空余位并写入标签目录。</summary>
        public static FeatureTag DeclareTag(
            ExternalHandle handle, string key, string group, string label, string description)
            => ExternalTagAllocator.Declare(key, group, label, description);

        /// <summary>查询已注册的标签位。</summary>
        public static bool TryGetTag(string key, out FeatureTag tag)
            => ExternalTagAllocator.TryGet(key, out tag);

        /// <summary>注销一个外部模组（异步）。</summary>
        public static void Unregister(ExternalHandle handle)
            => ExternalRegistry.Unregister(handle);
    }
}
