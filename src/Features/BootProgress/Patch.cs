// 作用：接管大厅启动初始化链并按帧推进；不减少初始化工作，不改变步骤顺序。
using System.Collections;
using System.Threading.Tasks;
using DT_Tools.Core;
using HarmonyLib;
using UnityEngine;

namespace DT_Tools.Features.BootProgress
{
    /// <summary>
    /// 在 <c>LobbyScene.OnAssetsLoaded</c> 前接管初始化链，按原顺序逐帧执行。
    /// </summary>
    /// <remarks>
    /// 依据 0.2.4b LobbyScene.cs:67968-67999（ACS-current.cs）复制调用序列，只增加帧边界。
    /// </remarks>
    [HarmonyPatch(typeof(LobbyScene), "OnAssetsLoaded")]
    internal static class BootProgressPatch
    {
        [HarmonyPrefix]
        private static bool Prefix(LobbyScene __instance, Define.ELanguage getLanguage)
        {
            if (!Engine.Enabled<BootProgressFeature>()) return true;
            if (BootProgressFeature.Started) return false;
            if (!BootProgressFeature.TargetsReady) return true;

            // 先占位再启动：协程会同步执行到首个 yield，期间不得再次进入。
            BootProgressFeature.Started = true;
            Log.Info<BootProgressFeature>("已接管大厅启动初始化链，按原生步骤逐帧执行。");
            __instance.StartCoroutine(Run(__instance, getLanguage));
            return false;
        }

        private static IEnumerator Run(LobbyScene scene, Define.ELanguage getLanguage)
        {
            UI_BootLoading bootLoading =
                BootProgressFeature.BootLoadingField.GetValue(scene) as UI_BootLoading;

            // 0.2.4b LobbyScene.cs:67970-67973：语言资源在本方法前已加载，Language setter 直接返回。
            bootLoading?.SetStep(UI_BootLoading.EBootStep.Data, 0.55f);
            Managers.Resource.IsInit = true;
            Managers.Language = getLanguage;
            Managers.Data.Init();
            yield return null;

            // 0.2.4b LobbyScene.cs:67974-67975
            FontFallbackInitializer.EnsureAllUserScripts(getLanguage);
            bootLoading?.SetProgress(0.65f);
            yield return null;

            // 0.2.4b LobbyScene.cs:67976-67980
            Managers.Sound.Init();
            BootProgressFeature.InitSettingMethod.Invoke(scene, null);
            PlayerPrefs.SetInt("SETTING_LANGUAGE", (int)getLanguage);
            PlayerPrefs.Save();
            bootLoading?.SetStep(UI_BootLoading.EBootStep.Steam, 0.72f);
            yield return null;

            // 0.2.4b LobbyScene.cs:67981-67990
            Managers.Steam.Init();
            if (!Managers.Steam.IsInitialized)
            {
                Log.Error<BootProgressFeature>("Steam 初始化失败，启动流程停止；与原方法一致，不淡出进度条。");
                yield break;
            }
            bootLoading?.SetStep(UI_BootLoading.EBootStep.Account, 0.8f);
            Managers.Save.Init();
            Managers.Save.EnsureCharacterStats();
            Managers.Inventory.Init();
            yield return null;

            // 0.2.4b LobbyScene.cs:67991-67992
            bootLoading?.SetStep(UI_BootLoading.EBootStep.Network, 0.85f);
            Managers.Network.InitP2P();
            yield return null;

            // 0.2.4b LobbyScene.cs:67993
            Managers.UI.ShowSceneUI<UI_LobbyScene>();
            yield return null;

            // 0.2.4b LobbyScene.cs:67994、68001-68023：步骤文本与失败重连都在原方法里。
            Task voiceTask = BootProgressFeature.BootVoiceMethod.Invoke(scene, null) as Task;
            while (voiceTask != null && !voiceTask.IsCompleted)
                yield return null;
            if (voiceTask != null && voiceTask.IsFaulted)
            {
                Log.Exception<BootProgressFeature>(voiceTask.Exception, "语音启动失败，不淡出进度条");
                yield break;
            }

            // 0.2.4b LobbyScene.cs:67995-67998
            Task fadeTask = bootLoading?.CompleteAndFadeOutAsync();
            while (fadeTask != null && !fadeTask.IsCompleted)
                yield return null;
            if (fadeTask != null && fadeTask.IsFaulted)
            {
                Log.Exception<BootProgressFeature>(fadeTask.Exception, "进度条淡出失败");
                yield break;
            }

            Log.Info<BootProgressFeature>("大厅启动初始化链执行完成。");
        }
    }
}
