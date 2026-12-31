// 作用：提供命令行与中间层接口；按个人视图整理庭审输入。
import { personalSightings } from './witness.js';
// dttool 命令行：serve（中间层 HTTP 服务，委托 core/AiRuntime）与 register/list/remove/observe/plan/act/
// meeting/status/say/photo/proposition/vote/prompt 等子命令。默认通过 HTTP 访问中间层（AI_PLAYER_URL，
// 默认 http://127.0.0.1:3170）；测试可注入 api。输出支持人类可读与 --json。
// 不写任何绝对路径：地址/端口/路径全部来自命令行参数或环境变量。

import http from 'node:http';
import { createHttpApi, TOOLS, SERVER_VERSION, DEFAULT_SERVER_URL } from './mcp.js';
import { analyzeMeeting, formatMeetingReport, DEFAULT_RULES } from './meeting.js';
import { normalizeRole } from './evidence.js';
import { buildPromptBundle, estimateTokens } from './prompts.js';
import { AgentMiddleware } from './agent-middleware.js';
import { buildGoalTask } from './goal-planner.js';
import { AutoMissionDispatcher } from './auto-mission.js';
import { runAutoRound } from './auto-round.js';

const CLI_VERSION = SERVER_VERSION;

const COMMAND_ALIASES = Object.freeze({
  reg: 'register', add: 'register',
  ls: 'list', ais: 'list',
  rm: 'remove', unregister: 'remove', delete: 'remove',
  obs: 'observe',
  meet: 'meeting',
  st: 'status',
  prop: 'proposition',
  context: 'prompt',
  '-h': 'help', '--help': 'help',
});

const NUMERIC_FLAGS = new Set([
  'port', 'priority', 'tokens', 'recent', 'recentLimit', 'time', 'room', 'player', 'character', 'target',
  'targetId', 'characterId', 'record-time', 'recordTime', 'room-id', 'roomId', 'player-id', 'playerId', 'photo-id', 'photoId', 'shot-id', 'shotId',
  'since', 'timeout', 'poll-ms', 'pollMs', 'max-seconds', 'maxSeconds',
]);
const BOOL_FLAGS = new Set([
  'json', 'pretty', 'help', 'version', 'once', 'stdin', 'auto-ready', 'autoReady', 'remote', 'prompt',
  'dry-run', 'quiet', 'no-validate', 'skip', 'pause', 'resume', 'validate',
  'fast-test', 'fastTest', 'auto-test-missions', 'autoTestMissions', 'no-register', 'noRegister',
]);

function coerceFlag(key, raw) {
  if (BOOL_FLAGS.has(key)) return raw === 'true' || raw === true;
  if (NUMERIC_FLAGS.has(key)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : raw;
  }
  return raw;
}

/** 解析 argv（不含 node 与脚本路径）：`--key value` / `--key=value` / 布尔开关 / 位置参数。 */
export function parseArgv(argv = []) {
  const flags = {};
  const positionals = [];
  let i = 0;
  while (i < argv.length) {
    const a = String(argv[i]);
    if (a === '--') { positionals.push(...argv.slice(i + 1)); break; }
    if (a === '-h') { flags.help = true; i++; continue; }
    if (a === '-v') { flags.version = true; i++; continue; }
    if (a.startsWith('--') && a.length > 2) {
      let key = a.slice(2);
      let val;
      const eq = key.indexOf('=');
      if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
      if (key.startsWith('no-') && val === undefined) {
        const base = key.slice(3);
        if (['validate', 'color', 'pretty', 'stdin', 'register'].includes(base)) { flags[base] = false; i++; continue; }
      }
      if (val !== undefined) { flags[key] = coerceFlag(key, val); i++; continue; }
      if (BOOL_FLAGS.has(key)) { flags[key] = true; i++; continue; }
      const next = argv[i + 1];
      if (next === undefined || (String(next).startsWith('--') && String(next).length > 2)) { flags[key] = true; i++; continue; }
      flags[key] = coerceFlag(key, String(next)); i += 2; continue;
    }
    if (/^-[A-Za-z]$/.test(a)) { flags[a.slice(1)] = true; i++; continue; }
    positionals.push(a); i++;
  }
  let command = positionals.length ? positionals[0] : (flags.version ? 'version' : 'help');
  command = COMMAND_ALIASES[command] || command;
  return {
    command,
    positionals: positionals.slice(1),
    rawPositionals: positionals,
    flags,
    json: Boolean(flags.json),
    help: Boolean(flags.help) || command === 'help',
  };
}

function envOf(env) {
  return env && typeof env === 'object' ? env : process.env;
}

/** 快速测试模式只压缩中间层轮询等待；角色速度、交互锁与服务端等待仍由模组和游戏决定。 */
export function isFastTestEnabled(env = process.env, flags = {}) {
  return flags.fastTest === true
    || flags['fast-test'] === true
    || String(env?.AI_PLAYER_FAST_TEST ?? '').toLowerCase() === 'true'
    || env?.AI_PLAYER_FAST_TEST === '1';
}

/** 生成快速测试模式的运行时选项，不修改模组配置或角色速度。 */
export function fastTestRuntimeOptions() {
  const zero = () => ({ min: 0, max: 0, mean: 0, sd: 0 });
  return {
    tickIntervalMs: 80,
    moveReplanMs: 60000,
    moveTimeoutMs: 30000,
    navRefreshMs: 1000,
    retryDelayMs: 100,
    pacerConfig: {
      reaction: zero(),
      delays: { move: zero(), interact: zero() },
      cooldowns: { interact: zero() },
    },
  };
}

function outLine(io, s = '') { io.out(String(s)); }
function errLine(io, s = '') { io.err(String(s)); }
function printJson(io, obj) { io.out(JSON.stringify(obj, null, 2)); }

// ---------------------------------------------------------------------------
// HTTP 适配：把 AiRuntime 包成 REST API（供 dttool serve 使用，也被 MCP 的 HTTP api 调用）
// ---------------------------------------------------------------------------

function stripViewForStatus(ais) {
  return (ais || []).map((a) => ({
    aiId: a.aiId, name: a.name, role: a.role, team: a.team, characterId: a.characterId, paused: a.paused,
    phase: a.phase, currentTaskId: a.currentTaskId, stats: a.stats,
  }));
}

/**
 * 把 runtime 的 view 适配成 analyzeMeeting 的输入（只取合法可见字段）。
 * 这是"运行时视图 → 会议输入"的桥；调用方可在 body.meeting 里显式覆盖/补充字段。
 */
export function meetingInputFromView(view, ai = {}) {
  const v = view && typeof view === 'object' ? view : {};
  const selfId = v.self?.playerId ?? v.playerId ?? ai.playerId ?? null;
  const input = {};
  input.self = {
    playerId: selfId,
    name: v.self?.name ?? v.name ?? ai.name ?? null,
    role: normalizeRole(ai.role ?? v.self?.role ?? v.team?.role ?? v.role) ?? null,
  };
  input.players = Array.isArray(v.players) ? v.players.map((p) => ({
    playerId: p.playerId ?? p.PlayerId,
    name: p.name,
    alive: p.alive !== undefined ? p.alive : p.isAlive,
    isSelf: p.isSelf !== undefined ? p.isSelf : p.playerId === selfId,
    isSpectator: p.isSpectator,
    isDummy: p.isDummy,
  })) : [];
  if (Array.isArray(v.clues)) {
    input.clues = v.clues.map((c) => {
      const info = c && (c.info || (c.playerId != null ? c : null));
      return { type: 'clue', info: info || c, deviceId: c?.deviceId, what: c?.what, ownerId: selfId, fromSelf: true, id: c?.id };
    }).filter((c) => c.info && c.info.playerId != null && c.info.time != null && c.info.roomId != null);
  }
  if (Array.isArray(v.observations)) input.observations = v.observations;
  input.sightings = personalSightings(v);
  if (Array.isArray(v.statements)) input.statements = v.statements;
  else if (Array.isArray(v.events)) {
    const stmts = [];
    for (const e of v.events) {
      if (!e || typeof e !== 'object') continue;
      const t = String(e.type ?? e.kind ?? '').toLowerCase();
      if (!['chat', 'say', 'statement', 'trial_chat', 'chat_message'].includes(t)) continue;
      const text = e.text ?? e.msg ?? e.summary ?? e.data?.text;
      const speakerId = e.actorId ?? e.playerId ?? e.speakerId ?? e.data?.playerId;
      if (text == null || speakerId == null) continue;
      stmts.push({ type: 'statement', speakerId, text: String(text), time: e.t ?? e.time ?? null, claim: e.claim ?? e.data?.claim });
    }
    if (stmts.length) input.statements = stmts;
  }
  if (Array.isArray(v.photos)) input.photos = v.photos;
  if (Array.isArray(v.propositions)) input.propositions = v.propositions;
  if (Array.isArray(v.ownPhotos)) input.ownPhotos = v.ownPhotos;
  if (Array.isArray(v.votes)) input.votes = v.votes;
  else if (Array.isArray(v.voteRecords)) input.votes = v.voteRecords;
  else if (Array.isArray(v.trial?.votes)) input.votes = v.trial.votes;
  const deathsRaw = Array.isArray(v.deaths) ? v.deaths : Array.isArray(v.corpses) ? v.corpses : null;
  if (deathsRaw) {
    input.deaths = deathsRaw.map((d) => ({
      playerId: d.playerId ?? d.victimId ?? null,
      name: d.name,
      roomId: d.roomId ?? d.deathRoomId ?? d.room ?? null,
      deadTime: d.deadTime ?? d.deathTime ?? null,
      deadTimeKnown: d.deadTimeKnown,
      deadTimeRange: d.deadTimeRange,
      foundTime: d.foundTime ?? null,
      foundById: d.foundById ?? null,
      reported: d.reported,
    }));
  }
  // 队伍私有信息（只在 view.team 合法存在时使用）
  const team = v.team && typeof v.team === 'object' ? v.team : null;
  const knownRoles = {};
  const selfRole = normalizeRole(input.self.role);
  if (team) {
    if (team.role) input.self.role = selfRole || normalizeRole(team.role) || null;
    if (team.knownRoles && typeof team.knownRoles === 'object') Object.assign(knownRoles, team.knownRoles);
    const partnerId = team.partnerId ?? team.mastermindId ?? team.blackId ?? null;
    if (partnerId != null) {
      const pr = normalizeRole(team.partnerRole) || (normalizeRole(input.self.role) === 'black' ? 'mastermind' : normalizeRole(input.self.role) === 'mastermind' ? 'black' : null);
      if (pr && knownRoles[partnerId] == null) knownRoles[partnerId] = { role: pr, source: 'private' };
    }
    if (Array.isArray(team.mates)) {
      for (const m of team.mates) {
        if (m && typeof m === 'object' && m.playerId != null && m.role && knownRoles[m.playerId] == null) knownRoles[m.playerId] = { role: m.role, source: 'private' };
      }
    }
  }
  if (Object.keys(knownRoles).length) input.knownRoles = knownRoles;
  if (v.currentTime != null) input.currentTime = v.currentTime;
  const trial = v.trial && typeof v.trial === 'object' ? v.trial : {};
  if (v.round && typeof v.round === 'object' && v.round.index != null) input.round = { ...v.round };
  else if (trial.round != null || trial.state) input.round = { ...(trial.round != null ? { index: Number(trial.round) } : {}), ...(trial.state ? { state: trial.state } : {}) };
  if (trial.firstRoundTopId != null && input.round) input.round.firstRoundTopId = trial.firstRoundTopId;
  if (v.rules && typeof v.rules === 'object') input.rules = v.rules;
  input.names = {};
  for (const p of input.players) if (p && p.playerId != null && p.name) input.names[p.playerId] = p.name;
  if (input.self.name) input.names[selfId] = input.self.name;
  return input;
}

