import { chromium } from 'playwright-core';
import os from 'node:os';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p / 100) - 1)] || 0;
};

// One isolated context per visitor: first-visit cache, no copied cookies or clicks.
export async function runBrowserLevel(S, users, { post, isAborted, probe }) {
  if (users > 20) throw new Error('Браузерный режим: максимум 20 сессий на этом ПК.');
  if (os.freemem() < 512 * 1024 * 1024) throw new Error('Недостаточно памяти на ПК для браузерного теста; это не предел сервера.');
  const browser = await chromium.launch({
    channel: 'msedge', headless: true, timeout: 20000,
    args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
  });
  const start = performance.now();
  const origin = new URL(S.target).origin;
  const stats = { requests: 0, errors: 0, fivexx: 0, latencies: [], statusCounts: {}, recent: [] };
  const browsing = {
    sessions: 0, loadedPages: 0, navigationErrors: 0, resourceRequests: 0,
    transferredBytes: 0, averageBytes: 0, loadP95Ms: 0,
    scrolls: 0, mouseMoves: 0, jsErrors: 0,
  };
  const loadTimes = [];
  const tasks = [];
  let stopping = false;
  let kind = 'hold';
  let reason = 'уровень завершён';
  let localFailure = null;
  let holdStarted = null;
  let releaseStop;
  const stopped = new Promise(resolve => { releaseStop = resolve; });
  const stop = (nextKind, nextReason) => {
    if (stopping) return;
    stopping = true;
    kind = nextKind;
    reason = nextReason;
    releaseStop();
  };
  const record = (ms, status, failed = false) => {
    const bad = failed || status >= 400;
    stats.requests++;
    stats.errors += Number(bad);
    stats.fivexx += Number(status >= 500);
    stats.latencies.push(ms);
    if (status) stats.statusCounts[status] = (stats.statusCounts[status] || 0) + 1;
    stats.recent.push({ at: performance.now(), bad });
  };
  const summary = () => {
    browsing.averageBytes = Math.round(browsing.transferredBytes / Math.max(1, browsing.sessions));
    browsing.loadP95Ms = Math.round(percentile(loadTimes, 95));
    return { ...browsing };
  };

  async function visitor(index) {
    const delay = users > 1 ? index / users * S.rampSec * 1000 : 0;
    await Promise.race([sleep(delay), stopped]);
    if (stopping) return;
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: Boolean(S.insecure),
      extraHTTPHeaders: S.headers || {},
    });
    if (stopping) { await context.close(); return; }
    const page = await context.newPage();
    browsing.sessions++;
    page.on('pageerror', () => { browsing.jsErrors++; });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const origins = new Set([origin]);
    const pending = new Map();
    cdp.on('Network.requestWillBeSent', event => {
      let firstParty = false;
      try {
        const resourceOrigin = new URL(event.request.url).origin;
        if (event.type === 'Document' && event.frameId === frameTree.frame.id) origins.add(resourceOrigin);
        firstParty = origins.has(resourceOrigin);
      } catch { /* non-HTTP resource */ }
      pending.set(event.requestId, { at: event.timestamp, firstParty, status: 0 });
    });
    cdp.on('Network.responseReceived', event => {
      const entry = pending.get(event.requestId);
      if (entry) entry.status = event.response.status;
    });
    // Chromium may cancel a stylesheet on HTTP 503 before responseReceived.
    cdp.on('Network.responseReceivedExtraInfo', event => {
      const entry = pending.get(event.requestId);
      if (entry) entry.status = event.statusCode;
    });
    cdp.on('Network.loadingFinished', event => {
      browsing.resourceRequests++;
      browsing.transferredBytes += Math.max(0, event.encodedDataLength || 0);
      const entry = pending.get(event.requestId);
      if (entry?.firstParty) record(Math.max(0, (event.timestamp - entry.at) * 1000), entry.status);
      pending.delete(event.requestId);
    });
    cdp.on('Network.loadingFailed', event => {
      const entry = pending.get(event.requestId);
      if (entry?.firstParty && (!event.canceled || entry.status >= 400) && !stopping) {
        record(Math.max(0, (event.timestamp - entry.at) * 1000), entry.status, true);
      }
      pending.delete(event.requestId);
    });
    const loadedAt = performance.now();
    try {
      const response = await page.goto(S.target, { waitUntil: 'load', timeout: S.timeoutMs });
      if (!response || response.status() >= 400) throw new Error('страница не загрузилась');
      loadTimes.push(performance.now() - loadedAt);
      browsing.loadedPages++;
    } catch (error) {
      if (!stopping) browsing.navigationErrors++;
      return;
    }
    // Do not await the whole visit before starting the hold period.
    const interaction = (async () => {
      let direction = 1;
      while (!stopping && !isAborted()) {
        await page.mouse.move(100 + Math.random() * 1050, 100 + Math.random() * 550, { steps: 6 });
        browsing.mouseMoves++;
        const position = await page.evaluate(() => ({
          y: window.scrollY, bottom: document.documentElement.scrollHeight - window.innerHeight,
        }));
        if (position.y >= position.bottom - 20) direction = -1;
        if (position.y <= 20) direction = 1;
        await page.mouse.wheel(0, direction * (300 + Math.random() * 300));
        browsing.scrolls++;
        await Promise.race([sleep(500 + Math.random() * 500), stopped]);
      }
    })();
    interaction.catch(error => {
      if (!stopping) {
        localFailure = new Error(`Браузерная сессия прервана: ${error.message}. Это не подтверждённый предел сервера.`);
        stop('local', localFailure.message);
      }
    });
    tasks.push(interaction);
  }

  let lastTick = performance.now();
  const monitor = setInterval(() => {
    if (stopping) return;
    const time = performance.now();
    const lag = time - lastTick - 500;
    lastTick = time;
    if (isAborted()) return stop('abort', 'остановлено пользователем');
    if (os.freemem() < 512 * 1024 * 1024 || lag > 2500) {
      localFailure = new Error('Тест остановлен: перегружен локальный ПК, предел сервера не установлен.');
      return stop('local', localFailure.message);
    }
    if (probe.streak >= S.guards.probeFailStreak) return stop('guard', 'health-проверка не проходит');
    if (probe.recentP95(10) > S.guards.probeMaxMs) return stop('guard', 'health-проверка замедлилась');
    const errorRate = stats.errors / Math.max(1, stats.requests);
    const fiveRate = stats.fivexx / Math.max(1, stats.requests);
    const p95 = percentile(stats.latencies, 95);
    if (stats.requests >= 8) {
      if (fiveRate > S.guards.max5xxRate) return stop('guard', 'рост ответов 5xx при загрузке страницы');
      if (errorRate > S.guards.maxErrorRate) return stop('guard', 'ошибки ресурсов страницы');
      if (p95 > S.guards.maxP95Ms) return stop('guard', 'ресурсы страницы загружаются слишком медленно');
    }
    stats.recent = stats.recent.filter(item => item.at >= time - 2500);
    post({
      type: 'progress', phase: holdStarted ? 'hold' : 'ramp', users,
      levelProgress: holdStarted ? Math.min(1, (time - holdStarted) / (S.holdSec * 1000)) : 0,
      rps: stats.recent.length / 2.5, p95: Math.round(p95), errorRate,
      probeP95: probe.recentP95(10), browser: summary(),
    });
  }, 500);

  try {
    post({ type: 'phase', phase: 'ramp', users });
    const arrivals = Array.from({ length: users }, (_, index) => visitor(index));
    tasks.push(...arrivals);
    const ready = Promise.all(arrivals);
    await Promise.race([ready, stopped]);
    if (!stopping) {
      holdStarted = performance.now();
      post({ type: 'phase', phase: 'hold', users });
      await Promise.race([sleep(S.holdSec * 1000), stopped]);
      if (!stopping) stop('hold', 'уровень завершён');
    }
  } finally {
    stop('hold', 'уровень завершён');
    clearInterval(monitor);
    await browser.close();
    await Promise.allSettled(tasks);
  }
  if (localFailure) throw localFailure;
  const durationSec = (performance.now() - start) / 1000;
  const errorRate = stats.errors / Math.max(1, stats.requests);
  const fiveRate = stats.fivexx / Math.max(1, stats.requests);
  const p95 = percentile(stats.latencies, 95);
  const healthy = kind === 'hold' && stats.requests > 0 && browsing.loadedPages === users
    && errorRate <= S.guards.maxErrorRate && fiveRate <= S.guards.max5xxRate && p95 <= S.guards.maxP95Ms;
  const level = {
    users, healthy, reason: healthy ? null : kind === 'hold' ? 'страница или её ресурсы не загрузились в пределах порогов' : reason,
    durationSec: Math.round(durationSec * 10) / 10, requests: stats.requests,
    errors: stats.errors, fivexx: stats.fivexx, errorRate, fiveRate,
    rps: Math.round(stats.requests / Math.max(0.001, durationSec)),
    p50: Math.round(percentile(stats.latencies, 50)), p95: Math.round(p95), p99: Math.round(percentile(stats.latencies, 99)),
    statusCounts: stats.statusCounts, probe: probe.between(start, performance.now()),
    aborted: kind === 'abort', browser: summary(),
  };
  post({ type: 'level', level });
  return level;
}
