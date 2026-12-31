// ai-player/src/mcp.js
// 零依赖的 MCP stdio 服务端（JSON-RPC 2.0，换行分隔 JSON）。
// 协议方法：initialize / notifications/initialized / ping / tools/list / tools/call（以及任何 notifications/* 静默忽略）。
// 设计要点：
// - 工具处理函数只调用注入的 api（接口与 CLI 共享）；mcp.js 不直接依赖游戏、不直接依赖 core.js。
// - 默认 api 为 HTTP 客户端（createHttpApi），访问中间层服务（AI_PLAYER_URL，默认 http://127.0.0.1:3170）。
// - 未知工具 / 参数校验失败走 JSON-RPC error（-32602）；工具业务失败走 result.isError=true。

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
export const DEFAULT_SERVER_URL = 'http://127.0.0.1:3170';
export const SERVER_NAME = 'dttool';
export const SERVER_VERSION = '0.1.0';

const ID_SCHEMA = { type: 'string', minLength: 1, maxLength: 80 };
const PLAN_SCHEMA = {
  type: 'object',
  description: '计划 DSL：{id?, priority?(0-1000), phase?, conditions?, steps:[...]}；步骤支持 say/emote/vote/proposition/photo/moveTo/goto/interact/press({key:"E"|"Q", targetId?, index?, color?})/tablet/attack/useSkill/report/discover/carryCorpse/putCorpse/destroyEvidence/dropItem/pick/ready/wait/stop，以及 if/then/else、repeat。press 是生存/侦探/大厅可用的按键交互（会议不可用）。',
  additionalProperties: true,
};
const MEETING_SCHEMA = {
  type: 'object',
  description: '会议推理输入（全部可选）：{self, players, names, currentTime, round, rules, clues, observations, statements, photos, propositions, ownPhotos, deaths, votes, knownRoles}。省略时服务端用该 AI 的运行时视图拼装。',
  additionalProperties: true,
};