function mergeMeetingInput(base, extra) {
  const out = { ...base };
  if (!extra || typeof extra !== 'object') return out;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === null) continue;
    if (['self', 'rules', 'round', 'names', 'knownRoles'].includes(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = { ...(out[k] && typeof out[k] === 'object' ? out[k] : {}), ...v };
    } else out[k] = v;
  }
  return out;
}

function pickQuestion(report, question) {
  const q = String(question || 'all');
  if (q === 'all') return report;
  if (q === 'suspects') return { ok: true, self: report.self, round: report.round, suspects: report.suspects, contradictions: report.contradictions, roles: report.roles, uncertainties: report.uncertainties };
  if (q === 'vote') return { ok: true, self: report.self, round: report.round, vote: report.vote, voteStrategy: report.voteStrategy, roles: report.roles, rules: report.rules, uncertainties: report.uncertainties };
  if (q === 'questions') return { ok: true, questions: report.questions, contradictions: report.contradictions };
  if (q === 'actions') return { ok: true, actionSuggestions: report.actionSuggestions, questions: report.questions, vote: report.vote, uncertainties: report.uncertainties };
  return report;
}

function unknownAi(aiId) {
  return { ok: false, error: 'unknown_ai', message: `未注册的 AI: ${aiId}` };
}

/**
 * 创建中间层 HTTP 服务（不自动 listen；由 serve 命令或测试调用）。
 * 路由：
 *   GET  /api/health
 *   GET  /api/status[?aiId=]
 *   GET  /api/ais
 *   POST /api/ais                       注册（body=def；remote:true 时走 runtime.control('add') 通知模组）
 *   DELETE /api/ais/:aiId
 *   GET  /api/ais/:aiId/observe
 *   GET  /api/ais/:aiId/watch?since=N&timeout=秒&filter=a,b
 *   POST /api/ais/:aiId/plan
 *   POST /api/ais/:aiId/cancel          {planId}
 *   POST /api/ais/:aiId/act             {plan?, intent?, intents?, cancelPlanId?, control?, priority?}
 *   POST /api/ais/:aiId/intent          {intent}
 *   POST /api/ais/:aiId/intents         {intents}
 *   POST /api/ais/:aiId/meeting         {meeting?, question?}
 *   POST /api/control                   {action, ...}
 */
