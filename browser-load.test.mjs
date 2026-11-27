import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Worker } from 'node:worker_threads';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fixture() {
  const received = {};
  const events = { scroll: 0, mousemove: 0, click: 0 };
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    received[path] = (received[path] || 0) + 1;
    if (path === '/event') {
      let body = '';
      req.on('data', data => { body += data; });
      req.on('end', () => { events[body] = (events[body] || 0) + 1; res.end('ok'); });
      return;
    }
    if (path === '/health') return res.end('ok');
    if (path === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (path.endsWith('.css')) {
      res.writeHead(path === '/broken.css' ? 503 : 200, { 'Content-Type': 'text/css' });
      return res.end('body { min-height: 7000px; background: #111; color: white; } /*' + 'x'.repeat(64000) + '*/');
    }
    if (path.endsWith('.svg')) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="red"/><!--' + 'x'.repeat(180000) + '--></svg>');
    }
    if (path === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      return res.end(`
        for (const type of ['scroll', 'mousemove', 'click']) {
          window.addEventListener(type, () => navigator.sendBeacon('/event', type), { once: true });
        }
        window.addEventListener('scroll', () => {
          if (!document.querySelector('#lazy')) {
            const image = document.createElement('img'); image.id = 'lazy'; image.src = '/lazy.svg';
            document.body.appendChild(image);
          }
        }, { once: true });
      `);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><link rel="stylesheet" href="${path === '/broken' ? '/broken.css' : '/style.css'}"><script src="/app.js" defer></script></head><body><h1>Browser test</h1><button>Do not click</button><img src="/hero.svg"></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    target: `http://127.0.0.1:${server.address().port}`, received, events,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}

function run(target, { abort = false } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./engine-worker.mjs', import.meta.url), { workerData: {
      mode: 'browser', target, healthPath: '/health', scenario: [{ method: 'GET', path: '/', weight: 1 }],
      headers: {}, insecure: false, startUsers: 2, maxUsers: 2, growth: 2, rampSec: 0,
      holdSec: abort ? 30 : 3, cooldownSec: 0, thinkMs: 100, timeoutMs: 10000,
      tolerance: 0.1, maxLevels: 3, recoveryTimeoutSec: 5, startedAt: Date.now(),
      guards: { maxErrorRate: 0.1, max5xxRate: 0.02, maxP95Ms: 5000, probeFailStreak: 3, probeMaxMs: 3000 },
    }});
    const timer = setTimeout(() => { worker.terminate(); reject(new Error('Browser test timeout')); }, 60000);
    worker.on('error', error => { clearTimeout(timer); reject(error); });
    worker.on('message', message => {
      if (abort && message.type === 'progress' && message.browser?.loadedPages > 0) worker.postMessage({ type: 'abort' });
      if (message.type === 'result') {
        clearTimeout(timer);
        worker.terminate().then(() => resolve(message.result), reject);
      }
    });
  });
}

test('real Edge sessions load assets and lazy images, scroll and move without clicks', { timeout: 65000 }, async () => {
  const site = await fixture();
  try {
    const result = await run(site.target);
    assert.equal(result.mode, 'browser');
    assert.equal(result.maxSafeUsers, 2);
    assert.match(result.stopReason, /предел не найден/);
    assert.equal(result.browser.loadedPages, 2);
    assert.ok(result.browser.averageBytes > 200000);
    assert.ok(result.browser.scrolls >= 2 && result.browser.mouseMoves >= 2);
    assert.ok(result.browser.loadP95Ms > 0);
    for (const resource of ['/style.css', '/app.js', '/hero.svg', '/lazy.svg']) assert.ok(site.received[resource] >= 2, resource);
    assert.ok(site.events.scroll >= 2 && site.events.mousemove >= 2);
    assert.equal(site.events.click, 0);
    const count = JSON.stringify(site.received);
    await sleep(800);
    assert.equal(JSON.stringify(site.received), count, 'Traffic must stop');
    console.log(JSON.stringify({ browser: result.browser, serverReceived: site.received, browserEvents: site.events }));
  } finally { await site.close(); }
});

test('browser abort closes sessions and stops traffic', { timeout: 65000 }, async () => {
  const site = await fixture();
  try {
    const result = await run(site.target, { abort: true });
    assert.equal(result.aborted, true);
    assert.equal(result.maxSafeUsers, 0);
    const count = JSON.stringify(site.received);
    await sleep(800);
    assert.equal(JSON.stringify(site.received), count);
  } finally { await site.close(); }
});

test('failed page resources are not reported as a healthy browser level', { timeout: 65000 }, async () => {
  const site = await fixture();
  try {
    const result = await run(site.target + '/broken');
    console.log(JSON.stringify({ failedResourceResult: result.levels, received: site.received }));
    assert.equal(result.maxSafeUsers, 0);
    assert.equal(result.levels[0].healthy, false);
    assert.ok(result.levels[0].fivexx > 0);
  } finally { await site.close(); }
});
