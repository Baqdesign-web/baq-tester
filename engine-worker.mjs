/**
 * Движок адаптивного нагрузочного теста (worker thread).
 *
 * Не идёт по фиксированным этапам, а ищет предел сервера:
 *   1. плавно повышает число виртуальных пользователей (рост ~×1.6);
 *   2. как только сервер начинает деградировать — фиксирует верхнюю границу;
 *   3. бинарным поиском уточняет максимум, который сервер реально держит;
 *   4. в любой момент может быть остановлен командой abort.
 *
 * Всё общение с главным процессом — через parentPort.
 */

import http from 'node:http';
import https from 'node:https';
import { parentPort, workerData } from 'node:worker_threads';

const S = { ...workerData };
if (S.mode === 'browser') {
  S.maxUsers = Math.min(20, Math.max(1, Math.round(S.maxUsers)));
  S.startUsers = Math.min(S.maxUsers, Math.max(1, Math.round(S.startUsers)));
}
const guards = S.guards;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

let aborted = false;
parentPort.on('message', (m) => {
  if (m && m.type === 'abort') aborted = true;
});

const post = (msg) => parentPort.postMessage(msg);

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function makeAgent(protocol) {
  const mod = protocol === 'https:' ? https : http;
  const opts = { keepAlive: true, maxSockets: Infinity, maxFreeSockets: 512, scheduling: 'lifo' };
  if (protocol === 'https:') opts.rejectUnauthorized = !S.insecure;
  return new mod.Agent(opts);
}

