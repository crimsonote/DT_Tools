<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { API } from '../../api.js';
import IconRefresh from '~icons/tabler/refresh';
import IconGavel from '~icons/tabler/gavel';
import IconSearch from '~icons/tabler/search';

const entries = ref([]);
const total = ref(0);
const lastUpdated = ref(0);
const refreshing = ref(false);
const enabled = ref(true);
const fetchError = ref('');
const steamId = ref('');
const selfListed = ref(false);
const selfExpiresAt = ref(0);
const query = ref('');
const loading = ref(false);

let poll = null;

async function reload() {
  loading.value = true;
  const data = await API.banBoard();
  loading.value = false;
  if (data.unauthorized) return;
  if (!data.ok) {
    fetchError.value = data.error || '读取封禁名单失败';
    return;
  }
  fetchError.value = data.error || '';
  enabled.value = data.enabled !== false;
  refreshing.value = !!data.refreshing;
  total.value = data.total || 0;
  lastUpdated.value = data.lastUpdated || 0;
  steamId.value = data.steamId ? String(data.steamId) : '';
  selfListed.value = !!data.selfListed;
  selfExpiresAt.value = data.selfExpiresAt || 0;
  entries.value = data.entries || [];
}

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return entries.value;
  return entries.value.filter((e) => String(e.steamId).includes(q));
});

