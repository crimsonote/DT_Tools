// 作用：从服务端地图数据建立 AI 粗粒度地图索引；不负责物理寻路、移动或路径消费。
using Server.Game;

namespace DT_Tools.Game.AiPlayers
{
    /// <summary>粗粒度地图索引与游戏地图数据之间的桥。</summary>
    internal static class AiNavigator
    {
        private static AiGrid _grid;
        private static object _mapArray;

        public static AiGrid Grid
        {
            get
            {
                if (_grid == null || !ReferenceEquals(_mapArray, Managers.Data?.MapArray))
                    Ensure();
                return _grid;
            }
        }

        private static void Ensure()
        {
            var data = Managers.Data;
            if (data == null || data.MapData == null || data.MapArray == null || data.MapArray.Count == 0)
            {
                _grid = null;
                _mapArray = null;
                return;
            }
            _mapArray = data.MapArray;
            _grid = AiGrid.FromMap(data.MapArray, data.MapData.MapOffset?.X ?? 0f, data.MapData.MapOffset?.Y ?? 0f);
        }
    }
}