function doRequest(url, method, headers, timeoutMs, agent) {
  return new Promise((resolve) => {
    const mod = url.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    let req;
    try {
      req = mod.request(url, { method, headers, agent }, (res) => {
        res.resume();
        res.on('end', () => done({ status: res.statusCode }));
        res.on('error', (err) => done({ error: err }));
      });
    } catch (err) {
      return done({ error: err });
    }
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (err) => done({ error: err }));
    req.end();
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function buildUrl(target, p) {
  return new URL(p, target.endsWith('/') ? target : target + '/');
}

// ---------------------------------------------------------------------------
// Статистика
// ---------------------------------------------------------------------------

class LevelStats {
  constructor() {
    this.latencies = [];
    this.requests = 0;
    this.ok = 0;
    this.errors = 0;
    this.fivexx = 0;
    this.statusCounts = new Map();
    this.window = [];
  }

  record(ms, status) {
    const bad = !(status >= 200 && status < 400);
    const five = status >= 500;
    this.requests++;
    this.latencies.push(ms);
    if (bad) this.errors++;
    else this.ok++;
    if (five) this.fivexx++;
    this.statusCounts.set(status, (this.statusCounts.get(status) || 0) + 1);
    this.window.push({ t: now(), ms, bad, five });
  }

  recordError(ms) {
    this.requests++;
    this.errors++;
    this.latencies.push(ms);
    this.window.push({ t: now(), ms, bad: true, five: false });
  }

  clear() {
    this.latencies = [];
    this.requests = 0;
    this.ok = 0;
    this.errors = 0;
    this.fivexx = 0;
    this.statusCounts = new Map();
    this.window = [];
  }

  windowStats(windowMs) {
    const cut = now() - windowMs;
    this.window = this.window.filter((e) => e.t >= cut);
    const lat = this.window.map((e) => e.ms).sort((a, b) => a - b);
    const requests = this.window.length;
    const errors = this.window.reduce((n, e) => n + (e.bad ? 1 : 0), 0);
    const five = this.window.reduce((n, e) => n + (e.five ? 1 : 0), 0);
    return {
      requests,
      errors,
      five,
      errorRate: requests ? errors / requests : 0,
      fiveRate: requests ? five / requests : 0,
      p50: percentile(lat, 50),
      p95: percentile(lat, 95),
    };
  }

  summary(durationSec) {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    return {
      requests: this.requests,
      ok: this.ok,
      errors: this.errors,
      fivexx: this.fivexx,
      errorRate: this.requests ? this.errors / this.requests : 0,
      fiveRate: this.requests ? this.fivexx / this.requests : 0,
      rps: durationSec > 0 ? this.requests / durationSec : 0,
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      statusCounts: Object.fromEntries([...this.statusCounts.entries()].sort((a, b) => a[0] - b[0])),
    };
  }
}

class ProbeStats {
  constructor() {
    this.results = [];
    this.streak = 0;
    this.failTotal = 0;
    this.count = 0;
  }

  record(ms, status, error) {
    const ok = !error && status >= 200 && status < 400;
    this.count++;
    if (!ok) {
      this.failTotal++;
      this.streak++;
    } else {
      this.streak = 0;
    }
    this.results.push({ t: now(), ms, ok });
    if (this.results.length > 2000) this.results.splice(0, this.results.length - 2000);
  }

  recentP95(n = 10) {
    const lat = this.results
      .slice(-n)
      .filter((r) => r.ok)
      .map((r) => r.ms)
      .sort((a, b) => a - b);
    return lat.length ? percentile(lat, 95) : 0;
  }

  between(t0, t1) {
    const rs = this.results.filter((r) => r.t >= t0 && r.t <= t1);
    const lat = rs.filter((r) => r.ok).map((r) => r.ms).sort((a, b) => a - b);
    return {
      count: rs.length,
      failures: rs.filter((r) => !r.ok).length,
      failRate: rs.length ? rs.filter((r) => !r.ok).length / rs.length : 0,
      p95Ms: percentile(lat, 95),
    };
  }
}

// ---------------------------------------------------------------------------
// Сценарий
// ---------------------------------------------------------------------------

const urls = S.scenario.map((s) => ({
  method: (s.method || 'GET').toUpperCase(),
  url: buildUrl(S.target, s.path || '/'),
}));

function createStepPicker() {
  const weights = S.scenario.map((s) => Math.max(0.0001, Number(s.weight) || 1));
  const total = weights.reduce((a, b) => a + b, 0);
  return () => {
    let r = Math.random() * total;
    for (let i = 0; i < weights.length; i++) {
      r -= weights[i];
      if (r <= 0) return i;
    }
    return weights.length - 1;
  };
}
const pick = createStepPicker();

const probeUrl = buildUrl(S.target, S.healthPath || '/');
const agent = makeAgent(new URL(S.target).protocol);
const probeAgent = makeAgent(new URL(S.target).protocol);

// Фоновая health-проверка на весь тест.
const probe = new ProbeStats();
let probeStopped = false;
const probeLoop = (async () => {
  while (!probeStopped) {
    const t0 = now();
    const res = await doRequest(probeUrl, 'GET', S.headers, 2500, probeAgent);
    probe.record(now() - t0, res.status, res.error);
    await sleep(1000);
  }
})();

// ---------------------------------------------------------------------------
// Один уровень нагрузки
// ---------------------------------------------------------------------------

async function runLevel(level) {
  const stats = new LevelStats();
  const start = now();
  let stopping = false;
  let stopKind = null;
  let stopReason = null;

  const stop = (kind, reason) => {
    if (stopping) return;
    stopping = true;
    stopKind = kind;
    stopReason = reason;
  };

  const rampMs = S.rampSec * 1000;
  const holdMs = S.holdSec * 1000;
  const guardStartAt = start + rampMs + Math.min(2000, holdMs * 0.25);

  const vus = [];
  for (let i = 0; i < level; i++) {
    const delay = level > 1 ? (i / level) * rampMs : 0;
    vus.push(
      (async () => {
        if (delay > 0) await sleep(delay + Math.random() * 100);
        let consecutiveErrors = 0;
        while (!stopping && !aborted) {
          const step = urls[pick()];
          const t0 = now();
          const res = await doRequest(step.url, step.method, S.headers, S.timeoutMs, agent);
          const ms = now() - t0;
          if (res.error) {
            stats.recordError(ms);
            consecutiveErrors++;
            await sleep(Math.min(3000, 60 * consecutiveErrors) + Math.random() * 100);
          } else {
            stats.record(ms, res.status);
            consecutiveErrors = 0;
            await sleep(S.thinkMs * (0.7 + Math.random() * 0.6));
          }
        }
      })()
    );
  }

  let lastPost = 0;
  const monitor = setInterval(() => {
    if (stopping) return;
    const cur = now();
    const elapsed = (cur - start) / 1000;

    if (aborted) return stop('abort', 'остановлено пользователем');
    if (probe.streak >= guards.probeFailStreak) {
      return stop('guard', `health-проверка: ${probe.streak} отказа(ов) подряд`);
    }
    const probeP95 = probe.recentP95(10);
    if (probeP95 > guards.probeMaxMs) {
      return stop('guard', `health: p95 ${Math.round(probeP95)} мс > ${guards.probeMaxMs} мс`);
    }

    const w = stats.windowStats(2500);
    if (cur >= guardStartAt && w.requests >= 60) {
      if (w.fiveRate > guards.max5xxRate) {
        return stop('guard', `5xx: ${(w.fiveRate * 100).toFixed(1)}% > ${(guards.max5xxRate * 100).toFixed(0)}%`);
      }
      if (w.errorRate > guards.maxErrorRate) {
        return stop('guard', `ошибки: ${(w.errorRate * 100).toFixed(1)}% > ${(guards.maxErrorRate * 100).toFixed(0)}%`);
      }
      if (w.p95 > guards.maxP95Ms) {
        return stop('guard', `p95: ${Math.round(w.p95)} мс > ${guards.maxP95Ms} мс`);
      }
    }
    if (cur - lastPost >= 500) {
      lastPost = cur;
      post({
        type: 'progress',
        phase: elapsed < S.rampSec ? 'ramp' : 'hold',
        users: level,
        elapsedSec: Math.round(elapsed * 10) / 10,
        levelProgress: Math.min(1, elapsed / (S.rampSec + S.holdSec)),
        rps: w.requests / 2.5,
        p95: w.p95,
        errorRate: w.errorRate,
        probeP95,
      });
    }
  }, 500);

  const holdTimer = setTimeout(() => stop('hold', 'уровень завершён'), rampMs + holdMs);

  // Метрики уровня считаем по фазе удержания: разгон не должен портить p95.
  let effectiveStart = start;
  const rampEndTimer = setTimeout(() => {
    stats.clear();
    effectiveStart = now();
  }, rampMs);

  await Promise.race([Promise.allSettled(vus), sleep(rampMs + holdMs + S.timeoutMs + 3000)]);
  clearInterval(monitor);
  clearTimeout(holdTimer);
  clearTimeout(rampEndTimer);

  const end = now();
  const durationSec = Math.max(0.001, (end - effectiveStart) / 1000);
  const summary = stats.summary(durationSec);
  const probeInfo = probe.between(effectiveStart, end);

  let healthy = stopKind !== 'guard' && summary.errorRate <= guards.maxErrorRate && summary.p95 <= guards.maxP95Ms;
  let reason = stopReason;
  if (summary.requests === 0) {
    healthy = false;
    reason = 'нет успешных ответов';
  } else if (!healthy && !reason) {
    reason =
      summary.errorRate > guards.maxErrorRate
        ? `ошибки: ${(summary.errorRate * 100).toFixed(1)}%`
        : `p95: ${Math.round(summary.p95)} мс`;
  }
  if (stopKind === 'abort') {
    healthy = false;
    reason = 'остановлено пользователем';
  }

  const result = {
    users: level,
    healthy,
    reason: healthy ? null : reason,
    durationSec: Math.round(durationSec * 10) / 10,
    requests: summary.requests,
    errors: summary.errors,
    fivexx: summary.fivexx,
    errorRate: summary.errorRate,
    fiveRate: summary.fiveRate,
    rps: Math.round(summary.rps),
    p50: Math.round(summary.p50),
    p95: Math.round(summary.p95),
    p99: Math.round(summary.p99),
    statusCounts: summary.statusCounts,
    probe: probeInfo,
    aborted: stopKind === 'abort',
  };
  post({ type: 'level', level: result });
  return result;
}

async function waitForRecovery(maxSec) {
  post({ type: 'phase', phase: 'recover', message: 'ждём восстановления сервера' });
  let okStreak = 0;
  const started = now();
  while ((now() - started) / 1000 < maxSec) {
    if (aborted) return false;
    const t0 = now();
    const res = await doRequest(probeUrl, 'GET', S.headers, 3000, probeAgent);
    const ok = !res.error && res.status >= 200 && res.status < 400;
    okStreak = ok ? okStreak + 1 : 0;
    post({
      type: 'recover',
      ok: okStreak >= 3,
      waitedSec: Math.round((now() - started) / 1000),
      message: ok ? 'сервер отвечает' : 'сервер ещё не отвечает',
    });
    if (okStreak >= 3) return true;
    await sleep(1000);
  }
  return false;
}

async function cooldown() {
  if (!S.cooldownSec) return;
  post({ type: 'phase', phase: 'cooldown', message: 'пауза между уровнями' });
  for (let i = S.cooldownSec; i > 0; i--) {
    if (aborted) return;
    post({ type: 'cooldown', leftSec: i });
    await sleep(1000);
  }
}

// ---------------------------------------------------------------------------
// Поиск предела
// ---------------------------------------------------------------------------

const levels = [];
const browserRunner = S.mode === 'browser' ? (await import('./browser-load.mjs')).runBrowserLevel : null;
let lower = 0;
let upper = null;
let stopReason = null;
let level = Math.max(1, Math.min(S.maxUsers, Math.round(S.startUsers)));

post({
  type: 'plan',
  startUsers: S.startUsers,
  growth: S.growth,
  maxUsers: S.maxUsers,
  tolerance: S.tolerance,
  target: S.target,
});

const converged = (lo, hi) => hi - lo <= Math.max(1, Math.ceil(hi * S.tolerance));
const between = (lo, hi) => {
  const mid = Math.round(lo + (hi - lo) / 2);
  return Math.min(hi - 1, Math.max(lo + 1, mid));
};

for (let step = 0; step < S.maxLevels; step++) {
  if (aborted) break;

  post({ type: 'phase', phase: 'level', users: level, message: 'запуск уровня' });
  const res = browserRunner
    ? await browserRunner(S, level, { post, isAborted: () => aborted, probe })
    : await runLevel(level);
  levels.push(res);

  if (res.aborted) {
    stopReason = 'остановлено пользователем';
    break;
  }

  if (res.healthy) {
    lower = level;
    post({
      type: 'verdict',
      healthy: true,
      users: level,
      message: `уровень ${level} пройден`,
      maxSafeUsers: lower,
    });

    if (upper != null) {
      if (converged(lower, upper)) {
        stopReason = 'предел найден';
        break;
      }
      level = between(lower, upper);
    } else {
      const next = Math.min(S.maxUsers, Math.ceil(level * S.growth));
      if (next <= level || level >= S.maxUsers) {
        stopReason = 'предел не найден: сервер выдержал максимум теста';
        break;
      }
      level = next;
    }
  } else {
    upper = level;
    post({
      type: 'verdict',
      healthy: false,
      users: level,
      message: `уровень ${level} не выдержан: ${res.reason}`,
      maxSafeUsers: lower,
      reason: res.reason,
    });

    if (lower === 0) {
      const failedLevels = levels.filter((l) => !l.healthy).length;
      if (level <= 2 || failedLevels >= 3) {
        stopReason = 'сервер не выдержал даже минимальную нагрузку';
        break;
      }
      level = Math.max(1, Math.floor(level / 2));
    } else if (converged(lower, upper)) {
      stopReason = 'предел найден';
      break;
    } else {
      level = between(lower, upper);
    }

    if (step < S.maxLevels - 1 && !aborted) {
      const recovered = await waitForRecovery(S.recoveryTimeoutSec);
      if (!recovered) {
        stopReason = 'сервер не восстановился после отказа';
        break;
      }
    }
  }

  if (step < S.maxLevels - 1 && !aborted) await cooldown();
}

probeStopped = true;
await probeLoop;

const safeLevels = levels.filter((l) => l.healthy);
const best = safeLevels.reduce((a, b) => (b.users > (a?.users ?? -1) ? b : a), null);
const doneAt = Date.now();
const confidence = aborted
  ? 'low'
  : lower > 0 && upper != null && converged(lower, upper)
    ? 'high'
    : lower > 0
      ? 'medium'
      : 'low';

const result = {
  mode: S.mode || 'http',
  id: new Date(doneAt).toISOString().replace(/[:.]/g, '-'),
  target: S.target,
  healthPath: S.healthPath,
  startedAt: new Date(S.startedAt || doneAt).toISOString(),
  finishedAt: new Date(doneAt).toISOString(),
  durationSec: Math.round((doneAt - (S.startedAt || doneAt)) / 100) / 10,
  maxSafeUsers: lower,
  estimatedLimit: upper,
  confidence,
  stopReason: aborted ? 'остановлено пользователем' : stopReason,
  aborted,
  levels,
  atLimit: best
    ? { users: best.users, rps: best.rps, p95: best.p95, errorRate: best.errorRate }
    : null,
  browser: best?.browser || levels.at(-1)?.browser || null,
  recommended: lower > 0 ? Math.max(1, Math.floor(lower * 0.85)) : null,
  guards,
  settings: {
    mode: S.mode || 'http',
    startUsers: S.startUsers,
    growth: S.growth,
    maxUsers: S.maxUsers,
    rampSec: S.rampSec,
    holdSec: S.holdSec,
    thinkMs: S.thinkMs,
    tolerance: S.tolerance,
  },
};

agent.destroy();
probeAgent.destroy();

post({ type: 'result', result });