/** 工具表（MCP tools/list 返回；也是文档与测试的单一来源）。 */
export const TOOLS = Object.freeze([
  {
    name: 'dttool_register_ai',
    description: '注册一个 AI 玩家：默认先通知模组创建游戏内合成玩家，再建立本地会话；remote:false 时只注册本地会话。传 aiId 与可选 name/characterId/role(white|black|mastermind)/team/policy/seed。重复注册同 aiId 视为幂等。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        name: { type: 'string', maxLength: 40 },
        characterId: { oneOf: [{ type: 'number' }, { type: 'string' }] },
        role: { type: 'string', enum: ['white', 'black', 'mastermind'] },
        team: { type: 'string', maxLength: 32 },
        policy: { type: 'string', maxLength: 40 },
        seed: { oneOf: [{ type: 'number' }, { type: 'string' }] },
        autoReady: { type: 'boolean' },
        remote: { type: 'boolean', description: '默认 true；false 只注册本地会话，不创建游戏内玩家。' },
      },
      required: ['aiId'],
      additionalProperties: true,
    },
  },
  {
    name: 'dttool_remove_ai',
    description: '注销一个 AI 玩家：通知模组移除游戏内合成玩家（只能在大厅/结算阶段），并删除本地会话与其未完成计划。',
    inputSchema: {
      type: 'object',
      properties: { aiId: ID_SCHEMA },
      required: ['aiId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_observe',
    description: '观察某个 AI 的当前局面：返回紧凑的观察结果（自己的状态、存活/死亡玩家、自己的线索、阶段、队友私有信息、近期事件、当前任务/回执）。做任何计划或发言前先调用它。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        recentLimit: { type: 'integer', minimum: 0, maximum: 50 },
        format: { type: 'string', enum: ['json', 'compact'] },
      },
      required: ['aiId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_plan',
    description: '为某个 AI 提交一份计划（计划 DSL）。计划按优先级/阶段由运行时调度执行；步骤可为低级意图或 if/repeat 控制结构。建议先 dttool_observe 再 plan。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        plan: PLAN_SCHEMA,
      },
      required: ['aiId', 'plan'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_act',
    description: '立即行动/抢占：提交一份临时高优先级计划（临时改优先级），或直接提交单个意图（say/vote/photo/proposition/emote/press/…），或取消计划、暂停/恢复。优先级建议 900–1000；press 意图形如 {t:"press", key:"E"|"Q", targetId?}。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        plan: PLAN_SCHEMA,
        priority: { type: 'integer', minimum: 0, maximum: 1000 },
        intent: { type: 'object', additionalProperties: true, description: '单个意图：{t|action|type, ...} 或 {type:"say", text}。' },
        intents: { type: 'array', items: { type: 'object', additionalProperties: true }, maxItems: 20 },
        cancelPlanId: { type: 'string', minLength: 1, maxLength: 80 },
        control: { type: 'object', additionalProperties: true, description: '运行时控制：{action:"pause"|"resume"|"add"|"remove"|"removeAll", ...}' },
      },
      required: ['aiId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_meeting',
    description: '生成会议推理报告：输入自己的线索、公开照片/命题、发言、投票记录、死亡信息、已知身份与投票规则（可省略，服务端用运行时视图拼装），返回嫌疑人评分（killer/mastermind 两个假设）、矛盾点、追问、发言/命题/照片建议与投票建议（含双黑顺投与二次投票预案）。拒绝场外信息。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        meeting: MEETING_SCHEMA,
        question: { type: 'string', enum: ['all', 'suspects', 'vote', 'questions', 'actions'], description: '只取报告的一部分；默认 all。' },
      },
      required: ['aiId'],
      additionalProperties: true,
    },
  },
  {
    name: 'dttool_say',
    description: '让某个 AI 在游戏内发言（会议讨论/大厅/生存发信机等）。text 最长 240 字；channel=team 仅黑方阵营可用。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        text: { type: 'string', minLength: 1, maxLength: 240 },
        channel: { type: 'string', enum: ['public', 'team'] },
      },
      required: ['aiId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_photo',
    description: '侦探阶段让该 AI 抓拍当前视野（不传 photoId），返回本地负 shotId；会议讨论阶段传负数 photoId（本地已拍照片）提交，或传正数引用已注册素材。伪造照片尚未实现，不接受 forged。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        photoId: { oneOf: [{ type: 'string' }, { type: 'number' }], description: '照片 id：省略表示侦探阶段抓拍；负数表示本地已拍照片（如 -1）；正数表示引用的已注册素材。' },
        recordTime: { type: 'number', description: '拍摄时的游戏时间（秒）；0 或缺省表示拍摄时间未知。' },
        roomId: { type: 'number', description: '拍摄所在房间 id。' },
      },
      required: ['aiId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_proposition',
    description: '让某个 AI 在会议中提交命题（每人一次）。命题格式 {info:{playerId,time,roomId}}。命题是否被接受由服务端规则判定（本人 / 黑方 / 服务端已有线索）；白方与黑幕不能伪造命题，黑方可以。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        info: {
          type: 'object',
          properties: {
            playerId: { type: 'number' },
            time: { type: 'number' },
            roomId: { type: 'number' },
          },
          required: ['playerId', 'time', 'roomId'],
          additionalProperties: false,
        },
      },
      required: ['aiId', 'info'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_vote',
    description: '让某个 AI 在会议投票阶段投票：targetId 为目标玩家 id，或 skip:true 表示弃票/撤票（不推荐弃票：无人投票或最高票并列等于黑方获胜）。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        targetId: { oneOf: [{ type: 'string' }, { type: 'number' }] },
        skip: { type: 'boolean' },
      },
      required: ['aiId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_status',
    description: '查看中间层与 AI 会话状态：运行中/阶段/已注册 AI/计划与回执摘要。传 aiId 时附带该 AI 的观察摘要。',
    inputSchema: {
      type: 'object',
      properties: { aiId: ID_SCHEMA },
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_set_goal',
    description: '给 AI 设置高层目标。支持 {type:"wait",ms}、{type:"move",pointId}、{type:"task",missionType}、{type:"alibi",kind?}、{type:"interact",pointId,targetId,key?}、{type:"ready"}、{type:"stop"}，也支持 wait/move/task/alibi/interact/ready/stop 简写；走位、开门、按键和任务步骤由程序展开。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        goal: {
          oneOf: [
            { type: 'string', maxLength: 240 },
            { type: 'object', additionalProperties: true },
          ],
        },
        priority: { type: 'integer', minimum: 0, maximum: 1000 },
        constraints: { type: 'object', additionalProperties: true },
      },
      required: ['aiId', 'goal'],
      additionalProperties: true,
    },
  },
  {
    name: 'dttool_set_policy',
    description: '设置某个 AI 的策略参数，例如不在场证明强度、资源偏好、是否允许低优先级行为。只改外部程序，不重启游戏。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        policy: { type: 'object', additionalProperties: true },
      },
      required: ['aiId', 'policy'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_submit_points',
    description: '提交语义路径点或自定义坐标。程序会调用模组校验地图、物理净空和连接性；非法点不会进入路线。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        points: { type: 'array', items: { type: 'object', additionalProperties: true }, minItems: 1, maxItems: 32 },
        tolerance: { type: 'number', minimum: 0 },
        checkReachability: { type: 'boolean' },
      },
      required: ['points'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_answer_decision',
    description: '回答程序提出的结构化决策请求。不要在普通寻路、交互或任务执行步骤上调用。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        decisionId: { type: 'string', minLength: 1, maxLength: 80 },
        choice: { type: 'string', minLength: 1, maxLength: 120 },
        data: { type: 'object', additionalProperties: true },
      },
      required: ['aiId', 'decisionId', 'choice'],
      additionalProperties: false,
    },
  },
  {
    name: 'dttool_interrupt',
    description: '中断某个 AI：可停止当前动作、取消外部任务或暂停会话。游戏内合成玩家仍保留，便于重连恢复。',
    inputSchema: {
      type: 'object',
      properties: {
        aiId: ID_SCHEMA,
        action: { type: 'string', enum: ['stop', 'pause', 'cancel_tasks', 'safe_hold'] },
        reason: { type: 'string', maxLength: 240 },
      },
      required: ['aiId'],
      additionalProperties: false,
    },
  },
]);

