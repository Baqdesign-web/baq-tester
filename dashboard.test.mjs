import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

test('URL dashboard: direct entry, real requests, history, stop/reset, removed APIs', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baq-url-'));
  for (const file of ['dashboard.mjs', 'engine-worker.mjs']) fs.copyFileSync(new URL(file, import.meta.url), path.join(dir, file));
  fs.cpSync(new URL('public', import.meta.url), path.join(dir, 'public'), { recursive: true });
  const reserve = http.createServer();
  await new Promise(r => reserve.listen(0, '127.0.0.1', r));
  const port = reserve.address().port;
  await new Promise(r => reserve.close(r));
  let hits = 0;
  const site = http.createServer((req, res) => {
    if (req.url === '/visit') hits++;
    res.end('ok');
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const target = `http://127.0.0.1:${site.address().port}`;
  const child = spawn(process.execPath, ['dashboard.mjs'], { cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const base = `http://127.0.0.1:${port}`;
  let browser;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('startup timeout')), 10000);
      child.stdout.on('data', data => { if (data.toString().includes('http://')) { clearTimeout(timer); resolve(); } });
      child.on('error', reject);
    });
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const context = await browser.newContext();
    const api = context.request;
    for (const endpoint of ['/api/settings', '/api/runs', '/api/test/state']) assert.equal((await api.get(base + endpoint)).status(), 200);
    for (const endpoint of ['/api/login', '/api/session', '/api/codes', '/api/telegram', '/api/owner-code', '/api/demo/status']) {
      assert.equal((await api.get(base + endpoint)).status(), 404);
      assert.equal((await api.post(base + endpoint, { data: {} })).status(), 404);
    }
    assert.equal((await api.post(base + '/api/settings/reset', { headers: { Origin: 'https://foreign.example' } })).status(), 403);
    const settings = { mode: 'http', target, healthPath: '/health', scenario: [{ method: 'GET', path: '/visit', weight: 1 }], startUsers: 2, maxUsers: 2, rampSec: 0, holdSec: 2, thinkMs: 100 };
    const invalid = await api.post(base + '/api/test/start', { data: { confirm: true, settings: { ...settings, target: 'file:///secret' } } });
    assert.equal(invalid.status(), 400);
    await api.post(base + '/api/settings', { data: { settings } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base);
    await page.waitForFunction(() => document.querySelector('[name=target]').value.startsWith('http://127.0.0.1:'));
    assert.equal(await page.locator('#login').count(), 0);
    assert.equal(await page.locator('#tab-bot, #tab-access').count(), 0);
    assert.deepEqual(await page.locator('.tab').allTextContents(), ['Тест', 'История']);
    await page.locator('#start-btn').click();
    await page.locator('#result-panel').waitFor({ state: 'visible', timeout: 20000 });
    assert.ok(hits > 10, `Expected real URL traffic, got ${hits}`);
    await page.locator('[data-tab=history]').click();
    await page.locator('.history-item').first().waitFor();
    await page.locator('.history-item').first().click();
    await page.locator('#result-panel').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#result-panel').isVisible(), true);
    const runs = (await (await api.get(base + '/api/runs')).json()).runs;
    assert.equal(runs.length, 1);
    const saved = await (await api.get(base + '/api/runs/' + runs[0].id)).json();
    assert.ok(saved.levels[0].requests > 0);
    assert.equal((await api.post(base + '/api/settings/reset')).status(), 200);
    const defaults = (await (await api.get(base + '/api/settings')).json()).settings;
    assert.equal(defaults.target, target);
    assert.equal(defaults.startUsers, 2);
    assert.equal(defaults.mode, 'browser');
    assert.equal((await api.post(base + '/api/test/start', { data: { confirm: true, settings: { ...settings, holdSec: 30 } } })).status(), 200);
    assert.equal((await api.post(base + '/api/settings/reset')).status(), 409);
    await api.post(base + '/api/test/stop');
    await page.waitForFunction(async () => !(await (await fetch('/api/test/state')).json()).running, null, { timeout: 15000 });
    assert.deepEqual(errors, []);
    assert.equal(fs.existsSync(path.join(dir, 'data/auth.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'data/telegram.json')), false);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  } finally {
    await browser?.close();
    child.kill();
    await exited;
    site.closeAllConnections();
    await new Promise(r => site.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
