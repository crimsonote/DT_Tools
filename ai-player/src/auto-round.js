// 作用：驱动单个或多个假人进入自动任务策略并等待一整局结束；只调用中间层高层接口和读取日志。

function sleepDefault(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function missionSummary(view) {
  const mission = view?.mission && typeof view.mission === 'object' ? view.mission : null;
  const progress = Array.isArray(mission?.progressMissionTypes) ? mission.progressMissionTypes.map(Number).filter(Number.isFinite) : [];
  const waiting = Array.isArray(mission?.waitMissionTypes) ? mission.waitMissionTypes.map(Number).filter(Number.isFinite) : [];
  return { progress, waiting };
}

function formatIds(list) {
  return list.length ? list.map((n) => `#${n}`).join('、') : '无';
}

/**
 * 配置自动任务策略并持续跟踪到对局结束。
 * 对局自然结束后可能快速回到大厅，因此“已进入生存/调查后再回大厅”也判定为本局完成。
 */
export async function runAutoRound({
  api,
  aiId = null,
  maxSeconds = 900,
  pollMs = 500,
  once = false,
  register = true,
  name = '自动测试',
  role = 'white',
  log = () => {},
  now = Date.now,
  sleep = sleepDefault,
} = {}) {
  const emit = (level, message) => {
    try {
      log(level, message);
    } catch {
      // 日志异常不影响自动化流程。
    }
  };
  if (!api || typeof api.status !== 'function' || typeof api.setPolicy !== 'function') {
    return { ok: false, code: 'invalid_api', message: 'auto-round 需要可用的中间层 API' };
  }
  const poll = Math.max(100, Number(pollMs) || 500);
  const timeoutMs = Math.max(1000, (Number(maxSeconds) || 900) * 1000);
  const startedAt = now();

  let baseStatus;
  try {
    baseStatus = await api.status();
  } catch (err) {
    return { ok: false, code: 'status_failed', message: String(err?.message || err) };
  }
  let selected = aiId ? String(aiId) : null;
  const reported = Array.isArray(baseStatus?.ais) ? baseStatus.ais : [];
  if (!selected && reported.length) selected = String(reported[0].aiId);
  const exists = selected != null && reported.some((a) => String(a?.aiId) === selected);
  if (!exists) {
    if (!register) {
      return { ok: false, code: 'no_ai', message: selected ? `未找到 AI：${selected}` : '当前没有 AI，且已禁用自动注册' };
    }
    selected = selected || 'ai-1';
    if (typeof api.register !== 'function') {
      return { ok: false, code: 'register_unavailable', message: '中间层 API 不支持注册 AI' };
    }
    try {
      const reg = await api.register({ aiId: selected, name, role, autoReady: true, remote: true });
      if (!reg || reg.ok === false) {
        return {
          ok: false,
          code: reg?.error || 'register_failed',
          message: reg?.message || reg?.error || `注册 AI 失败：${selected}`,
          result: reg,
        };
      }
      emit('info', `已注册自动测试假人：${selected}`);
    } catch (err) {
      return { ok: false, code: 'register_failed', message: String(err?.message || err) };
    }
  }

  const policy = {
    autoReady: true,
    autoTasks: true,
    autoSabotage: false,
    autoAttack: false,
    taskNavMode: 'fastest',
  };
  try {
    const applied = await api.setPolicy(selected, policy);
    if (!applied || applied.ok === false) {
      return {
        ok: false,
        code: applied?.error || 'policy_failed',
        message: applied?.message || applied?.error || '设置自动任务策略失败',
        result: applied,
      };
    }
  } catch (err) {
    return { ok: false, code: 'policy_failed', message: String(err?.message || err) };
  }
  emit('info', `自动整局策略已设置：AI=${selected}（自动任务，禁破坏/攻击，最快导航）`);

  if (typeof api.request === 'function') {
    try {
      const mw = await api.request('GET', '/api/middleware/status');
      if (mw?.autoMission?.enabled !== true) {
        emit('warn', '自动任务补发未启用；请用 AI_PLAYER_AUTO_TEST_MISSIONS=1 启动 dttool serve');
      }
    } catch {
      // 兼容未提供中间层状态的旧服务。
    }
  }

  const readStatus = async () => {
    try {
      return await api.status(selected);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  };

  if (once) {
    const status = await readStatus();
    emit('info', `自动整局检查完成：AI=${selected}，阶段=${status?.phase ?? '-'}`);
    return { ok: status?.ok !== false, aiId: selected, policy, status, once: true };
  }

  let lastLine = '';
  let lastTasksDone = null;
  let seenField = false;
  let seenRoundId = null;
  let lastError = null;
  for (;;) {
    const status = await readStatus();
    if (status?.ok !== false && status?.ai) {
      lastError = null;
      const phase = String(status.phase ?? status.ai.phase ?? '');
      const view = status.ai.view ?? {};
      const { progress, waiting } = missionSummary(view);
      const currentTask = status.ai.currentTaskId ?? null;
      const done = Number(status.ai.stats?.tasksDone ?? 0);
      const failed = Number(status.ai.stats?.failed ?? 0);
      if (phase === 'survive' || phase === 'detective') seenField = true;
      if (status.roundId != null) {
        if (seenRoundId != null && String(status.roundId) !== String(seenRoundId) && seenField) {
          emit('info', `对局已切换，自动整局完成：AI=${selected}`);
          return {
            ok: true, completed: true, reason: 'round_changed', aiId: selected,
            elapsedMs: now() - startedAt, status,
          };
        }
        if (seenRoundId == null) seenRoundId = status.roundId;
      }
      const line = `阶段=${phase || '-'} 进行中=${formatIds(progress)} 等待=${formatIds(waiting)} 当前动作=${currentTask || '无'} 已完成动作=${done} 失败=${failed}`;
      if (line !== lastLine) {
        emit('info', line);
        lastLine = line;
      }
      if (lastTasksDone == null) lastTasksDone = done;
      if (done > lastTasksDone) {
        emit('info', `假人完成自动动作数：${lastTasksDone} -> ${done}`);
        lastTasksDone = done;
      }
      if (phase === 'ended' || (seenField && phase === 'lobby')) {
        emit('info', `自动整局完成：AI=${selected}，耗时 ${Math.round((now() - startedAt) / 1000)} 秒`);
        return {
          ok: true,
          completed: true,
          reason: phase === 'ended' ? 'ended' : 'returned_lobby',
          aiId: selected,
          elapsedMs: now() - startedAt,
          status,
        };
      }
    } else {
      const message = status?.error || status?.message || '读取状态失败';
      if (message !== lastError) {
        emit('warn', `自动整局等待状态：${message}`);
        lastError = message;
      }
    }
    if (now() - startedAt >= timeoutMs) {
      return {
        ok: false,
        code: 'timeout',
        message: `自动整局在 ${Math.round(timeoutMs / 1000)} 秒内未结束`,
        aiId: selected,
        elapsedMs: now() - startedAt,
      };
    }
    await sleep(poll);
  }
}

export default { runAutoRound };