function fmtTime(unix) {
  if (!unix) return '—';
  const d = new Date(unix * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function remain(expiresAt) {
  const ms = expiresAt * 1000 - Date.now();
  if (ms <= 0) return '已解封';
  const mins = Math.floor(ms / 60000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (days > 0) return `${days} 天 ${hours} 时`;
  if (hours > 0) return `${hours} 时 ${m} 分`;
  return `${m} 分`;
}

function updatedAtText() {
  if (!lastUpdated.value) return '尚未拉取';
  const ago = Math.floor((Date.now() / 1000 - lastUpdated.value) / 60);
  if (ago <= 0) return '刚刚';
  if (ago < 60) return `${ago} 分钟前`;
  return fmtTime(lastUpdated.value);
}

onMounted(() => {
  reload();
  poll = setInterval(reload, 5000);
});
onUnmounted(() => clearInterval(poll));
</script>

<template>
  <div class="banboard-app">
    <div class="toolbar">
      <div class="search-box">
        <IconSearch class="search-icon" />
        <input v-model="query" class="search" type="search" placeholder="搜索 SteamId…">
      </div>
      <div class="toolbar-right">
        <span class="summary">名单 {{ total }} 人 · 展示 {{ filtered.length }} · 更新于 {{ updatedAtText() }}</span>
        <span v-if="refreshing" class="pill refreshing">拉取中…</span>
        <span v-else-if="selfListed" class="pill self-banned" :title="`到期 ${fmtTime(selfExpiresAt)}`">我在榜 · 剩 {{ remain(selfExpiresAt) }}</span>
        <button class="tb-btn" title="等待下一轮自动刷新（间隔见配置）" @click="reload">
          <IconRefresh :class="{ spin: loading || refreshing }" />
        </button>
      </div>
    </div>

    <div v-if="!enabled" class="banner">
      封神榜未开启：在「DT 配置 → BanBoard」把 Enabled 打开后自动拉取名单。
    </div>
    <div v-if="fetchError" class="banner warn">{{ fetchError }}</div>

    <div v-if="!entries.length" class="panel-empty">
      <IconGavel class="empty-icon" />
      <div>{{ query.trim() ? '没有匹配的 SteamId。' : '名单为空或尚未拉取。官方把封禁名单放在 Steam 排行榜「BanList」上，开启功能后自动分页下载。' }}</div>
    </div>

    <div v-else class="board">
      <div class="head-row">
        <span class="c-idx">#</span>
        <span class="c-sid">SteamId</span>
        <span class="c-state">状态</span>
        <span class="c-expire">封禁到期</span>
        <span class="c-remain">剩余</span>
      </div>
      <div class="rows">
        <div v-for="(e, i) in filtered" :key="e.steamId" class="row" :class="{ self: String(e.steamId) === steamId }">
          <span class="c-idx">{{ i + 1 }}</span>
          <span class="c-sid">
            <a
              class="sid-link"
              :href="'https://steamcommunity.com/profiles/' + e.steamId"
              target="_blank"
              rel="noopener"
              :title="'打开 Steam 资料：' + e.steamId"
            >{{ e.steamId }}</a>
            <span v-if="String(e.steamId) === steamId" class="chip me">我</span>
          </span>
          <span class="c-state">
            <span class="pill" :class="e.expired ? 'expired' : 'active'">{{ e.expired ? '已过期' : '生效中' }}</span>
          </span>
          <span class="c-expire">{{ fmtTime(e.expiresAt) }}</span>
          <span class="c-remain">{{ remain(e.expiresAt) }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 组件内语义别名：映射到 webui/src/styles/tokens.css 的真实 token */
.banboard-app {
  --text-3: var(--text-2);
  --accent: var(--accent-cyan);
  --danger: var(--accent-red);
  --danger-weak: rgba(255, 82, 82, 0.16);
  --line-weak: var(--line);
  --warn: var(--accent-amber);
}

.banboard-app { display: flex; flex-direction: column; height: 100%; background: var(--surface-0); position: relative; min-height: 0; }

.toolbar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 14px; background: var(--surface-1); border-bottom: 1px solid var(--line);
  flex-shrink: 0; flex-wrap: wrap;
}
.search-box { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 180px; max-width: 340px; }
.search-icon { width: 15px; height: 15px; color: var(--text-3); flex-shrink: 0; }
.search {
  flex: 1; min-width: 0; padding: 6px 10px; border: 1px solid var(--line);
  border-radius: 8px; background: var(--surface-2); color: var(--text-1); font-size: 13px; outline: none;
}
.search:focus { border-color: var(--accent); }
.toolbar-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.summary { color: var(--text-3); font-size: 12px; white-space: nowrap; }

.tb-btn {
  display: inline-flex; align-items: center; gap: 6px; padding: 6px 9px;
  border: 1px solid var(--line); border-radius: 8px; background: var(--surface-2);
  color: var(--text-1); cursor: pointer; font-size: 12px;
}
.tb-btn:hover { background: var(--surface-3); }
.tb-btn svg { width: 14px; height: 14px; }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.pill { display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px; font-size: 12px; white-space: nowrap; }
.pill.refreshing { background: var(--surface-3); color: var(--text-2); }
.pill.active { background: var(--danger-weak); color: var(--danger); }
.pill.expired { background: var(--surface-3); color: var(--text-3); }
.pill.self-banned { background: var(--danger-weak); color: var(--danger); font-weight: 600; }

.banner { margin: 10px 14px 0; padding: 9px 12px; border-radius: 10px; background: var(--surface-2); border: 1px solid var(--line); color: var(--text-2); font-size: 12px; }
.banner.warn { border-color: var(--warn, var(--line)); color: var(--text-1); }

.panel-empty {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 10px; color: var(--text-3); font-size: 13px; padding: 24px; text-align: center;
}
.empty-icon { width: 34px; height: 34px; opacity: 0.5; }

.board { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.head-row, .row {
  display: grid; grid-template-columns: 44px minmax(150px, 1.4fr) 84px 1fr 96px;
  gap: 8px; align-items: center; padding: 7px 14px;
}
.head-row { border-bottom: 1px solid var(--line); color: var(--text-3); font-size: 12px; flex-shrink: 0; padding-top: 10px; padding-bottom: 10px; }
.rows { flex: 1; overflow-y: auto; min-height: 0; }
.row { border-bottom: 1px solid var(--line-weak, var(--line)); font-size: 13px; color: var(--text-1); }
.row:hover { background: var(--surface-1); }
.row.self { background: var(--danger-weak); }
.c-sid { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sid-link { font-family: var(--font-mono); color: var(--accent-cyan); text-decoration: none; cursor: pointer; }
.sid-link:hover { text-decoration: underline; }
.c-expire, .c-remain { color: var(--text-2); font-size: 12px; white-space: nowrap; }
.chip { display: inline-flex; padding: 1px 7px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-size: 11px; margin-left: 6px; }
.chip.me { background: var(--danger-weak); color: var(--danger); }
</style>
