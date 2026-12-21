<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { API } from '../../api.js';
import IconRefresh from '~icons/tabler/refresh';
import IconTrash from '~icons/tabler/trash';
import IconChevronDown from '~icons/tabler/chevron-down';
import IconChevronRight from '~icons/tabler/chevron-right';
import IconChartBar from '~icons/tabler/chart-bar';
import IconHistory from '~icons/tabler/history';

const players = ref([]);
const recent = ref([]);
const enabled = ref(false);
const isHost = ref(true);
const matchCount = ref(0);
const query = ref('');
const tab = ref('rank');
const expanded = ref(new Set());
const loading = ref(false);
const error = ref('');
const toast = ref(null);

let timer = null;
let toastTimer = null;

function showToast(text, isError = false) {
  toast.value = { text, error: isError };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = null), 2200);
}

async function reload() {
  loading.value = true;
  const data = await API.matchStats(query.value.trim());
  loading.value = false;
  if (data.unauthorized) return;
  if (!data.players) {
    error.value = data.offline ? '无法连接 WebConsole（网络错误）' : (data.error || '读取统计失败');
    return;
  }
  error.value = '';
  enabled.value = !!data.enabled;
  isHost.value = data.isHost !== false;
  matchCount.value = data.matchCount || 0;
  players.value = data.players || [];
  recent.value = data.recent || [];
}

function onSearchInput() {
  clearTimeout(timer);
  timer = setTimeout(reload, 260);
}

function isOpen(steamId) {
  return expanded.value.has(steamId);
}

function toggle(steamId) {
  const next = new Set(expanded.value);
  if (next.has(steamId)) next.delete(steamId);
  else next.add(steamId);
  expanded.value = next;
}

function head(p) {
  return (p.names || []).slice(0, 1);
}

function rest(p) {
  return (p.names || []).slice(1);
}

function pct(rate, denominator) {
  if (!denominator) return '—';
  return (rate * 100).toFixed(1) + '%';
}

function fraction(numerator, denominator) {
  return denominator ? `${numerator}/${denominator}` : '0/0';
}

