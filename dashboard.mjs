#!/usr/bin/env node
// Baq tester: local URL load testing dashboard.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const USER_DIR = process.env.BAQ_USER_DATA || __dirname;
const DATA_DIR = path.join(USER_DIR, 'data');
const RUNS_DIR = path.join(USER_DIR, 'runs');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const PORT = Number(process.env.PORT || argValue('port', 9321));
const HOST = '127.0.0.1';

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(RUNS_DIR, { recursive: true });

function argValue(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.split('=')[1];
  return def;
}

// ---------------------------------------------------------------------------
// Настройки
// ---------------------------------------------------------------------------

const DEFAULT_SETTINGS = {
  mode: 'browser',
  target: '',
  healthPath: '/',
  scenario: [
    { method: 'GET', path: '/', weight: 3 },
    { method: 'GET', path: '/api/items', weight: 5 },
    { method: 'GET', path: '/api/profile', weight: 2 },
  ],
  headers: { 'User-Agent': 'BaqTesterServer/1.0' },
  insecure: false,
  startUsers: 2,
  growth: 1.6,
  maxUsers: 10,
  rampSec: 5,
  holdSec: 10,
  cooldownSec: 3,
  thinkMs: 800,
  timeoutMs: 10000,
  tolerance: 0.05,
  maxLevels: 26,
  recoveryTimeoutSec: 30,
  guards: {
    maxErrorRate: 0.1,
    max5xxRate: 0.02,
    maxP95Ms: 1500,
    probeFailStreak: 3,
    probeMaxMs: 2000,
  },
};

function loadJson(file, def) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return def;
  }
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

let settings = { ...DEFAULT_SETTINGS, ...loadJson(SETTINGS_FILE, {}) };
settings.guards = { ...DEFAULT_SETTINGS.guards, ...(settings.guards || {}) };

const clamp = (v, a, b, def) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(b, Math.max(a, n));
};

function sanitizeSettings(input) {
  const s = { ...settings };
  if (!input || typeof input !== 'object') throw new Error('Некорректные настройки');
  if (input.mode !== undefined) {
    if (!['http', 'browser'].includes(input.mode)) throw new Error('Неизвестный режим теста');
    s.mode = input.mode;
  }

  if (typeof input.target === 'string') {
    const target = input.target.trim();
    if (target) {
      const u = new URL(target);
      if (!/^https?:$/.test(u.protocol)) throw new Error('target должен быть http(s)://');
    }
    s.target = target;
  }
  if (typeof input.healthPath === 'string' && input.healthPath.trim()) {
    s.healthPath = input.healthPath.trim();
  }
  if (Array.isArray(input.scenario)) {
    const scenario = input.scenario
      .slice(0, 20)
      .map((x) => ({
        method: String(x.method || 'GET').toUpperCase(),
        path: String(x.path || '/'),
        weight: clamp(x.weight, 0.1, 100, 1),
      }))
      .filter((x) => /^[A-Z]+$/.test(x.method) && x.path);
    if (scenario.length) s.scenario = scenario;
  }
  if (input.headers && typeof input.headers === 'object') {
    const headers = {};
    for (const [k, v] of Object.entries(input.headers).slice(0, 20)) {
      if (/^[A-Za-z0-9-]+$/.test(k) && typeof v === 'string') headers[k] = v.slice(0, 2000);
    }
    s.headers = headers;
  }
  if (typeof input.insecure === 'boolean') s.insecure = input.insecure;

  s.startUsers = Math.round(clamp(input.startUsers, 1, 20000, s.startUsers));
  s.growth = clamp(input.growth, 1.05, 4, s.growth);
  s.maxUsers = Math.round(clamp(input.maxUsers, s.startUsers, 20000, s.maxUsers));
  if (s.mode === 'browser') {
    s.maxUsers = Math.min(20, s.maxUsers);
    s.startUsers = Math.min(s.maxUsers, s.startUsers);
  }
  s.rampSec = Math.round(clamp(input.rampSec, 0, 120, s.rampSec));
  s.holdSec = Math.round(clamp(input.holdSec, 2, 180, s.holdSec));
  s.cooldownSec = Math.round(clamp(input.cooldownSec, 0, 60, s.cooldownSec));
  s.thinkMs = Math.round(clamp(input.thinkMs, 0, 60000, s.thinkMs));
  s.timeoutMs = Math.round(clamp(input.timeoutMs, 1000, 60000, s.timeoutMs));
  s.tolerance = clamp(input.tolerance, 0.01, 0.3, s.tolerance);
  s.maxLevels = Math.round(clamp(input.maxLevels, 3, 60, s.maxLevels));
  s.recoveryTimeoutSec = Math.round(clamp(input.recoveryTimeoutSec, 5, 300, s.recoveryTimeoutSec));

  const g = input.guards || {};
  s.guards = {
    maxErrorRate: clamp(g.maxErrorRate, 0.001, 1, s.guards.maxErrorRate),
    max5xxRate: clamp(g.max5xxRate, 0.001, 1, s.guards.max5xxRate),
    maxP95Ms: Math.round(clamp(g.maxP95Ms, 50, 60000, s.guards.maxP95Ms)),
    probeFailStreak: Math.round(clamp(g.probeFailStreak, 1, 20, s.guards.probeFailStreak)),
    probeMaxMs: Math.round(clamp(g.probeMaxMs, 50, 60000, s.guards.probeMaxMs)),
  };

  return s;
}

