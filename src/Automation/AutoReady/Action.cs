// 作用：执行自动准备的自动化动作；不负责触发判定与配置声明。
using System;
using DT_Tools.Game;
using HarmonyLib;
using UnityEngine;

namespace DT_Tools.Automation.AutoReady
{
    internal static class AutoReadyAction
    {
        private const int ReadyButtonIndex = 29;

        public static void Run()
        {
            if (HostGuard.IsHost)
            {
                AutoReadyState.MarkLeft();
                return;
            }

            float delay = Mathf.Max(0f, AutoReadyModule.DelaySeconds);
            if (AutoReadyState.PhaseEnterRealtime < 0f)
                AutoReadyState.PhaseEnterRealtime = Time.realtimeSinceStartup;
            if (Time.realtimeSinceStartup - AutoReadyState.PhaseEnterRealtime < delay)
                return;
            if (HostGuard.IsHost)
            {
                AutoReadyState.MarkLeft();
                return;
            }
            if (Time.realtimeSinceStartup < AutoReadyState.NextTryRealtime)
                return;

            int max = Math.Max(1, AutoReadyModule.MaxAttempts);
            if (AutoReadyState.Attempts >= max)
            {
                AutoReadyState.MarkLeft();
                Log.Warn<AutoReadyModule>($"已达 MaxAttempts={max}，本次进入大厅停止自动准备");
                return;
            }

            var scene = Managers.UI?.SceneUI as UI_GameScene;
            if (scene == null)
            {
                ScheduleRetry();
                return;
            }

            var t = HarmonyLib.Traverse.Create(scene);
            GameObject readyBtn = t.Method("GetObject", new object[] { ReadyButtonIndex }).GetValue<GameObject>();
            if (readyBtn == null || !readyBtn.activeInHierarchy)
            {
                ScheduleRetry();
                return;
            }

            if (scene.IsReady)
            {
                AutoReadyState.MarkLeft();
                Log.Info<AutoReadyModule>("已处于就绪状态");
                return;
            }

            AutoReadyState.Attempts++;
            Log.Info<AutoReadyModule>("正在自动准备（非房主）");
            AccessTools.Method(typeof(UI_GameScene), "OnClickReadyButton")
                ?.Invoke(scene, new object[] { null });
            Log.Info<AutoReadyModule>($"已发送准备（尝试 {AutoReadyState.Attempts}/{max}）");
            AutoReadyState.NextTryRealtime = Time.realtimeSinceStartup + 0.8f;
        }

        private static void ScheduleRetry()
        {
            float interval = Mathf.Max(0.2f, AutoReadyModule.RetryInterval);
            AutoReadyState.NextTryRealtime = Time.realtimeSinceStartup + interval;
            AutoReadyState.Attempts++;
        }
    }
}