function dateOf(seconds) {
  if (!seconds) return '—';
  const d = new Date(seconds * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function colorLabel(color) {
  if (color === 'White') return '白';
  if (color === 'Black') return '黑刀';
  if (color === 'Dark') return '黑幕';
  return color;
}

function resultLabel(result) {
  if (result === 'WhiteWin') return '白方胜';
  if (result === 'BlackWin') return '黑方胜';
  if (result === 'MastermindWin') return '黑幕胜';
  if (result === 'Eliminate') return '全灭';
  return result;
}

async function clearAll() {
  if (!confirm('清空全部对局统计？该操作会删除本机 matchstats/stats.json 中的累计数据，且不可恢复。')) return;
  const j = await API.matchStatsClear();
  if (j.unauthorized) return;
  if (!j.ok) {
    showToast(j.error || '清空失败', true);
    return;
  }
  expanded.value = new Set();
  showToast('已清空对局统计');
  await reload();
}

async function removePlayer(p) {
  if (!confirm(`删除「${p.primaryName}」的全部统计？`)) return;
  const j = await API.matchStatsRemove(p.steamId);
  if (j.unauthorized) return;
  if (!j.ok) {
    showToast(j.error || '删除失败', true);
    return;
  }
  showToast('已删除该玩家统计');
  await reload();
}

onMounted(reload);
onUnmounted(() => {
  clearTimeout(timer);
  clearTimeout(toastTimer);
});
</script>

<template>
  <div class="stats-app">
    <div class="toolbar">
      <input
        v-model="query"
        class="search"
        type="search"
        placeholder="搜索曾用 ID / SteamId…"
        @input="onSearchInput"
      >
      <div class="toolbar-right">
        <span class="summary">共 {{ matchCount }} 局 · {{ players.length }} 名玩家</span>
        <button class="tb-btn" title="重新读取统计" @click="reload"><IconRefresh :class="{ spin: loading }" /></button>
        <button class="tb-btn danger" title="清空全部统计" @click="clearAll"><IconTrash /> 清空</button>
      </div>
    </div>

    <div v-if="!isHost" class="note">非房主客户端：阵营由结算包推断；自拔刀按服务端广播的武器架取刀记录判定（与房主口径一致），缺记录时以成就「积极性」兜底（该成就仅发给自拔刀后刀杀过人的玩家）。</div>

    <div v-if="!enabled" class="banner">
      对局统计未开启：在「DT 配置 → MatchStats」把 Enabled 打开，之后每局结束自动记录。
    </div>

    <div v-if="toast" class="toast" :class="{ error: toast.error }">{{ toast.text }}</div>
    <div v-if="error" class="panel-empty">{{ error }}</div>

    <div v-else-if="!players.length" class="panel-empty">
      <IconChartBar class="empty-icon" />
      <div>{{ query.trim() ? '没有匹配的玩家 ID。' : '还没有对局记录。开启功能并打完一局后即可查看。' }}</div>
    </div>

    <div v-else class="board">
      <div class="tabs">
        <button class="tab" :class="{ active: tab === 'rank' }" @click="tab = 'rank'">
          <IconChartBar /> 排行
        </button>
        <button class="tab" :class="{ active: tab === 'recent' }" @click="tab = 'recent'">
          <IconHistory /> 最近对局
        </button>
      </div>

      <template v-if="tab === 'rank'">
        <div class="head-row">
          <span class="c-player">玩家 SteamId</span>
          <span class="c-rate">白方胜率</span>
          <span class="c-rate">黑方胜率</span>
          <span class="c-rate">总胜率</span>
          <span class="c-rate">自拔刀率</span>
          <span class="c-ids">曾用游戏 ID</span>
        </div>

        <div class="rows">
          <div v-for="p in players" :key="p.steamId" class="player-block">
            <div class="row" :class="{ open: isOpen(p.steamId) }" @click="toggle(p.steamId)">
              <span class="c-player">
                <component :is="isOpen(p.steamId) ? IconChevronDown : IconChevronRight" class="chev" />
                <span class="who">
                  <span class="name" :title="p.primaryName">{{ p.primaryName }}</span>
                  <span class="sid">{{ p.steamId }}</span>
                </span>
              </span>
              <span class="c-rate">
                <b>{{ pct(p.whiteRate, p.whiteRounds) }}</b>
                <small>{{ fraction(p.whiteWins, p.whiteRounds) }}</small>
              </span>
              <span class="c-rate">
                <b>{{ pct(p.blackRate, p.blackRounds) }}</b>
                <small>{{ fraction(p.blackWins, p.blackRounds) }}</small>
              </span>
              <span class="c-rate strong">
                <b>{{ pct(p.totalRate, p.rounds) }}</b>
                <small>{{ fraction(p.wins, p.rounds) }}</small>
              </span>
              <span class="c-rate">
                <b>{{ pct(p.selfDrawRate, p.nonMastermindRounds) }}</b>
                <small>{{ fraction(p.selfDrawRounds, p.nonMastermindRounds) }}</small>
              </span>
              <span class="c-ids">
                <span v-for="n in head(p)" :key="n.name" class="chip" :title="`使用 ${n.count} 次`">{{ n.name }}</span>
                <span v-if="p.nameCount > 1" class="chip more">+{{ p.nameCount - 1 }}</span>
              </span>
            </div>

            <div v-if="isOpen(p.steamId)" class="detail">
              <div class="detail-line">
                <span class="detail-key">全部曾用 ID（{{ p.nameCount }}）</span>
                <span class="chips">
                  <span v-for="n in p.names" :key="n.name" class="chip" :title="`${n.name} · ${n.count} 次`">
                    {{ n.name }}<em>{{ n.count }}</em>
                  </span>
                </span>
              </div>
              <div class="detail-line">
                <span class="detail-key">对局</span>
                <span class="detail-val">
                  {{ p.rounds }} 局 / 胜 {{ p.wins }}；白方 {{ p.whiteRounds }} 局（胜 {{ p.whiteWins }}），
                  黑方 {{ p.blackRounds }} 局（胜 {{ p.blackWins }}）；自拔刀 {{ p.selfDrawRounds }} 次 / 非黑幕 {{ p.nonMastermindRounds }} 局
                </span>
              </div>
              <div class="detail-line">
                <span class="detail-key">时间</span>
                <span class="detail-val">首次 {{ dateOf(p.firstSeen) }} · 最近 {{ dateOf(p.lastSeen) }}</span>
                <button class="link-danger" @click.stop="removePlayer(p)">删除该玩家</button>
              </div>
            </div>
          </div>
        </div>
      </template>

      <template v-else>
        <div v-if="!recent.length" class="panel-empty">暂无最近对局明细（可在 MatchStats 配置中调整保留条数）。</div>
        <div v-else class="match-list">
          <div v-for="(m, i) in recent" :key="m.at + ':' + i" class="match">
            <div class="match-head">
              <span class="match-result" :class="m.result">{{ resultLabel(m.result) }}</span>
              <span class="match-time">{{ dateOf(m.at) }}</span>
              <span class="match-count">{{ (m.players || []).length }} 人</span>
            </div>
            <div class="match-players">
              <span
                v-for="pl in m.players"
                :key="pl.steamId"
                class="pchip"
                :class="{ win: pl.win }"
                :title="`${pl.name} · ${colorLabel(pl.color)}${pl.selfDraw ? ' · 自拔刀' : ''}`"
              >
                {{ pl.name }}<em>{{ colorLabel(pl.color) }}{{ pl.selfDraw ? '·自' : '' }}</em>
              </span>
            </div>
          </div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.stats-app { display: flex; flex-direction: column; height: 100%; background: var(--surface-0); position: relative; min-height: 0; }

.toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 14px; background: var(--surface-1); border-bottom: 1px solid var(--line);
  flex-shrink: 0; flex-wrap: wrap;
}
.search {
  flex: 1 1 240px; max-width: 420px;
  background: var(--surface-0); border: 1px solid var(--line); border-radius: var(--radius-sm);
  color: var(--text-0); font-size: 12.5px; padding: 7px 10px; outline: none;
}
.search:focus { border-color: var(--accent-cyan-dim); }
.toolbar-right { display: flex; align-items: center; gap: 6px; }
.summary { font-size: 11.5px; color: var(--text-2); margin-right: 4px; white-space: nowrap; }
.tb-btn {
  display: flex; align-items: center; gap: 5px;
  background: var(--surface-2); border: 1px solid var(--line); border-radius: var(--radius-sm);
  color: var(--text-1); font-size: 11.5px; padding: 6px 10px; cursor: pointer; white-space: nowrap;
}
.tb-btn svg { width: 13px; height: 13px; }
.tb-btn:hover { color: var(--text-0); border-color: var(--line-strong); }
.tb-btn.danger:hover { color: var(--accent-red); border-color: var(--accent-red); }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.banner {
  margin: 8px 14px 0; padding: 8px 10px;
  background: rgba(245, 197, 66, 0.1); border: 1px solid rgba(245, 197, 66, 0.35);
  border-radius: var(--radius-sm); color: var(--accent-amber); font-size: 11.5px; flex-shrink: 0;
}

.note {
  margin: 8px 14px 0; padding: 6px 10px;
  background: rgba(39, 127, 255, 0.08); border: 1px solid rgba(39, 127, 255, 0.28);
  border-radius: var(--radius-sm); color: #9fc6ff; font-size: 11px; flex-shrink: 0;
}

.toast {
  position: absolute; top: 54px; right: 16px; z-index: 100;
  background: var(--surface-2); border: 1px solid var(--accent-cyan-dim); border-radius: var(--radius-sm);
  padding: 7px 12px; font-size: 12px; color: var(--text-0);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
}
.toast.error { border-color: var(--accent-red); color: var(--accent-red); }

.panel-empty {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; color: var(--text-2); font-size: 12.5px; text-align: center; padding: 30px;
}
.empty-icon { width: 30px; height: 30px; opacity: 0.5; }

.board { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.tabs { display: flex; gap: 4px; padding: 8px 14px 0; flex-shrink: 0; }
.tab {
  display: flex; align-items: center; gap: 5px;
  background: transparent; border: 1px solid transparent; border-bottom: 2px solid transparent;
  color: var(--text-2); font-size: 12px; padding: 6px 10px; cursor: pointer;
}
.tab svg { width: 13px; height: 13px; }
.tab.active { color: var(--shell-glow); border-bottom-color: var(--accent-cyan-dim); }

.head-row, .row {
  display: grid;
  grid-template-columns: minmax(150px, 1.5fr) repeat(4, minmax(84px, 0.85fr)) minmax(140px, 1.3fr);
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
}
.head-row {
  font-size: 11px; color: var(--text-2); text-transform: none;
  border-bottom: 1px solid var(--line); flex-shrink: 0; padding-top: 10px;
}
.rows { flex: 1; overflow-y: auto; min-height: 0; }
.player-block { border-bottom: 1px solid var(--line); }
.row { cursor: pointer; font-size: 12.5px; }
.row:hover { background: rgba(150, 225, 255, 0.05); }
.row.open { background: rgba(150, 225, 255, 0.06); }

.c-player { display: flex; align-items: center; gap: 6px; min-width: 0; }
.chev { width: 13px; height: 13px; color: var(--text-2); flex-shrink: 0; }
.who { display: flex; flex-direction: column; min-width: 0; }
.name { color: var(--text-0); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sid { font-family: var(--font-mono); font-size: 10.5px; color: var(--text-2); }

.c-rate { display: flex; flex-direction: column; gap: 1px; }
.c-rate b { font-family: var(--font-mono); font-size: 12.5px; color: var(--text-0); font-weight: 600; }
.c-rate small { font-family: var(--font-mono); font-size: 10px; color: var(--text-2); }
.c-rate.strong b { color: var(--shell-glow); }

.c-ids { display: flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; }
.chip {
  display: inline-flex; align-items: center; gap: 4px;
  background: var(--surface-2); border: 1px solid var(--line);
  border-radius: 10px; padding: 1px 8px;
  font-size: 10.5px; color: var(--text-1);
  max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.chip.more { color: var(--shell-glow); border-color: var(--accent-cyan-dim); }
.chip em { font-style: normal; font-family: var(--font-mono); font-size: 9.5px; color: var(--text-2); }

.detail {
  padding: 4px 14px 12px 33px; display: flex; flex-direction: column; gap: 6px;
  font-size: 11.5px; color: var(--text-1); background: rgba(6, 12, 18, 0.35);
}
.detail-line { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.detail-key { color: var(--text-2); font-size: 11px; min-width: 92px; }
.detail-val { color: var(--text-1); }
.chips { display: flex; flex-wrap: wrap; gap: 4px; }
.link-danger {
  margin-left: auto; background: transparent; border: none; color: var(--accent-red);
  font-size: 11px; cursor: pointer; padding: 0;
}
.link-danger:hover { text-decoration: underline; }

.match-list { flex: 1; overflow-y: auto; min-height: 0; padding: 4px 14px 14px; display: flex; flex-direction: column; gap: 8px; }
.match { border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 8px 10px; background: var(--surface-1); }
.match-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
.match-result { font-size: 11.5px; color: var(--text-0); font-weight: 600; }
.match-result.WhiteWin { color: var(--accent-green); }
.match-result.BlackWin, .match-result.MastermindWin { color: var(--accent-red); }
.match-time, .match-count { font-size: 10.5px; color: var(--text-2); font-family: var(--font-mono); }
.match-players { display: flex; flex-wrap: wrap; gap: 4px; }
.pchip {
  display: inline-flex; align-items: center; gap: 4px;
  background: var(--surface-2); border: 1px solid var(--line); border-radius: 10px;
  padding: 1px 8px; font-size: 10.5px; color: var(--text-2);
}
.pchip.win { color: var(--text-0); border-color: rgba(71, 212, 185, 0.45); }
.pchip em { font-style: normal; font-size: 9.5px; color: var(--text-2); }
</style>