function assertTargetUrl(s) {
  if (!s.target) throw new Error('Укажите HTTP(S) URL сайта');
  const u = new URL(s.target);
  if (!/^https?:$/.test(u.protocol)) throw new Error('target должен быть http(s)://');
}

// ---------------------------------------------------------------------------
// Тестовый движок
// ---------------------------------------------------------------------------

let engine = null;
const sseClients = new Set();

function broadcast(event) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      /* ignore */
    }
  }
}

function startTest(nextSettings) {
  if (engine) throw new Error('Тест уже идёт');
  assertTargetUrl(nextSettings);

  const worker = new Worker(new URL('./engine-worker.mjs', import.meta.url), {
    workerData: { ...nextSettings, startedAt: Date.now() },
  });

  engine = {
    worker,
    settings: nextSettings,
    levels: [],
    startedAt: Date.now(),
    phase: 'starting',
    result: null,
  };

  broadcast({ type: 'testStarted', settings: nextSettings, startedAt: engine.startedAt });

  worker.on('message', (msg) => {
    if (!engine || engine.worker !== worker) return;
    if (msg.type === 'level') engine.levels.push(msg.level);
    if (msg.type === 'phase') engine.phase = msg.phase;

    if (msg.type === 'result') {
      engine.result = msg.result;
      try {
        saveRun(msg.result);
      } catch (e) {
        console.error('[runs] не удалось сохранить:', e.message);
      }
      broadcast(msg);
      const finishedEngine = engine;
      engine = null;
      worker.terminate().catch(() => {});
      void finishedEngine;
      return;
    }
    broadcast(msg);
  });

  worker.on('error', (err) => {
    broadcast({ type: 'testError', message: err.message });
    if (engine && engine.worker === worker) engine = null;
  });

  worker.on('exit', () => {
    if (engine && engine.worker === worker) {
      broadcast({ type: 'testError', message: 'движок неожиданно завершился' });
      engine = null;
    }
  });
}

function stopTest() {
  if (!engine) return false;
  engine.worker.postMessage({ type: 'abort' });
  broadcast({ type: 'stopping' });
  return true;
}

