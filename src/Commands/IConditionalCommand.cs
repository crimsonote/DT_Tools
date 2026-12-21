// 作用：定义命令的可选注册条件；不负责命令执行。
namespace DT_Tools.Commands
{
    /// <summary>
    /// 可关闭注册的命令实现本接口；<see cref="CommandRegistry.Load"/> 在
    /// <see cref="IsAvailable"/> 为 false 时跳过注册。
    /// </summary>
    public interface IConditionalCommand
    {
        /// <summary>当前是否注册该命令。</summary>
        bool IsAvailable { get; }
    }
}