export function createApiServer({ runtime, middleware = null, autoMission = null, logger = () => {}, maxBodyBytes = 1024 * 1024, now = () => Date.now() } = {}) {
  if (!runtime || typeof runtime !== 'object') throw new Error('createApiServer 需要 runtime');
  const startedAt = now();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function snapshot() {
    try { return typeof runtime.getSnapshot === 'function' ? runtime.getSnapshot() : {}; } catch { return {}; }
  }
  function agentInfo(aiId, snap) {
    const s = snap || snapshot();
    return (s.ais || []).find((a) => a.aiId === aiId) || null;
  }
  function observe(aiId, query = {}) {
    const snap = snapshot();
    const ai = agentInfo(aiId, snap);
    if (!ai) return { status: 404, body: unknownAi(aiId) };
    const view = ai.view ?? null;
    const limit = query.recentLimit != null ? Math.max(0, Math.min(50, Number(query.recentLimit) || 0)) : null;
    let viewOut = view;
    if (view && limit != null && Array.isArray(view.events)) {
      viewOut = { ...view, events: limit === 0 ? [] : view.events.slice(-limit) };
    }
    const plans = (snap.plans || []).filter((p) => p.aiId === aiId).slice(-10);
    const receipts = (snap.receipts || []).filter((r) => r.aiId === aiId).slice(-10);
    return {
      status: 200,
      body: {
        ok: true, ai, view: viewOut, phase: snap.phase ?? null, roundId: snap.roundId ?? null,
        scheduler: ai.scheduler ?? null, ledger: ai.ledger ?? null, plans, receipts,
        stale: view?.stale ?? null, observedAt: now(),
      },
    };
  }

  /**
   * 长轮询：从事件日志取 seq 大于 since 的增量，有新事件立即返回，否则等到 timeout 秒。
   * timeout=0 退化为普通轮询（--no-wait）。事件统一带 seq，调用方可持久化 seq 续传。
   */
  async function watch(aiId, query = {}) {
    const snap = snapshot();
    const ai = agentInfo(aiId, snap);
    if (!ai) return { status: 404, body: unknownAi(aiId) };
    const eventLog = runtime?.world?.eventLog;
    if (!eventLog || typeof eventLog.since !== 'function') {
      return { status: 501, body: { ok: false, error: 'not_supported', message: '运行时没有事件日志，watch 不可用' } };
    }
    const since = Math.max(0, Number(query.since) || 0);
    // 上限 30 秒：避免 HTTP 连接长期挂起，也便于调用方及时续传。
    const timeout = Math.min(30, Math.max(0, Number(query.timeout) || 0));
    const filters = String(query.filter || '').split(',').map((s) => s.trim()).filter(Boolean);
    const team = ai.team ?? null;
    const match = (e) => filters.length === 0 || filters.some((f) =>
      String(e.t ?? '') === f || String(e.type ?? '') === f || String(e.data?.type ?? '') === f);
    // 只返回带 seq 的事件：无 seq 的事件无法增量续传，重复返回会导致调用方死循环。
    const collect = () => eventLog
      .since(since, aiId, { team })
      .filter((e) => typeof e.seq === 'number' && e.seq > since)
      .filter(match);
    const startedAt = now();
    let events = collect();
    while (events.length === 0 && now() - startedAt < timeout * 1000) {
      await sleep(120);
      events = collect();
    }
    const seq = events.reduce((mx, e) => Math.max(mx, e.seq), since);
    return {
      status: 200,
      body: {
        ok: true, aiId, since, seq, timeout: events.length === 0,
        waitedMs: now() - startedAt, count: events.length, events,
      },
    };
  }

  async function handle(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const query = Object.fromEntries(url.searchParams.entries());
    let body = null;
    const send = (status, obj) => {
      const text = JSON.stringify(obj);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
      res.end(text);
    };
    const readBody = () => new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > maxBodyBytes) { reject(Object.assign(new Error('请求体过大'), { code: 'payload_too_large' })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });

    try {
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        const raw = await readBody();
        if (raw && raw.trim()) {
          try { body = JSON.parse(raw); } catch { send(400, { ok: false, error: 'invalid_json', message: '请求体不是合法 JSON' }); return; }
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) body = {};
      }
      const m = pathname.match(/^\/api\/ais\/([^/]+)(?:\/([^/]+))?$/);
      const aiId = m ? decodeURIComponent(m[1]) : null;
      const action = m ? (m[2] || '') : null;
      const hasRuntimeMethod = (name) => typeof runtime[name] === 'function';

      if (pathname === '/api/health' && method === 'GET') {
        send(200, { ok: true, service: 'ai-player', version: CLI_VERSION, uptimeMs: now() - startedAt, running: Boolean(snapshot().running) });
        return;
      }
      if (pathname === '/api/status' && method === 'GET') {
        const snap = snapshot();
        const status = {
          ok: true, service: 'ai-player', version: CLI_VERSION, now: now(),
          running: Boolean(snap.running), paused: Boolean(snap.paused), phase: snap.phase ?? null, phaseTime: snap.phaseTime ?? null,
          roundId: snap.roundId ?? null, seq: snap.seq ?? null,
          tickIntervalMs: snap.tickIntervalMs ?? null,
          ais: stripViewForStatus(snap.ais || []),
          plans: (snap.plans || []).length, pending: (snap.pending || []).length, stats: snap.stats || {}, lastError: snap.lastError ?? null,
          client: snap.client || null,
        };
        if (query.aiId) {
          const ai = agentInfo(query.aiId, snap);
          if (!ai) { send(404, unknownAi(query.aiId)); return; }
          status.ai = { ...stripViewForStatus([ai])[0], view: ai.view ?? null };
        }
        send(200, status);
        return;
      }
      if (pathname === '/api/middleware/status' && method === 'GET') {
        const snapshot = middleware ? middleware.snapshot() : { ok: false, error: 'middleware_unavailable', message: '中间层计划服务未启用' };
        send(200, { ...snapshot, autoMission: autoMission?.snapshot?.() ?? null });
        return;
      }
      if (pathname === '/api/middleware/tasks' && method === 'GET') {
        send(200, { ok: true, tasks: middleware?.tasks?.snapshot?.() ?? null });
        return;
      }
      if (pathname === '/api/middleware/tasks' && method === 'POST') {
        if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
        const r = middleware.addTask(body.task && typeof body.task === 'object' ? body.task : body, now());
        send(r.ok ? 200 : 400, r);
        return;
      }
      if (pathname === '/api/middleware/tasks/tick' && method === 'POST') {
        if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
        send(200, { ok: true, ...middleware.tick(now()) });
        return;
      }
      if (pathname === '/api/middleware/tasks/event' && method === 'POST') {
        if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
        const event = body.event && typeof body.event === 'object' ? body.event : body;
        middleware.onEvent(event, now());
        send(200, { ok: true, snapshot: middleware.tasks.snapshot() });
        return;
      }
      if (pathname === '/api/middleware/tasks/execute' && method === 'POST') {
        if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
        if (!body.aiId) { send(400, { ok: false, error: 'missing_ai_id', message: 'execute 需要 aiId' }); return; }
        const r = await middleware.executeNext(body.aiId, now());
        send(r.ok ? 200 : 400, r);
        return;
      }
      if (pathname === '/api/middleware/resources' && method === 'GET') {
        send(200, { ok: true, ...(middleware?.broker?.snapshot?.(now()) ?? { leases: [] }) });
        return;
      }
      if (pathname === '/api/middleware/points' && method === 'GET') {
        send(200, { ok: true, points: middleware?.spatial?.list?.({ includeInvalid: true }) ?? [] });
        return;
      }
      if (pathname === '/api/middleware/points' && method === 'POST') {
        if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
        const points = Array.isArray(body.points) ? body.points : (body.point ? [body.point] : null);
        if (!points) { send(400, { ok: false, error: 'missing_points', message: 'points 需要 point 或 points' }); return; }
        const r = await middleware.submitPoints(points, body.options || {});
        send(r.ok ? 200 : 400, r);
        return;
      }
      if (pathname === '/api/middleware/alibi/plan' && method === 'POST') {
        if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
        if (!body.aiId) { send(400, { ok: false, error: 'missing_ai_id', message: 'alibi 需要 aiId' }); return; }
        send(200, middleware.proposeAlibi(body.aiId, body));
        return;
      }
      if (pathname === '/api/middleware/alibi/queue' && method === 'POST') {
        if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
        if (!body.aiId) { send(400, { ok: false, error: 'missing_ai_id', message: 'alibi 需要 aiId' }); return; }
        const r = middleware.queueBestAlibi(body.aiId, body);
        send(r.ok ? 200 : 400, r);
        return;
      }
      if (pathname === '/api/ais' && method === 'GET') {
        const snap = snapshot();
        send(200, { ok: true, ais: stripViewForStatus(snap.ais || []), phase: snap.phase ?? null });
        return;
      }
      if (pathname === '/api/ais' && method === 'POST') {
        const def = { ...body };
        if (!def.aiId) { send(400, { ok: false, error: 'missing_ai_id', message: '注册需要 aiId' }); return; }
        const existsLocally = hasRuntimeMethod('getAgent') && runtime.getAgent(def.aiId) != null;
        if (existsLocally && hasRuntimeMethod('register')) {
          const localOnly = runtime.register(def);
          send(200, { ok: true, ...(localOnly && typeof localOnly === 'object' ? localOnly : { aiId: def.aiId }), duplicate: true, alreadyRegistered: true });
          return;
        }
        if (def.remote !== false) {
          if (!hasRuntimeMethod('control')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 control' }); return; }
          const remotePayload = { ...def, action: 'add' };
          delete remotePayload.remote;
          const r = await runtime.control('add', remotePayload);
          if (r && r.ok && hasRuntimeMethod('register')) {
            const addedId = r.aiId ?? r.response?.aiId ?? def.aiId;
            const already = hasRuntimeMethod('getAgent') && runtime.getAgent(addedId) != null;
            if (!already) {
              try { runtime.register({ ...def, aiId: addedId }); } catch { /* 运行时可能已由 control 注册但 getAgent 不可用 */ }
            }
          }
          send(r && r.ok ? 200 : 400, r && typeof r === 'object' ? r : { ok: false, error: 'remote_failed' });
          return;
        }
        if (!hasRuntimeMethod('register')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 register' }); return; }
        let r;
        try { r = runtime.register(def); } catch (err) { send(400, { ok: false, error: 'register_failed', message: String(err?.message || err) }); return; }
        send(200, { ok: true, ...(r && typeof r === 'object' ? r : { result: r }) });
        return;
      }
      if (pathname === '/api/control' && method === 'POST') {
        const act = body.action ?? body.type;
        if (!act) { send(400, { ok: false, error: 'missing_action', message: 'control 需要 action' }); return; }
        if (!hasRuntimeMethod('control')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 control' }); return; }
        const payload = { ...body };
        delete payload.action;
        const r = await runtime.control(act, payload);
        send(r && r.ok ? 200 : 400, r && typeof r === 'object' ? r : { ok: false, error: 'control_failed' });
        return;
      }
      if (m) {
        if (!action && method === 'DELETE') {
          if (hasRuntimeMethod('control')) {
            const cr = await runtime.control('remove', { aiId });
            if (cr && cr.ok) {
              if (!hasRuntimeMethod('getAgent') || runtime.getAgent(aiId) == null) {
                send(200, { ok: true, aiId, removed: true, response: cr });
                return;
              }
            } else {
              const code = [cr?.response?.error, cr?.error, cr?.message].filter(Boolean).map(String).join(' ');
              if (!/not.?found|unknown/i.test(code)) {
                send(400, cr && typeof cr === 'object' ? cr : { ok: false, error: 'remove_failed', message: '模组移除失败' });
                return;
              }
            }
          }
          if (!hasRuntimeMethod('remove')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 remove' }); return; }
          const r = runtime.remove(aiId);
          const removed = r === true || (r && typeof r === 'object' && r.ok !== false && r.removed !== false);
          send(removed ? 200 : 404, { ok: removed, aiId, removed });
          return;
        }
        const exists = agentInfo(aiId) != null || (hasRuntimeMethod('getAgent') && runtime.getAgent(aiId) != null);
        if (action === 'observe' && method === 'GET') {
          const r = observe(aiId, query);
          send(r.status, r.body);
          return;
        }
        if (action === 'watch' && method === 'GET') {
          const r = await watch(aiId, query);
          send(r.status, r.body);
          return;
        }
        if (!exists) { send(404, unknownAi(aiId)); return; }
        if (action === 'goal' && method === 'POST') {
          if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
          if (!body.goal) { send(400, { ok: false, error: 'missing_goal', message: 'goal 需要目标描述' }); return; }
          if (Array.isArray(body.steps) && body.steps.length) {
            send(400, { ok: false, error: 'raw_steps_not_allowed', message: 'Agent 目标接口不接受逐步动作；请使用 /plan 或提交结构化目标' });
            return;
          }
          const built = await buildGoalTask({
            aiId,
            goal: body.goal,
            constraints: body.constraints || {},
            template: body.template || null,
            priority: body.priority ?? 100,
            id: body.id || null,
            middleware,
            runtime,
            now,
          });
          if (!built.ok) {
            const { httpStatus = 400, ...error } = built;
            send(httpStatus, error);
            return;
          }
          const r = middleware.addTask({ ...built.task, key: body.key ?? built.task.key ?? null }, now());
          send(r.ok ? 200 : 400, r);
          return;
        }
        if (action === 'policy' && method === 'POST') {
          if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
          const r = middleware.setPolicy(aiId, body.policy);
          send(r.ok ? 200 : 400, r);
          return;
        }
        if (action === 'decision' && method === 'POST') {
          if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
          const r = middleware.answerDecision(aiId, body);
          send(r.ok ? 200 : 400, r);
          return;
        }
        if (action === 'interrupt' && method === 'POST') {
          if (!middleware) { send(503, { ok: false, error: 'middleware_unavailable' }); return; }
          const r = await middleware.interrupt(aiId, body);
          send(r.ok ? 200 : 400, r);
          return;
        }
        if (action === 'plan' && method === 'POST') {
          if (!hasRuntimeMethod('addPlan')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 addPlan' }); return; }
          const plan = body.plan && typeof body.plan === 'object' ? body.plan : body;
          const r = await runtime.addPlan(aiId, plan);
          send(r && r.ok ? 200 : 400, r && typeof r === 'object' ? r : { ok: false, error: 'plan_failed' });
          return;
        }
        if (action === 'cancel' && method === 'POST') {
          const planId = body.planId ?? body.id;
          if (!planId) { send(400, { ok: false, error: 'missing_plan_id', message: 'cancel 需要 planId' }); return; }
          if (!hasRuntimeMethod('cancelPlan')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 cancelPlan' }); return; }
          const r = runtime.cancelPlan(aiId, planId);
          send(r && r.ok !== false ? 200 : 400, r && typeof r === 'object' ? r : { ok: Boolean(r) });
          return;
        }
        if (action === 'intent' && method === 'POST') {
          const intent = body.intent && typeof body.intent === 'object' ? body.intent : null;
          if (!intent) { send(400, { ok: false, error: 'missing_intent', message: 'intent 需要 intent 对象' }); return; }
          // 命题/照片的玩法规则（本人/线索/黑方伪造权限）由服务端判定，中间层不重复拦截。
          if (!hasRuntimeMethod('submitIntent')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 submitIntent' }); return; }
          const r = await runtime.submitIntent(aiId, intent);
          send(r && r.ok ? 200 : 400, r && typeof r === 'object' ? r : { ok: Boolean(r) });
          return;
        }
        if (action === 'intents' && method === 'POST') {
          const intents = Array.isArray(body.intents) ? body.intents : null;
          if (!intents) { send(400, { ok: false, error: 'missing_intents', message: 'intents 需要数组' }); return; }
          if (!hasRuntimeMethod('submitIntents')) { send(501, { ok: false, error: 'not_supported', message: 'runtime 不支持 submitIntents' }); return; }
          const r = await runtime.submitIntents(aiId, intents);
          send(r && r.ok ? 200 : 400, r && typeof r === 'object' ? r : { ok: Boolean(r) });
          return;
        }
        if (action === 'act' && method === 'POST') {
          const out = await actOnRuntime(runtime, aiId, body);
          send(out.status, out.body);
          return;
        }
        if (action === 'meeting' && method === 'POST') {
          const r = observe(aiId, { recentLimit: 0 });
          if (r.status !== 200) { send(r.status, r.body); return; }
          const base = meetingInputFromView(r.body.view, r.body.ai);
          const input = mergeMeetingInput(base, body.meeting || {});
          let report;
          try { report = analyzeMeeting(input); } catch (err) {
            send(500, { ok: false, error: 'meeting_failed', message: String(err?.message || err) }); return;
          }
          const question = body.question || 'all';
          send(200, { ok: true, aiId, question, report: pickQuestion(report, question), reports: report });
          return;
        }
        send(404, { ok: false, error: 'not_found', message: `未知路由 ${method} ${pathname}` });
        return;
      }
      send(404, { ok: false, error: 'not_found', message: `未知路由 ${method} ${pathname}` });
    } catch (err) {
      const code = err?.code || 'internal_error';
      const status = code === 'payload_too_large' ? 413 : 500;
      logger('error', `HTTP ${method} ${pathname} 失败: ${err?.stack || err}`);
      if (!res.headersSent) send(status, { ok: false, error: code, message: String(err?.message || err) });
      else try { res.end(); } catch { /* 已断开 */ }
    }
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.destroy(); } catch { /* 忽略 */ } }); });
  return { server, handle, observe, watch, snapshot };
}

/** act 的运行时分发：临时高优先级计划 / 直接意图 / 控制 / 取消。 */
async function actOnRuntime(runtime, aiId, payload = {}) {
  const results = {};
  let any = false;
  let ok = true;
  if (payload.control && typeof payload.control === 'object') {
    any = true;
    if (typeof runtime.control !== 'function') { results.control = { ok: false, error: 'not_supported' }; ok = false; }
    else {
      const c = { ...payload.control };
      const act = c.action ?? c.type;
      delete c.action; delete c.type;
      if (c.aiId == null) c.aiId = aiId;
      if (act === 'pause' || act === 'resume') { const r = await runtime.control(act, c); results.control = r; if (!r || r.ok === false) ok = false; }
      else { results.control = { ok: false, error: 'unsupported_control', message: 'dttool_act 只支持 pause/resume 控制；add/remove 请用注册/注销接口' }; ok = false; }
    }
  }
  if (payload.cancelPlanId) {
    any = true;
    if (typeof runtime.cancelPlan !== 'function') { results.cancel = { ok: false, error: 'not_supported' }; ok = false; }
    else { const r = runtime.cancelPlan(aiId, payload.cancelPlanId); results.cancel = r; if (r && r.ok === false) ok = false; }
  }
  if (payload.plan && typeof payload.plan === 'object') {
    any = true;
    if (typeof runtime.addPlan !== 'function') { results.plan = { ok: false, error: 'not_supported' }; ok = false; }
    else {
      const plan = { ...payload.plan };
      // dttool_act 的 priority 就是"临时改优先级/抢占"：显式给出时覆盖计划内优先级；都没给则默认 950 抢占。
      if (payload.priority != null) plan.priority = payload.priority;
      if (plan.priority == null) plan.priority = 950;
      const r = await runtime.addPlan(aiId, plan);
      results.plan = r;
      if (!r || r.ok === false) ok = false;
    }
  }
  if (payload.intents !== undefined) {
    any = true;
    if (!Array.isArray(payload.intents)) { results.intents = { ok: false, error: 'invalid_intents', message: 'intents 必须是数组' }; ok = false; }
    else if (typeof runtime.submitIntents !== 'function') { results.intents = { ok: false, error: 'not_supported' }; ok = false; }
    else { const r = await runtime.submitIntents(aiId, payload.intents); results.intents = r; if (!r || r.ok === false) ok = false; }
  } else if (payload.intent !== undefined) {
    any = true;
    if (typeof runtime.submitIntent !== 'function') { results.intent = { ok: false, error: 'not_supported' }; ok = false; }
    else { const r = await runtime.submitIntent(aiId, payload.intent); results.intent = r; if (!r || r.ok === false) ok = false; }
  }
  if (!any) return { status: 400, body: { ok: false, error: 'empty_act', message: 'dttool_act 需要 plan/intent/intents/control/cancelPlanId 之一' } };
  return { status: ok ? 200 : 400, body: { ok, aiId, ...results } };
}

/**
 * 启动中间层：动态 import ./core.js，创建 AiRuntime 与 HTTP 服务。
 * 可注入 runtime / runtimeFactory / createRuntime 便于测试。
 */
function attachRuntimeLog(runtime, writeLog) {
  if (!runtime || typeof runtime.on !== 'function') return () => {};
  const subscriptions = [];
  const warmedUp = () => {
    try {
      const stats = runtime.getSnapshot?.()?.stats;
      return !stats || !Number.isFinite(Number(stats.ticks)) || Number(stats.ticks) >= 2;
    } catch {
      return true;
    }
  };
  const on = (name, fn) => {
    const off = runtime.on(name, fn);
    if (typeof off === 'function') subscriptions.push(off);
  };
  on('phaseChanged', ({ aiId, from, to }) => {
    if (!warmedUp()) return;
    writeLog('info', `阶段切换 aiId=${aiId} ${from} -> ${to}`);
  });
  on('roundReset', ({ now }) => {
    if (!warmedUp()) return;
    writeLog('info', `对局重置${now != null ? ` at=${now}` : ''}`);
  });
  on('event', ({ event }) => {
    if (!warmedUp()) return;
    if (!event || typeof event !== 'object') return;
    const type = String(event.type ?? (typeof event.t === 'string' ? event.t : '')).toLowerCase();
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    if (type === 'mission' || type === 'missionclear') {
      const kind = String(data.kind ?? '').toLowerCase();
      if (kind === 'clear' || type === 'missionclear') {
        const cleared = data.clearedType ?? data.missionType ?? data.cleared ?? '?';
        const next = data.nextType != null ? `，下一任务=#${data.nextType}` : '';
        const completer = data.completerId != null ? `，执行者=${data.completerId}` : '';
        writeLog('info', `任务清除 #${cleared}${completer}${next}`);
      } else if (kind === 'start' && data.missionType != null) {
        writeLog('info', `任务开始 #${data.missionType}`);
      } else if (kind === 'state') {
        const progress = Array.isArray(data.progressTypes ?? data.progressMissionTypes)
          ? (data.progressTypes ?? data.progressMissionTypes)
          : [];
        const waiting = Array.isArray(data.waitTypes ?? data.waitMissionTypes)
          ? (data.waitTypes ?? data.waitMissionTypes)
          : [];
        const list = (items) => (items.length ? items.map((x) => `#${x}`).join('、') : '无');
        writeLog('info', `任务面板 进行中=${list(progress)} 等待=${list(waiting)}`);
      }
      return;
    }
    if (type === 'intent' && data.ok === false) {
      writeLog('warn', `动作失败 aiId=${event.aiId ?? '?'} 类型=${data.t ?? '?'} 原因=${data.reason ?? '未知'}`);
    }
  });
  on('taskCompleted', ({ aiId, kind, key }) => {
    if (!warmedUp()) return;
    writeLog('info', `自动动作完成 aiId=${aiId} 类型=${kind ?? '?'}${key ? ` 键=${key}` : ''}`);
  });
  on('intentRejected', ({ aiId, code, reason, t }) => {
    if (!warmedUp()) return;
    writeLog('warn', `动作被拒绝 aiId=${aiId ?? '?'} 类型=${t ?? '?'} 原因=${code ?? reason ?? '未知'}`);
  });
  on('error', ({ scope, aiId, error }) => {
    writeLog('error', `运行时错误 scope=${scope ?? '?'}${aiId ? ` aiId=${aiId}` : ''}：${error?.message || error}`);
  });
  on('reconnected', ({ since }) => {
    writeLog('info', `中间层已重连模组（since=${since ?? '?'}）`);
  });
  return () => {
    for (const off of subscriptions.splice(0)) {
      try { off(); } catch { /* 忽略清理失败 */ }
    }
  };
}

function autoTestMissionsEnabled(env, flags, override) {
  if (override === true) return true;
  if (override === false) return false;
  if (flags['auto-test-missions'] === true || flags.autoTestMissions === true) return true;
  const value = String(env?.AI_PLAYER_AUTO_TEST_MISSIONS ?? '').toLowerCase();
  return value === '1' || value === 'true';
}

export async function startServe(opts = {}) {
  const io = opts.io || { out: () => {}, err: () => {} };
  const env = envOf(opts.env);
  const flags = opts.flags || {};
  const host = String(flags.host || env.AI_PLAYER_HOST || '127.0.0.1');
  const port = Number(flags.port ?? env.AI_PLAYER_PORT ?? 3170);
  if (!Number.isFinite(port) || port < 0 || port > 65535) throw Object.assign(new Error(`端口无效: ${flags.port ?? env.AI_PLAYER_PORT}`), { code: 'invalid_port' });
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const writeLog = (level, message) => {
    const label = level === 'error' ? '错误' : level === 'warn' ? '警告' : '信息';
    let stamp = '';
    try { stamp = new Date(clock()).toISOString(); } catch { stamp = ''; }
    io.out(`${stamp ? `${stamp} ` : ''}[AI玩家][${label}] ${message}`);
  };
  const fastTest = isFastTestEnabled(env, flags);
  const runtimeOptions = fastTest ? fastTestRuntimeOptions() : {};

  let runtime = opts.runtime || null;
  let ownsRuntime = false;
  let didStart = false;
  let middleware = opts.middleware || null;
  let autoMission = opts.autoMission || null;
  let detachLog = () => {};
  if (!runtime) {
    let factory = opts.runtimeFactory || null;
    if (!factory) {
      let core;
      try { core = await import('./core.js'); } catch (err) {
        const e = new Error(`中间层核心（./core.js）尚未就绪，无法启动 serve：${err?.message || err}。请确认 ai-player/src/core.js 已实现，或先直接使用 HTTP 客户端连接已有的中间层服务（AI_PLAYER_URL）。`);
        e.code = 'runtime_unavailable';
        throw e;
      }
      const Ctor = core.AiRuntime || (typeof core.createRuntime === 'function' ? core.createRuntime : null) || core.default?.AiRuntime || core.default?.createRuntime || null;
      if (!Ctor) {
        const e = new Error('core.js 未导出 AiRuntime / createRuntime，无法启动中间层服务');
        e.code = 'runtime_unavailable';
        throw e;
      }
      factory = (extra = {}) => new Ctor({
        baseUrl: flags.url || env.AI_PLAYER_MOD_URL || env.DTT_MOD_URL || undefined,
        timerUnref: opts.timerUnref,
        ...extra,
      });
    }
    runtime = typeof factory === 'function' ? await factory(runtimeOptions) : factory;
    ownsRuntime = true;
  }
  detachLog = attachRuntimeLog(runtime, writeLog);
  if (typeof runtime.start === 'function' && opts.autoStart !== false) {
    try { runtime.start(); didStart = true; } catch (err) { io.err(`警告: runtime.start() 失败: ${err?.message || err}`); }
  }
  if (!middleware && opts.autoMiddleware !== false) {
    middleware = new AgentMiddleware({
      runtime,
      now: clock,
      heartbeatMs: opts.heartbeatMs,
      autoDrive: opts.autoDrive === true || env.AI_PLAYER_AUTODRIVE === '1',
      autoAlibi: opts.autoAlibi === true || env.AI_PLAYER_AUTO_ALIBI === '1',
      driveIntervalMs: fastTest ? 100 : 350,
    });
    middleware.start();
  }
  if (!autoMission && autoTestMissionsEnabled(env, flags, opts.autoTestMissions)) {
    autoMission = new AutoMissionDispatcher({
      runtime,
      logger: (level, message) => writeLog(level, `[任务补发] ${message}`),
      now: clock,
      intervalMs: fastTest ? 250 : 500,
      seed: env.AI_PLAYER_MISSION_SEED || undefined,
    });
  }
  if (autoMission && typeof autoMission.start === 'function') autoMission.start();
  const api = createApiServer({ runtime, middleware, autoMission, logger: writeLog });
  const listen = opts.listen || ((srv, h, p) => new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(p, h, () => resolve(srv.address()));
  }));
  let address;
  try {
    address = await listen(api.server, host, port);
  } catch (err) {
    try { autoMission?.stop?.(); } catch { /* 忽略 */ }
    detachLog();
    if (typeof runtime.stop === 'function') { try { runtime.stop(); } catch { /* 忽略 */ } }
    throw Object.assign(new Error(`无法监听 ${host}:${port}：${err?.message || err}`), { code: 'listen_failed' });
  }
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;
  io.out(`AI 玩家中间层已启动：${url}（模组地址 ${runtime?.client?.baseUrl || flags.url || env.AI_PLAYER_MOD_URL || env.DTT_MOD_URL || '默认'}；AI_PLAYER_URL=${url}${fastTest ? '；快速测试模式' : ''}）`);
  if (autoMission) io.out('测试任务补发已启用：仅当场中没有受支持任务时随机派发。');
  io.out('MCP stdio 接入：把 `dttool mcp` 配到 MCP 客户端即可；HTTP 工具见 GET /api/status。Ctrl+C 退出。');
  const close = () => new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { autoMission?.stop?.(); } catch { /* 忽略 */ }
      detachLog();
      if ((ownsRuntime || didStart) && typeof runtime.stop === 'function') {
        try { runtime.stop(); } catch { /* 忽略 */ }
      }
      resolve();
    };
    const serverClosed = new Promise((resolveServer) => {
      try { api.server.close(() => resolveServer()); } catch { resolveServer(); }
    });
    try { if (api.server.closeAllConnections) api.server.closeAllConnections(); } catch { /* 忽略 */ }
    const middlewareStopped = middleware && typeof middleware.stop === 'function'
      ? Promise.resolve(middleware.stop()).catch(() => {})
      : Promise.resolve();
    Promise.allSettled([serverClosed, middlewareStopped]).then(finish);
    setTimeout(finish, 1500).unref?.();
  });
  if (typeof opts.onReady === 'function') opts.onReady({ runtime, middleware, autoMission, server: api.server, url, port: actualPort, close });
  if (opts.block === true) {
    await new Promise((resolve) => {
      const stop = () => { close().then(resolve); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  }
  return { runtime, middleware, autoMission, server: api.server, url, port: actualPort, close };
}

// ---------------------------------------------------------------------------
// 人类可读输出
// ---------------------------------------------------------------------------

function fmtAiList(ais) {
  if (!ais || !ais.length) return '（没有已注册的 AI）';
  return ais.map((a) => `- ${a.aiId}  名称=${a.name || '-'} 角色=${a.role || '-'} 队伍=${a.team || '-'} 阶段=${a.phase || '-'}${a.paused ? ' [已暂停]' : ''}${a.stale ? ' [数据过期]' : ''}`).join('\n');
}

function fmtObserve(r) {
  if (!r || r.ok === false) return `观察失败：${r?.message || r?.error || '未知错误'}`;
  const ai = r.ai || {};
  const v = r.view || {};
  const self = v.self || {};
  const lines = [];
  lines.push(`AI ${ai.aiId}（${ai.name || '未命名'}，角色=${ai.role || '-'}，队伍=${ai.team || '-'}）`);
  lines.push(`阶段：${r.phase || v.phase || '-'}${v.phaseTime != null ? `（${v.phaseTime}）` : ''}${v.roundId != null ? `，第 ${v.roundId} 局` : ''}${r.stale ? '  [数据过期]' : ''}`);
  lines.push(`自己：玩家id=${self.playerId ?? '-'}，存活=${self.alive !== false}，位置=${self.pos ? `(${Math.round(self.pos.x ?? self.pos.X ?? 0)}, ${Math.round(self.pos.y ?? self.pos.Y ?? 0)})` : '-'}，手持物=${self.handItemId ?? '-'}，攻击=${self.canAttack ? '可' : '否'}`);
  const players = Array.isArray(v.players) ? v.players : [];
  if (players.length) lines.push(`玩家（${players.length}）：${players.map((p) => `${p.name || '玩家' + p.playerId}(${p.playerId})${(p.alive !== undefined ? p.alive : p.isAlive) === false ? '☠' : ''}`).join('、')}`);
  const clues = Array.isArray(v.clues) ? v.clues : [];
  if (clues.length) {
    lines.push(`自己的线索（${clues.length}）：`);
    for (const c of clues.slice(0, 8)) {
      const info = c.info || c;
      if (info && info.playerId != null) lines.push(`  - 玩家${info.playerId} 在 ${info.time} 秒时出现在房间 ${info.roomId}`);
    }
    if (clues.length > 8) lines.push(`  …另 ${clues.length - 8} 条`);
  }
  if (v.team && typeof v.team === 'object') lines.push(`己方私有信息：${JSON.stringify(v.team).slice(0, 200)}`);
  if (Array.isArray(v.events) && v.events.length) {
    lines.push('近期事件：');
    for (const e of v.events.slice(-6)) lines.push(`  - ${typeof e === 'string' ? e : (e.text ?? e.msg ?? e.summary ?? JSON.stringify(e).slice(0, 120))}`);
  }
  if (r.scheduler) lines.push(`调度器：${JSON.stringify(r.scheduler).slice(0, 200)}`);
  if (Array.isArray(r.plans) && r.plans.length) lines.push(`计划（近 ${r.plans.length} 条）：${r.plans.map((p) => `${p.id}[${p.status}]`).join('、')}`);
  if (Array.isArray(r.receipts) && r.receipts.length) lines.push(`回执（近 ${r.receipts.length} 条）：${r.receipts.map((x) => `${x.t || x.intentId || ''}:${x.status}`).join('、')}`);
  return lines.join('\n');
}

function fmtStatus(s) {
  if (!s || s.ok === false) return `状态获取失败：${s?.message || s?.error || '未知错误'}`;
  const lines = [];
  lines.push(`AI 玩家中间层：${s.service || 'ai-player'} v${s.version || '-'}  运行中=${Boolean(s.running)}${s.paused ? '（已暂停）' : ''}  阶段=${s.phase ?? '-'}  连接=${s.client?.connected ? '已连接' : (s.client?.status || '未知')}`);
  if (s.lastError) lines.push(`最近错误：${s.lastError}`);
  lines.push(`AI（${(s.ais || []).length}）：`);
  lines.push(fmtAiList(s.ais || []));
  if (s.stats) lines.push(`统计：${JSON.stringify(s.stats)}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 命令分发
// ---------------------------------------------------------------------------

function readStdinText(io) {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function readPlanInput(flags, positionals, io) {
  if (flags.plan !== undefined && flags.plan !== true) return { raw: String(flags.plan), from: '--plan' };
  if (typeof flags.file === 'string') {
    if (flags.file === '-') return { raw: await readStdinText(io), from: 'stdin' };
    const fs = await import('node:fs/promises');
    return { raw: await fs.readFile(flags.file, 'utf8'), from: flags.file };
  }
  if (flags.stdin === true || positionals.length > 0) {
    if (positionals.length > 0) return { raw: positionals.join(' '), from: 'argv' };
    return { raw: await readStdinText(io), from: 'stdin' };
  }
  return { raw: null, from: null };
}

function humanOrJson(io, json, obj, human) {
  if (json) printJson(io, obj);
  else outLine(io, human);
}

function printHelp(io) {
  outLine(io, `dttool ${CLI_VERSION} —— Deadly Trick AI 玩家中间层 CLI

用法：dttool <命令> [参数...] [--json]

命令：
  serve                       启动中间层 HTTP 服务（委托 core/AiRuntime；默认 127.0.0.1:3170）
  mcp                         以 MCP stdio 模式运行（JSON-RPC 2.0，换行分帧；使用 AI_PLAYER_URL）
  register <aiId>             注册 AI（默认同时创建游戏内玩家）：--name --role white|black|mastermind --team --character --policy --seed --auto-ready --local（仅本地） --remote
  list                        列出已注册 AI
  remove <aiId>               注销 AI
  auto-round [aiId]           配置自动任务策略并跟踪到本局结束：--max-seconds N --poll-ms N --once --no-register
  observe <aiId>              观察该 AI 的紧凑局面：--recent N --prompt [--tokens N] --pretty
  watch <aiId>                长轮询新事件（带 seq，可续传）：--since N --timeout S --filter a,b --no-wait --cursor <file>
  plan <aiId>                 提交计划 DSL：--plan '<json>' | --file <path|-> | 位置参数 JSON | 管道 stdin
  act <aiId>                  立即行动/抢占：--plan '<json>' --intent '<json>' --say 文本 --vote 目标 | --skip --photo '<json>' --press E|Q [--target <设备id>] --priority 950 --cancel <planId> --pause | --resume
  meeting <aiId>              会议推理报告：--file <json> | --plan '<json>' | 位置参数 JSON（可省略）；--question all|suspects|vote|questions|actions
  say <aiId> <文本...>        让 AI 发言：--channel public|team
  vote <aiId> <目标id|skip>   让 AI 投票
  photo <aiId> ...            侦探阶段无参数抓拍当前视野；会议阶段 --photo-id <负数 shotId> 提交本地已拍照片
  proposition <aiId>          提交命题：--player <id> --time <秒> --room <房间>
  press <aiId> [E|Q]          按键交互（生存/侦探/大厅可用，会议不可用）：--key E|Q --target <设备id>
  status [aiId]               查看中间层状态（可选附带某 AI 的观察）
  prompt <aiId>               生成给 LLM 的分层上下文与系统提示：--tokens N --role R --phase P --json
  help | version              帮助 / 版本

全局参数：--url <中间层地址>（默认取 AI_PLAYER_URL 或 ${DEFAULT_SERVER_URL}）、--json、--no-validate
环境变量：AI_PLAYER_URL、AI_PLAYER_HOST、AI_PLAYER_PORT、AI_PLAYER_MOD_URL（serve 连接的模组地址）
          AI_PLAYER_FAST_TEST=1（快速测试节奏）、AI_PLAYER_AUTO_TEST_MISSIONS=1（自动随机补发受支持任务）
`);
}

/**
 * 运行一条 CLI 命令。返回退出码（0 成功，1 失败，2 用法错误）。
 * opts: { io?: {out,err}, api?: 注入 api（默认按 --url/AI_PLAYER_URL 创建 HTTP api）, env?, stdin? }
 */
export async function runCli(argv = [], opts = {}) {
  const io = { out: opts.io?.out || ((s) => process.stdout.write(s + '\n')), err: opts.io?.err || ((s) => process.stderr.write(s + '\n')) };
  const env = envOf(opts.env);
  const args = parseArgv(argv);
  const { command, flags, positionals, json } = args;

  // 纯本地命令
  if (command === 'help' || flags.help) { printHelp(io); return 0; }
  if (command === 'version' || flags.version) { outLine(io, `dttool ${CLI_VERSION}`); return 0; }
  if (command === 'mcp' || command === 'stdio-mcp') {
    const api = opts.api || createHttpApi({ baseUrl: flags.url || env.AI_PLAYER_URL || DEFAULT_SERVER_URL, fetchImpl: opts.fetchImpl });
    const { serveStdio } = await import('./mcp.js');
    const s = serveStdio({ api, logger: opts.logger });
    if (opts.autoStart === false) { /* 嵌进测试时不阻塞 */ return 0; }
    await s.done;
    return 0;
  }
  if (command === 'serve' || command === 'start') {
    try {
      const started = await startServe({ io, env, flags, runtime: opts.runtime, runtimeFactory: opts.runtimeFactory, logger: opts.logger, block: opts.block === true });
      if (opts.onServeReady) await opts.onServeReady(started);
      if (opts.autoClose) await started.close();
      return 0;
    } catch (err) {
      if (json) printJson(io, { ok: false, error: err?.code || 'serve_failed', message: String(err?.message || err) });
      else errLine(io, `错误：${err?.message || err}`);
      if (err?.code === 'runtime_unavailable') errLine(io, '提示：仍可把 AI_PLAYER_URL 指向已运行的中间层，再用 register/observe/plan 等命令；或直接通过 `dttool mcp` 对接。');
      return 1;
    }
  }

  // 以下命令需要 api
  const baseUrl = String(flags.url || env.AI_PLAYER_URL || DEFAULT_SERVER_URL);
  const api = opts.api || createHttpApi({ baseUrl, fetchImpl: opts.fetchImpl });

  const fail = (error, message, extra = {}, code = 1) => {
    const obj = { ok: false, error, message, ...extra };
    if (json) printJson(io, obj);
    else errLine(io, `错误[${error}]：${message}`);
    return code;
  };
  const call = async (fn) => {
    try { return await fn(); } catch (err) {
      if (err && err.name === 'ApiError') return fail(err.code || 'api_error', err.message);
      return fail('internal_error', String(err?.message || err));
    }
  };
  const needPos = (idx, name) => positionals[idx] != null && String(positionals[idx]).length > 0;

  try {
    switch (command) {
      case 'register': {
        if (!needPos(0, 'aiId')) return fail('missing_ai_id', '用法：dttool register <aiId> [--name ...] [--role ...] [--team ...]', {}, 2);
        const def = { aiId: positionals[0] };
        if (flags.name !== undefined) def.name = String(flags.name);
        if (flags.role !== undefined) def.role = normalizeRole(flags.role) || String(flags.role);
        if (flags.team !== undefined) def.team = String(flags.team);
        if (flags.character !== undefined) def.characterId = flags.character;
        if (flags.characterId !== undefined) def.characterId = flags.characterId;
        if (flags.policy !== undefined) def.policy = String(flags.policy);
        if (flags.seed !== undefined) def.seed = flags.seed;
        if (flags['auto-ready'] === true || flags.autoReady === true) def.autoReady = true;
        if (flags.remote === true) def.remote = true;
        if (flags.local === true) def.remote = false;
        const r = await api.register(def);
        if (r && r.ok === false) return fail(r.error || 'register_failed', r.message || '注册失败', { result: r });
        humanOrJson(io, json, r, `已注册 AI：${r.aiId || def.aiId}${r.duplicate ? '（已存在，幂等）' : ''}${r.name ? `，名称=${r.name}` : ''}${r.role ? `，角色=${r.role}` : ''}`);
        return 0;
      }
      case 'list': {
        const r = await api.list();
        if (json) printJson(io, r);
        else outLine(io, fmtAiList(r.ais || []));
        return 0;
      }
      case 'remove': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool remove <aiId>', {}, 2);
        const r = await api.remove(positionals[0]);
        const ok = r !== false && (!r || r.ok !== false);
        humanOrJson(io, json, r && typeof r === 'object' ? r : { ok, aiId: positionals[0], removed: ok }, ok ? `已注销 AI：${positionals[0]}` : `未找到或未注销：${positionals[0]}`);
        return ok ? 0 : 1;
      }
      case 'auto-round': {
        const aiId = flags.ai ?? flags.aiId ?? positionals[0] ?? null;
        const maxSeconds = Number(flags['max-seconds'] ?? flags.maxSeconds ?? env.AI_PLAYER_AUTO_MAX_SECONDS ?? 900);
        const pollMs = Number(flags['poll-ms'] ?? flags.pollMs ?? env.AI_PLAYER_AUTO_POLL_MS ?? 500);
        const register = flags.register !== false && flags['no-register'] !== true && flags.noRegister !== true;
        const log = json
          ? () => {}
          : (level, message) => outLine(io, `[自动整局][${level === 'warn' ? '警告' : level === 'error' ? '错误' : '信息'}] ${message}`);
        const r = await runAutoRound({
          api,
          aiId,
          maxSeconds,
          pollMs,
          once: flags.once === true,
          register,
          name: flags.name != null ? String(flags.name) : '自动测试',
          role: normalizeRole(flags.role) || String(flags.role || 'white'),
          log,
        });
        if (!r.ok) return fail(r.code || 'auto_round_failed', r.message || '自动整局失败', { result: r });
        if (json) printJson(io, r);
        else if (r.once) outLine(io, `自动整局已配置：AI=${r.aiId}，阶段=${r.status?.phase ?? '-'}`);
        else outLine(io, `自动整局结束：AI=${r.aiId}，原因=${r.reason || '完成'}，耗时=${Math.round(Number(r.elapsedMs || 0) / 1000)} 秒`);
        return 0;
      }
      case 'observe': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool observe <aiId> [--recent N] [--prompt] [--json]', {}, 2);
        const aiId = positionals[0];
        const query = {};
        if (flags.recent !== undefined) query.recentLimit = flags.recent;
        if (flags.recentLimit !== undefined) query.recentLimit = flags.recentLimit;
        const r = await api.observe(aiId, query);
        if (r && r.ok === false) return fail(r.error || 'observe_failed', r.message || '观察失败', { result: r });
        if (flags.prompt) {
          const bundle = buildPromptBundle(r.view || {}, { role: r.ai?.role, phase: r.phase, tokenBudget: Number(flags.tokens) || 1200, tools: TOOLS, names: r.view?.names });
          if (json) printJson(io, { ok: true, aiId, prompt: bundle });
          else outLine(io, `${bundle.system}\n\n${bundle.contextText}\n\n[估算 tokens：system=${bundle.tokens.system} context=${bundle.tokens.context} 合计=${bundle.tokens.total}]`);
          return 0;
        }
        humanOrJson(io, json, r, fmtObserve(r));
        return 0;
      }
      case 'watch': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool watch <aiId> [--since N] [--timeout S] [--filter a,b] [--no-wait] [--cursor <file>]', {}, 2);
        const aiId = positionals[0];
        const query = {};
        if (flags.since !== undefined) query.since = flags.since;
        if (flags.timeout !== undefined) query.timeout = flags.timeout;
        if (flags.filter !== undefined) query.filter = flags.filter;
        // --no-wait 退化为普通轮询：立即返回当前增量。
        if (flags['no-wait'] === true) query.timeout = 0;
        // 持久游标：文件保存上次返回的 seq，下次从这里续传；显式 --since 优先。
        if (typeof flags.cursor === 'string') {
          try {
            const fs = await import('node:fs/promises');
            const saved = Number(String(await fs.readFile(flags.cursor, 'utf8')).trim());
            if (query.since === undefined && Number.isFinite(saved)) query.since = saved;
          } catch { /* 首次运行没有游标文件 */ }
        }
        const r = await api.watch(aiId, query);
        if (r && r.ok === false) return fail(r.error || 'watch_failed', r.message || '监听失败', { result: r });
        if (typeof flags.cursor === 'string' && r && Number.isFinite(Number(r.seq))) {
          const fs = await import('node:fs/promises');
          await fs.writeFile(flags.cursor, String(r.seq), 'utf8');
        }
        const evs = Array.isArray(r?.events) ? r.events : [];
        const human = `监听 ${aiId}：seq=${r?.seq ?? '-'}，新事件 ${evs.length} 条${r?.timeout ? '（超时无新事件）' : ''}`
          + (evs.length ? '\n' + evs.map((e) => `  [seq=${e.seq}] ${e.t || e.type || '?'} ${JSON.stringify(e.data ?? {}).slice(0, 160)}`).join('\n') : '');
        humanOrJson(io, json, r, human);
        return 0;
      }
      case 'plan': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool plan <aiId> --plan \'<json>\' | --file <path|->', {}, 2);
        const aiId = positionals[0];
        const src = await readPlanInput(flags, positionals.slice(1), io);
        if (!src.raw) return fail('missing_plan', '缺少计划 JSON：用 --plan、--file 或位置参数传入', {}, 2);
        let plan;
        try { plan = JSON.parse(src.raw); } catch (err) { return fail('invalid_json', `计划不是合法 JSON（${src.from}）：${err.message}`, {}, 2); }
        if (flags.validate !== false) {
          try {
            const proto = await import('./protocol.js');
            const compiled = proto.compilePlan(plan, {});
            if (compiled.ok === false) {
              const msg = compiled.errors.map((e) => `${e.code}: ${e.message}`).join('；');
              return fail('invalid_plan', `计划校验失败：${msg}`, { errors: compiled.errors, plan }, 2);
            }
          } catch (err) {
            if (err?.code !== 'ERR_MODULE_NOT_FOUND') io.err(`警告：本地计划校验跳过（${err?.message || err}）`);
          }
        }
        const r = await api.plan(aiId, plan);
        const ok = r && r.ok !== false;
        if (!ok) return fail(r?.error || 'plan_failed', r?.message || '计划被拒绝', { result: r });
        humanOrJson(io, json, r, `计划已提交：${r.id || plan.id || '(无 id)'}${r.status ? `（${r.status}）` : ''}${r.duplicate ? '，幂等命中' : ''}`);
        return 0;
      }
      case 'act': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool act <aiId> [--plan ...] [--intent ...] [--say ...] [--vote N] [--priority N] ...', {}, 2);
        const aiId = positionals[0];
        const payload = {};
        if (flags.priority !== undefined) payload.priority = flags.priority;
        if (flags.plan !== undefined) {
          if (flags.plan === true) return fail('missing_plan', '--plan 需要 JSON 字符串（或用 --file）', {}, 2);
          try { payload.plan = typeof flags.plan === 'string' ? JSON.parse(flags.plan) : flags.plan; } catch (err) { return fail('invalid_json', `--plan 不是合法 JSON：${err.message}`, {}, 2); }
        }
        if (flags.file !== undefined) {
          const src = await readPlanInput({ file: flags.file }, [], io);
          try { payload.plan = JSON.parse(src.raw); } catch (err) { return fail('invalid_json', `--file 不是合法 JSON：${err.message}`, {}, 2); }
        }
        if (flags.intent !== undefined) {
          try { payload.intent = typeof flags.intent === 'string' ? JSON.parse(flags.intent) : flags.intent; } catch (err) { return fail('invalid_json', `--intent 不是合法 JSON：${err.message}`, {}, 2); }
        }
        if (flags.say !== undefined) {
          const text = typeof flags.say === 'string' ? flags.say : positionals.slice(1).join(' ');
          if (!String(text).trim()) return fail('missing_text', '--say 需要文本', {}, 2);
          payload.intent = { t: 'say', text: String(text) };
        }
        if (flags.vote !== undefined) payload.intent = { t: 'vote', targetId: String(flags.vote) };
        if (flags.skip === true) payload.intent = { t: 'vote', skip: true };
        if (flags.photo !== undefined) {
          try { payload.intent = { t: 'photo', data: typeof flags.photo === 'string' ? JSON.parse(flags.photo) : flags.photo }; } catch (err) { return fail('invalid_json', `--photo 不是合法 JSON：${err.message}`, {}, 2); }
        }
        if (flags.emote !== undefined) payload.intent = { t: 'emote', data: { id: String(flags.emote) } };
        if (flags.press !== undefined) {
          const key = flags.press === true ? 'E' : String(flags.press);
          const targetId = flags.target ?? flags.targetId;
          payload.intent = { t: 'press', key: key.toUpperCase(), ...(targetId !== undefined ? { targetId: String(targetId) } : {}) };
        }
        if (flags.proposition !== undefined) {
          try { payload.intent = { t: 'proposition', info: typeof flags.proposition === 'string' ? JSON.parse(flags.proposition) : flags.proposition }; } catch (err) { return fail('invalid_json', `--proposition 不是合法 JSON：${err.message}`, {}, 2); }
        }
        if (flags.cancel !== undefined) payload.cancelPlanId = String(flags.cancel);
        if (flags.cancelPlanId !== undefined) payload.cancelPlanId = String(flags.cancelPlanId);
        if (flags.pause === true) payload.control = { action: 'pause' };
        if (flags.resume === true) payload.control = { action: 'resume' };
        if (Object.keys(payload).length === 0) return fail('empty_act', '缺少行动：用 --plan/--intent/--say/--vote/--photo/--emote/--press/--proposition/--cancel/--pause/--resume', {}, 2);
        const r = await api.act(aiId, payload);
        const ok = r && r.ok !== false;
        humanOrJson(io, json, r, ok ? `已执行立即行动：${aiId}（${Object.keys(payload).join(', ')}）` : `立即行动失败：${r?.message || r?.error || JSON.stringify(r).slice(0, 200)}`);
        return ok ? 0 : 1;
      }
      case 'meeting': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool meeting <aiId> [--file <json>] [--question all|suspects|vote|questions|actions]', {}, 2);
        const aiId = positionals[0];
        let meeting = null;
        if (flags.file !== undefined || flags.plan !== undefined || positionals.length > 1) {
          const src = await readPlanInput(flags, positionals.slice(1), io);
          if (src.raw) {
            try { meeting = JSON.parse(src.raw); } catch (err) { return fail('invalid_json', `会议输入不是合法 JSON（${src.from}）：${err.message}`, {}, 2); }
          }
        }
        const payload = { meeting: meeting || {}, question: flags.question || 'all' };
        const r = await api.meeting(aiId, payload);
        if (r && r.ok === false) return fail(r.error || 'meeting_failed', r.message || '会议推理失败', { result: r });
        const report = r.report || r.reports || r;
        if (json) printJson(io, r);
        else outLine(io, report && report.suspects ? formatMeetingReport(r.reports || report) : (r.text || JSON.stringify(r, null, 2)));
        return 0;
      }
      case 'status': {
        const aiId = positionals[0] || flags.aiId || flags.ai;
        const r = await api.status(aiId);
        humanOrJson(io, json, r, fmtStatus(r));
        return 0;
      }
      case 'say': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool say <aiId> <文本...> [--channel public|team]', {}, 2);
        const text = flags.text !== undefined ? String(flags.text) : positionals.slice(1).join(' ');
        if (!text) return fail('missing_text', '缺少发言文本', {}, 2);
        const intent = { t: 'say', text, channel: flags.channel === 'team' ? 'team' : 'public' };
        const r = await api.intent(positionals[0], intent);
        const ok = r && r.ok !== false;
        humanOrJson(io, json, r, ok ? `已发送发言（${intent.channel}）：${text.slice(0, 60)}${text.length > 60 ? '…' : ''}` : `发言失败：${r?.message || r?.error || r?.rejected?.[0]?.reason || JSON.stringify(r).slice(0, 200)}`);
        return ok ? 0 : 1;
      }
      case 'vote': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool vote <aiId> <目标id|skip>', {}, 2);
        const rawTarget = positionals[1] ?? flags.target ?? flags.targetId;
        if (rawTarget === undefined) return fail('missing_target', '投票需要目标 id 或 skip', {}, 2);
        const isSkip = String(rawTarget).toLowerCase() === 'skip';
        const intent = isSkip ? { t: 'vote', skip: true } : { t: 'vote', targetId: String(rawTarget) };
        const r = await api.intent(positionals[0], intent);
        const ok = r && r.ok !== false;
        humanOrJson(io, json, r, ok ? (isSkip ? '已弃票/撤票' : `已投票给玩家 ${rawTarget}`) : `投票失败：${r?.message || r?.error || r?.rejected?.[0]?.reason || JSON.stringify(r).slice(0, 200)}`);
        return ok ? 0 : 1;
      }
      case 'photo': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool photo <aiId>（侦探阶段抓拍当前视野）或在会议阶段 --photo-id <负数 shotId> 提交', {}, 2);
        // 侦探阶段无照片 id 时触发当前视野抓拍；会议阶段用负数 photoId/shotId 提交本地已拍照片。
        const data = {};
        if (flags['photo-id'] !== undefined) data.photoId = flags['photo-id'];
        if (flags.photoId !== undefined) data.photoId = flags.photoId;
        if (flags['shot-id'] !== undefined) data.shotId = flags['shot-id'];
        if (flags.shotId !== undefined) data.shotId = flags.shotId;
        if (flags['record-time'] !== undefined) data.recordTime = flags['record-time'];
        if (flags.recordTime !== undefined) data.recordTime = flags.recordTime;
        if (flags.room !== undefined) data.roomId = flags.room;
        if (flags.roomId !== undefined) data.roomId = flags.roomId;
        const r = await api.intent(positionals[0], { t: 'photo', data });
        const ok = r && r.ok !== false;
        humanOrJson(io, json, r, ok ? '已抓拍或提交照片' : `照片操作失败：${r?.message || r?.error || r?.rejected?.[0]?.reason || JSON.stringify(r).slice(0, 200)}`);
        return ok ? 0 : 1;
      }
      case 'proposition': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool proposition <aiId> --player <id> --time <秒> --room <房间>', {}, 2);
        const playerId = flags.player ?? flags.playerId;
        const time = flags.time;
        const roomId = flags.room ?? flags.roomId;
        if (playerId === undefined || time === undefined || roomId === undefined) return fail('missing_fields', '命题需要 --player、--time、--room', {}, 2);
        const info = { playerId: Number(playerId), time: Number(time), roomId: Number(roomId) };
        if (![info.playerId, info.time, info.roomId].every(Number.isFinite)) return fail('invalid_fields', '--player/--time/--room 必须是数字', {}, 2);
        const r = await api.intent(positionals[0], { t: 'proposition', info });
        const ok = r && r.ok !== false;
        humanOrJson(io, json, r, ok ? `已提交命题：玩家${info.playerId} 在 ${info.time} 秒出现在房间 ${info.roomId}` : `提交命题失败：${r?.message || r?.error || r?.rejected?.[0]?.reason || JSON.stringify(r).slice(0, 200)}`);
        return ok ? 0 : 1;
      }
      case 'press': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool press <aiId> [E|Q] [--target <设备id>]', {}, 2);
        const rawKey = positionals[1] ?? flags.key ?? flags.press ?? 'E';
        const key = String(rawKey).toUpperCase();
        if (key !== 'E' && key !== 'Q') return fail('invalid_press_key', '按键只能是 E 或 Q', {}, 2);
        const targetRaw = flags.target ?? flags.targetId;
        const intent = { t: 'press', key, ...(targetRaw !== undefined ? { targetId: String(targetRaw) } : {}) };
        const r = await api.intent(positionals[0], intent);
        const ok = r && r.ok !== false;
        humanOrJson(io, json, r, ok ? `已发送按键 ${key}${intent.targetId ? `（目标设备 ${intent.targetId}）` : ''}` : `按键失败：${r?.message || r?.error || r?.rejected?.[0]?.reason || JSON.stringify(r).slice(0, 200)}`);
        return ok ? 0 : 1;
      }
      case 'prompt': {
        if (!needPos(0)) return fail('missing_ai_id', '用法：dttool prompt <aiId> [--tokens N] [--role R] [--phase P]', {}, 2);
        const r = await api.observe(positionals[0], {});
        if (r && r.ok === false) return fail(r.error || 'observe_failed', r.message || '观察失败', { result: r });
        const role = flags.role ? (normalizeRole(flags.role) || flags.role) : (r.ai?.role || r.view?.self?.role || 'white');
        const bundle = buildPromptBundle(r.view || {}, { role, phase: flags.phase || r.phase, tokenBudget: Number(flags.tokens) || 1200, tools: TOOLS, names: r.view?.names });
        if (json) printJson(io, { ok: true, aiId: positionals[0], prompt: bundle });
        else outLine(io, `${bundle.system}\n\n${bundle.contextText}\n\n[估算 tokens：system=${bundle.tokens.system} context=${bundle.tokens.context} tools=${bundle.tokens.tools} 合计=${bundle.tokens.total}]`);
        return 0;
      }
      default:
        errLine(io, `未知命令：${command}`);
        printHelp(io);
        return 2;
    }
  } catch (err) {
    return fail(err?.name === 'ApiError' ? (err.code || 'api_error') : 'internal_error', String(err?.message || err));
  }
}

export { CLI_VERSION, TOOLS, formatMeetingReport, DEFAULT_RULES };

export default { parseArgv, runCli, createApiServer, startServe, meetingInputFromView, TOOLS, AgentMiddleware };