// ---------------------------------------------------------------------------
// JSON Schema 子集校验（够用即可：type/required/properties/enum/minimum/maximum/minLength/maxLength/minItems/maxItems/items/oneOf/additionalProperties）
// ---------------------------------------------------------------------------

function typeOfValue(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function validateSchema(schema, value, path = '$', issues = []) {
  if (!schema || typeof schema !== 'object') return issues;
  if (schema.oneOf) {
    const passing = schema.oneOf.filter((s) => validateSchema(s, value, path, []).length === 0);
    if (passing.length === 0) issues.push({ path, message: '不符合任何允许的类型' });
    return issues;
  }
  if (schema.type) {
    const actual = typeOfValue(value);
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = allowed.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) { issues.push({ path, message: `类型应为 ${allowed.join('|')}，实际为 ${actual}` }); return issues; }
  }
  if (schema.enum && !schema.enum.some((x) => x === value)) {
    issues.push({ path, message: `取值必须是 ${schema.enum.map((x) => JSON.stringify(x)).join('/')} 之一` });
  }
  if (typeof value === 'string') {
    if (schema.minLength != null && [...value].length < schema.minLength) issues.push({ path, message: `字符串长度至少 ${schema.minLength}` });
    if (schema.maxLength != null && [...value].length > schema.maxLength) issues.push({ path, message: `字符串长度最多 ${schema.maxLength}` });
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) issues.push({ path, message: '必须是有限数字' });
    if (schema.minimum != null && value < schema.minimum) issues.push({ path, message: `不得小于 ${schema.minimum}` });
    if (schema.maximum != null && value > schema.maximum) issues.push({ path, message: `不得大于 ${schema.maximum}` });
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) issues.push({ path, message: `至少 ${schema.minItems} 项` });
    if (schema.maxItems != null && value.length > schema.maxItems) issues.push({ path, message: `最多 ${schema.maxItems} 项` });
    if (schema.items) value.forEach((item, i) => validateSchema(schema.items, item, `${path}[${i}]`, issues));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {};
    for (const req of schema.required || []) {
      if (value[req] === undefined) issues.push({ path, message: `缺少必填字段 ${req}` });
    }
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) validateSchema(props[k], v, `${path}.${k}`, issues);
      else if (schema.additionalProperties === false) issues.push({ path: `${path}.${k}`, message: `不允许多余字段 ${k}` });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// API 错误与默认 HTTP 客户端
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'api_error', body = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/**
 * 默认 api：通过 HTTP 访问中间层服务（cli.js 的 `dttool serve` 启动）。
 * 每个方法返回服务端 JSON（{ok, ...}）；网络/HTTP 错误抛 ApiError。
 * @param {{baseUrl?: string, fetchImpl?: Function, timeoutMs?: number, headers?: object}} opts
 */