function saveRun(result) {
  const file = path.join(RUNS_DIR, `${result.id}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2), 'utf8');
}

function listRuns() {
  let files = [];
  try {
    files = fs.readdirSync(RUNS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const runs = [];
  for (const f of files) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, f), 'utf8'));
      runs.push({
        id: r.id,
        target: r.target,
        finishedAt: r.finishedAt,
        durationSec: r.durationSec,
        maxSafeUsers: r.maxSafeUsers,
        estimatedLimit: r.estimatedLimit,
        confidence: r.confidence,
        aborted: r.aborted,
        stopReason: r.stopReason,
      });
    } catch {
      /* skip */
    }
  }
  return runs.sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt))).slice(0, 100);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readJson(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const pathname = url.pathname;
  const method = req.method || 'GET';

  if (method !== 'GET' && !checkOrigin(req)) {
    return sendJson(res, 403, { error: 'Cross-origin request blocked' });
  }

  if (pathname === '/api/app' && method === 'GET') {
    return sendJson(res, 200, { app: 'baq-tester', version: '1.0.0', instance: process.env.BAQ_INSTANCE || '' });
  }
  if (pathname === '/api/app/exit' && method === 'POST' && process.env.BAQ_INSTANCE) {
    if (req.headers['x-baq-instance'] !== process.env.BAQ_INSTANCE) return sendJson(res, 403, { error: 'Invalid instance' });
    sendJson(res, 200, { ok: true });
    stopTest();
    const deadline = Date.now() + 10000;
    const wait = setInterval(() => {
      if (!engine || Date.now() >= deadline) {
        clearInterval(wait);
        cleanup();
      }
    }, 100);
    return;
  }

  // --- events (SSE) ---
  if (pathname === '/api/events' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    sseClients.add(res);
    res.write(
      `data: ${JSON.stringify({
        type: 'snapshot',
        running: Boolean(engine),
        settings,
        levels: engine ? engine.levels : [],
        startedAt: engine ? engine.startedAt : null,
      })}\n\n`
    );
    const hb = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(hb);
      sseClients.delete(res);
    });
    return;
  }

  // --- settings ---
  if (pathname === '/api/settings/reset' && method === 'POST') {
    if (engine) {
      return sendJson(res, 409, { error: 'Сначала остановите активный тест' });
    }
    const defaults = { ...structuredClone(DEFAULT_SETTINGS), target: settings.target };
    saveJson(SETTINGS_FILE, defaults);
    settings = defaults;
    broadcast({ type: 'settings', settings });
    return sendJson(res, 200, { ok: true, settings });
  }
  if (pathname === '/api/settings' && method === 'GET') {
    return sendJson(res, 200, { settings });
  }
  if (pathname === '/api/settings' && method === 'POST') {
    const body = await readJson(req);
    try {
      settings = sanitizeSettings(body.settings || body);
      saveJson(SETTINGS_FILE, settings);
      broadcast({ type: 'settings', settings });
      return sendJson(res, 200, { ok: true, settings });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // --- test control ---
  if (pathname === '/api/test/start' && method === 'POST') {
    const body = await readJson(req);
    try {
      if (engine) throw new Error('Тест уже идёт');
      if (body.confirm !== true) throw new Error('Подтвердите, что сервер ваш');
      const next = body.settings ? sanitizeSettings(body.settings) : settings;
      assertTargetUrl(next);
      saveJson(SETTINGS_FILE, next);
      settings = next;
      startTest(settings);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }
  if (pathname === '/api/test/stop' && method === 'POST') {
    return sendJson(res, 200, { ok: stopTest() });
  }
  if (pathname === '/api/test/state' && method === 'GET') {
    return sendJson(res, 200, {
      running: Boolean(engine),
      settings,
      levels: engine ? engine.levels : [],
      startedAt: engine ? engine.startedAt : null,
    });
  }

  // --- runs ---
  if (pathname === '/api/runs' && method === 'GET') {
    return sendJson(res, 200, { runs: listRuns() });
  }
  if (pathname.startsWith('/api/runs/') && method === 'GET') {
    const id = pathname.slice('/api/runs/'.length);
    if (!/^[A-Za-z0-9._-]+$/.test(id)) return sendJson(res, 400, { error: 'bad id' });
    const file = path.join(RUNS_DIR, `${id}.json`);
    if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'not found' });
    return sendJson(res, 200, JSON.parse(fs.readFileSync(file, 'utf8')));
  }

  return sendJson(res, 404, { error: 'not found' });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  if (![`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(req.headers.host)) {
    return sendJson(res, 403, { error: 'Local address required' });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'"
  );

  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    return serveStatic(req, res, decodeURIComponent(url.pathname));
  } catch (err) {
    console.error('[http]', err.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'Внутренняя ошибка' });
    else res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nПорт ${PORT} уже занят. Закройте другой экземпляр или запустите: node dashboard.mjs --port 9322\n`);
  } else {
    console.error(`\nНе удалось запустить сервер: ${err.message}\n`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  BAQ Tester Server');
  console.log(`  Открыть:   http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
  console.log('  Проверка по URL · локальный доступ без входа');
  console.log('');
});

const cleanup = () => {
  if (engine) {
    try {
      engine.worker.terminate();
    } catch {
      /* ignore */
    }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
