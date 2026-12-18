// 作用：判定自动准备的自动化触发条件；不负责动作执行与配置声明。
using DT_Tools.Game;
using Protocol;

namespace DT_Tools.Automation.AutoReady
{
    internal static class AutoReadyTrigger
    {
        public static void Tick()
        {
            if (!GameState.TryGetState(out EGameState state))
                return;

            if (state != AutoReadyState.LastState)
            {
                if (state == EGameState.Lobby)
                {
                    if (HostGuard.IsHost)
                        AutoReadyState.MarkLeft();
                    else
                        AutoReadyState.BeginLobby();
                }
                else if (AutoReadyState.LastState == EGameState.Lobby)
                {
                    AutoReadyState.MarkLeft();
                }
                AutoReadyState.LastState = state;
            }

            if (state == EGameState.Lobby && !AutoReadyState.Done)
                AutoReadyAction.Run();
        }
    }
}