export function createHttpApi(opts = {}) {
  const baseUrl = String(opts.baseUrl || process.env.AI_PLAYER_URL || DEFAULT_SERVER_URL).replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000;
  if (typeof fetchImpl !== 'function') throw new Error('createHttpApi 需要 fetch（Node 18+ 内置）或传入 fetchImpl');

  async function request(method, path, body, options = {}) {
    const url = baseUrl + path;
    const timeout = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : timeoutMs;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeout) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers || {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller ? controller.signal : undefined,
      });
    } catch (err) {
      const msg = err?.name === 'AbortError' ? `请求超时（${timeout}ms）` : String(err?.cause?.code || err?.message || err);
      throw new ApiError(`无法连接中间层服务 ${baseUrl}：${msg}。请确认已运行 \`dttool serve\``, { code: 'api_unreachable', status: 0 });
    } finally {
      if (timer) clearTimeout(timer);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const message = data?.message || data?.error || `HTTP ${res.status}`;
      throw new ApiError(String(message), { status: res.status, code: data?.error || `http_${res.status}`, body: data });
    }
    return data ?? { ok: true };
  }

  const enc = encodeURIComponent;
  return {
    baseUrl,
    request,
    status: (aiId) => request('GET', aiId != null ? `/api/status?aiId=${enc(String(aiId))}` : '/api/status'),
    list: () => request('GET', '/api/ais'),
    register: (def) => request('POST', '/api/ais', def),
    remove: (aiId) => request('DELETE', `/api/ais/${enc(String(aiId))}`),
    observe: (aiId, query = {}) => {
      const qs = new URLSearchParams();
      if (query.recentLimit != null) qs.set('recentLimit', String(query.recentLimit));
      if (query.format) qs.set('format', String(query.format));
      const q = qs.toString();
      return request('GET', `/api/ais/${enc(String(aiId))}/observe${q ? '?' + q : ''}`);
    },
    // 长轮询：有新事件立即返回，超时返回空。请求超时留出等待时间 + 余量。
    watch: (aiId, query = {}) => {
      const qs = new URLSearchParams();
      if (query.since != null) qs.set('since', String(query.since));
      if (query.timeout != null) qs.set('timeout', String(query.timeout));
      if (query.filter != null) qs.set('filter', String(query.filter));
      const q = qs.toString();
      const waitSec = Math.min(30, Math.max(0, Number(query.timeout) || 0));
      return request('GET', `/api/ais/${enc(String(aiId))}/watch${q ? '?' + q : ''}`, undefined, { timeoutMs: (waitSec + 5) * 1000 });
    },
    plan: (aiId, plan) => request('POST', `/api/ais/${enc(String(aiId))}/plan`, plan),
    cancelPlan: (aiId, planId) => request('POST', `/api/ais/${enc(String(aiId))}/cancel`, { planId }),
    act: (aiId, payload) => request('POST', `/api/ais/${enc(String(aiId))}/act`, payload),
    intent: (aiId, intent) => request('POST', `/api/ais/${enc(String(aiId))}/intent`, { intent }),
    intents: (aiId, intents) => request('POST', `/api/ais/${enc(String(aiId))}/intents`, { intents }),
    meeting: (aiId, payload = {}) => request('POST', `/api/ais/${enc(String(aiId))}/meeting`, payload),
    control: (action, payload = {}) => request('POST', '/api/control', { action, ...payload }),
    setGoal: (aiId, goal) => request('POST', `/api/ais/${enc(String(aiId))}/goal`, goal),
    setPolicy: (aiId, policy) => request('POST', `/api/ais/${enc(String(aiId))}/policy`, { policy }),
    submitPoints: (points, options = {}) => request('POST', '/api/middleware/points', { points, options }),
    answerDecision: (aiId, payload) => request('POST', `/api/ais/${enc(String(aiId))}/decision`, payload),
    interrupt: (aiId, payload = {}) => request('POST', `/api/ais/${enc(String(aiId))}/interrupt`, payload),
  };
}

