/**
 * 平板表情图：文件名 = 游戏表情编号（Emotion_<id>_eng.sprite 导出的 PNG）。
 * 图片由构建期 Vite 静态收集，运行时按编号取 URL。
 */
const files = import.meta.glob('./emoticons/*.png', { eager: true, query: '?url', import: 'default' });

export function emoteSrc(id) {
  return files[`./emoticons/${id}.png`] || '';
}
