// 作用：声明启动拆帧功能与补丁共享的反射缓存；不实现补丁与协程逻辑。
using System.Reflection;
using DT_Tools.Core;
using DT_Tools.Core.Attributes;
using HarmonyLib;

namespace DT_Tools.Features.BootProgress
{
    /// <summary>
    /// 大厅启动拆帧：在原生启动初始化链的同步步骤之间插入帧边界，让原版启动进度条刷新。
    /// </summary>
    /// <remarks>
    /// 只改变各步骤的执行帧，不改变顺序与失败路径，也不减少初始化工作。
    /// 关闭在下次启动生效：拆帧进行中关闭不会中断本次协程。
    /// </remarks>
    [PatchFeature(
        "大厅启动拆帧：在原生初始化的同步步骤之间插入帧边界，让原版启动进度条持续刷新。不改变初始化顺序与失败路径，不减少初始化工作；关闭在下次启动生效。",
        defaultEnabled: true,
        side: FeatureSide.Client,
        Tags = FeatureTag.SysRoom,
        Author = "crimsonote")]
    public sealed class BootProgressFeature
    {
        internal static FieldInfo BootLoadingField;
        internal static MethodInfo InitSettingMethod;
        internal static MethodInfo BootVoiceMethod;
        internal static bool Started;

        internal static bool TargetsReady =>
            BootLoadingField != null && InitSettingMethod != null && BootVoiceMethod != null;

        private static void OnPatched()
        {
            // 0.2.4b LobbyScene.cs:67891、67977、68001（ACS-current.cs）
            BootLoadingField = AccessTools.Field(typeof(LobbyScene), "_bootLoading");
            InitSettingMethod = AccessTools.Method(typeof(LobbyScene), "InitSetting");
            BootVoiceMethod = AccessTools.Method(typeof(LobbyScene), "BootVoiceLoginAsync");
            if (!TargetsReady)
            {
                Log.Warn<BootProgressFeature>(
                    $"反射目标缺失（_bootLoading={BootLoadingField != null}，InitSetting={InitSettingMethod != null}，BootVoiceLoginAsync={BootVoiceMethod != null}），本次启动走原方法。");
            }
        }
    }
}