// ---------------------------------------------------------------------------
// 工具处理
// ---------------------------------------------------------------------------

function toolResult(payload, { isError = false } = {}) {
  const structured = payload && typeof payload === 'object' ? payload : { ok: true, result: payload };
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
    isError,
  };
}

/** 构造工具处理器：每个处理器返回任意值（会被包成 MCP tools/call 结果）。 */
export function createToolHandlers(api) {
  if (!api || typeof api !== 'object') throw new Error('createToolHandlers 需要 api 对象');
  return {
    dttool_register_ai: async (args) => {
      const def = { ...args };
      return api.register(def);
    },
    dttool_remove_ai: async (args) => api.remove(args.aiId),
    dttool_observe: async (args) => {
      // 只传显式给出的查询参数（避免 undefined 键进入响应对象）。
      const query = {};
      if (args.recentLimit !== undefined) query.recentLimit = args.recentLimit;
      if (args.format !== undefined) query.format = args.format;
      return api.observe(args.aiId, query);
    },
    dttool_plan: async (args) => api.plan(args.aiId, args.plan),
    dttool_act: async (args) => {
      const payload = {};
      if (args.plan !== undefined) payload.plan = { ...args.plan, ...(args.priority != null && args.plan.priority == null ? { priority: args.priority } : {}) };
      if (args.intent !== undefined) payload.intent = args.intent;
      if (args.intents !== undefined) payload.intents = args.intents;
      if (args.cancelPlanId !== undefined) payload.cancelPlanId = args.cancelPlanId;
      if (args.control !== undefined) payload.control = args.control;
      if (args.priority != null) payload.priority = args.priority;
      return api.act(args.aiId, payload);
    },
    dttool_meeting: async (args) => {
      const result = await api.meeting(args.aiId, { meeting: args.meeting || {}, question: args.question || 'all' });
      return result;
    },
    dttool_say: async (args) => api.intent(args.aiId, { t: 'say', text: args.text, channel: args.channel || 'public' }),
    dttool_photo: async (args) => {
      const { aiId, ...data } = args;
      return api.intent(aiId, { t: 'photo', data });
    },
    dttool_proposition: async (args) => api.intent(args.aiId, { t: 'proposition', info: args.info }),
    dttool_vote: async (args) => {
      if (args.skip === true && args.targetId !== undefined) {
        const err = new Error('vote 不能同时给 targetId 和 skip:true');
        err.code = 'invalid_params';
        throw err;
      }
      if (args.skip !== true && args.targetId === undefined) {
        const err = new Error('vote 需要 targetId 或 skip:true');
        err.code = 'invalid_params';
        throw err;
      }
      return api.intent(args.aiId, args.skip === true ? { t: 'vote', skip: true } : { t: 'vote', targetId: String(args.targetId) });
    },
    dttool_status: async (args) => api.status(args.aiId),
    dttool_set_goal: async (args) => api.setGoal(args.aiId, {
      goal: args.goal,
      priority: args.priority,
      constraints: args.constraints,
    }),
    dttool_set_policy: async (args) => api.setPolicy(args.aiId, args.policy),
    dttool_submit_points: async (args) => api.submitPoints(args.points, {
      ...(args.tolerance !== undefined ? { tolerance: args.tolerance } : {}),
      ...(args.checkReachability !== undefined ? { checkReachability: args.checkReachability } : {}),
      ...(args.aiId ? { aiId: args.aiId } : {}),
    }),
    dttool_answer_decision: async (args) => api.answerDecision(args.aiId, {
      decisionId: args.decisionId,
      choice: args.choice,
      data: args.data,
    }),
    dttool_interrupt: async (args) => api.interrupt(args.aiId, {
      action: args.action || 'stop',
      reason: args.reason,
    }),
  };
}

// ---------------------------------------------------------------------------
// JSON-RPC / MCP 服务
// ---------------------------------------------------------------------------

export const RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

/**
 * 创建 MCP 服务对象。
 * @param {{api: object, name?: string, version?: string, tools?: Array, logger?: Function}} opts
 * @returns {{handleMessage(raw: string|object): Promise<object|null>, handleLine(line: string): Promise<object|null>, tools: Array, serverInfo: object}}
 */
export function createMcpServer(opts = {}) {
  const api = opts.api;
  if (!api || typeof api !== 'object') throw new Error('createMcpServer 需要注入 api');
  const tools = Array.isArray(opts.tools) ? opts.tools : [...TOOLS];
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const handlers = createToolHandlers(api);
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};
  const serverInfo = { name: opts.name || SERVER_NAME, version: opts.version || SERVER_VERSION };

  async function callTool(params) {
    if (!params || typeof params !== 'object' || typeof params.name !== 'string' || !params.name) {
      return rpcError(params?.id ?? null, RPC_ERRORS.INVALID_PARAMS, 'tools/call 需要 params.name（字符串）');
    }
    const tool = toolByName.get(params.name);
    if (!tool) return rpcError(null, RPC_ERRORS.INVALID_PARAMS, `未知工具: ${params.name}`, { tool: params.name, code: 'unknown_tool' });
    const args = params.arguments === undefined ? {} : params.arguments;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return rpcError(null, RPC_ERRORS.INVALID_PARAMS, 'tools/call 的 arguments 必须是对象');
    }
    const issues = validateSchema(tool.inputSchema, args, '$', []);
    if (issues.length) {
      return rpcError(null, RPC_ERRORS.INVALID_PARAMS, `参数校验失败（${params.name}）：${issues.map((i) => `${i.path} ${i.message}`).join('；')}`, { tool: params.name, issues });
    }
    const handler = handlers[params.name];
    if (typeof handler !== 'function') return rpcError(null, RPC_ERRORS.INTERNAL_ERROR, `工具未实现: ${params.name}`);
    try {
      const result = await handler(args, { api, tool });
      const isError = Boolean(result && typeof result === 'object' && result.ok === false);
      return { result: toolResult(result, { isError }) };
    } catch (err) {
      if (err && err.code === 'invalid_params') {
        return rpcError(null, RPC_ERRORS.INVALID_PARAMS, String(err.message || '参数校验失败'));
      }
      if (err instanceof ApiError || (err && err.name === 'ApiError')) {
        const structured = { ok: false, error: err.code || 'api_error', message: err.message, status: err.status || 0 };
        // 把服务端返回的可操作提示（例如 chat_budget 的 retryAt）透传给 LLM。
        if (err.body && typeof err.body === 'object') {
          if (err.body.retryAt != null) structured.retryAt = err.body.retryAt;
          if (err.body.error && !structured.error) structured.error = err.body.error;
        }
        return { result: toolResult(structured, { isError: true }) };
      }
      logger('warn', `工具 ${params.name} 执行异常: ${err?.stack || err}`);
      return { result: toolResult({ ok: false, error: 'internal_error', message: String(err?.message || err) }, { isError: true }) };
    }
  }

  async function dispatch(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return rpcError(null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request：消息必须是 JSON-RPC 对象');
    }
    if (msg.jsonrpc !== '2.0') {
      return rpcError(msg.id ?? null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request：jsonrpc 必须为 "2.0"');
    }
    if (typeof msg.method !== 'string' || !msg.method) {
      return rpcError(msg.id ?? null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request：缺少 method');
    }
    const isNotification = !Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined;
    const id = msg.id ?? null;
    const params = msg.params ?? {};

    // 通知：永远不回包
    if (isNotification) {
      if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') return null;
      if (msg.method.startsWith('notifications/')) return null;
      return null;
    }

    let out;
    try {
      switch (msg.method) {
        case 'initialize': {
          const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
          const protocolVersion = requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSION;
          out = rpcResult(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false }, logging: {} },
            serverInfo,
            instructions: '你是《Deadly Trick》对局中的 AI 玩家。先用 dttool_observe 观察局面，再用 dttool_plan/dttool_act 行动；会议中先用 dttool_meeting 生成推理报告，再用 dttool_say/dttool_proposition/dttool_photo/dttool_vote 发言与投票。只使用游戏内合法可见的信息。',
          });
          break;
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          out = null;
          break;
        case 'ping':
          out = rpcResult(id, {});
          break;
        case 'tools/list':
          out = rpcResult(id, { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
          break;
        case 'tools/call': {
          const r = await callTool(params);
          out = r.error ? { jsonrpc: '2.0', id, error: r.error } : rpcResult(id, r.result);
          break;
        }
        default:
          out = rpcError(id, RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
      }
    } catch (err) {
      logger('error', `处理 ${msg.method} 异常: ${err?.stack || err}`);
      out = rpcError(id, RPC_ERRORS.INTERNAL_ERROR, 'Internal error', { message: String(err?.message || err) });
    }
    return out;
  }

  /** 处理一条原始 JSON 文本（或对象），返回响应对象或 null（通知）。解析失败返回 -32700。 */
  async function handleMessage(raw) {
    let msg;
    if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
      const line = String(raw).trim();
      if (!line) return null;
      try { msg = JSON.parse(line); } catch (err) {
        return rpcError(null, RPC_ERRORS.PARSE_ERROR, `Parse error: ${String(err?.message || err)}`);
      }
    } else {
      msg = raw;
    }
    // 批量请求（JSON-RPC 2.0 数组）：逐条处理，过滤掉通知的空响应
    if (Array.isArray(msg)) {
      if (msg.length === 0) return rpcError(null, RPC_ERRORS.INVALID_REQUEST, 'Invalid Request：空批量');
      const outs = [];
      for (const m of msg) { const r = await dispatch(m); if (r) outs.push(r); }
      return outs.length ? outs : null;
    }
    return dispatch(msg);
  }

  return { handleMessage, handleLine: handleMessage, tools, serverInfo, toolByName };
}

/**
 * 在流上运行 MCP stdio 服务：逐行读取 JSON-RPC，逐行写回响应。
 * @param {{api: object, input: NodeJS.ReadableStream, output: NodeJS.WritableStream, logger?: Function, name?: string, version?: string}} opts
 * @returns {{close(): void, done: Promise<void>}}
 */
export function serveStdio(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const logger = typeof opts.logger === 'function' ? opts.logger : () => {};
  const server = createMcpServer({ api: opts.api, name: opts.name, version: opts.version, logger, tools: opts.tools });
  let buffer = '';
  let closed = false;
  let ended = false;
  let chain = Promise.resolve();
  const write = (obj) => {
    if (closed || !obj) return;
    output.write(JSON.stringify(obj) + '\n');
  };
  // 逐条排队处理：响应按请求顺序写回（也保证输入结束后 done 等到全部响应写完）。
  const enqueue = (raw) => {
    chain = chain
      .then(() => server.handleMessage(raw))
      .then((resp) => { if (resp) write(resp); })
      .catch((err) => {
        logger('error', `处理消息失败: ${err?.stack || err}`);
        write(rpcError(null, RPC_ERRORS.INTERNAL_ERROR, 'Internal error'));
      });
  };

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line.trim()) enqueue(line);
    }
  };
  const onEnd = () => {
    if (buffer.trim()) {
      const rest = buffer.replace(/\r$/, '');
      buffer = '';
      enqueue(rest);
    }
    ended = true;
    chain.finally(finish);
  };
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const finish = () => { if (!closed) { closed = true; resolveDone(); } };

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', (err) => { logger('error', `stdin 错误: ${err?.message || err}`); ended = true; chain.finally(finish); });
  input.resume?.();
  return {
    server,
    close() { ended = true; finish(); input.off?.('data', onData); },
    done,
  };
}

export default {
  MCP_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  DEFAULT_SERVER_URL,
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  RPC_ERRORS,
  ApiError,
  createHttpApi,
  createToolHandlers,
  createMcpServer,
  serveStdio,
  validateSchema,
};
