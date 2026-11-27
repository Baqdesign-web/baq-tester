'use strict';

/* ==========================================================================
   BAQ Tester Server — frontend
   ========================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  settings: null,
  running: false,
  levels: [],
  points: [],
  startedAt: null,
  dirty: false,
  timer: null,
};

/* ------------------------------------------------------------------ utils */

const fmtMs = (v) => {
  if (!Number.isFinite(v)) return '—';
  return v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(2)} s`;
};
const fmtPct = (v) => `${(Number(v || 0) * 100).toFixed(1)}%`;
const fmtNum = (v) => Number(v || 0).toLocaleString('ru-RU');
const fmtDuration = (sec) => {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  return m ? `${m} мин ${s % 60} с` : `${s} с`;
};
const fmtTime = (d) => {
  try {
    return new Date(d).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '—';
  }
};

function toast(message, kind = 'bad') {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.className = 'toast'), 3800);
}

function log(message, kind = 'info') {
  const el = $('#log');
  if (!el) return;
  const line = document.createElement('div');
  line.className = 'line';
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = new Date().toLocaleTimeString('ru-RU');
  const text = document.createElement('span');
  text.className = kind;
  text.textContent = message;
  line.append(time, text);
  el.appendChild(line);
  while (el.children.length > 300) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
}

async function api(path, opts = {}) {
  const headers = { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) };
  const res = await fetch(path, { credentials: 'same-origin', ...opts, headers });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}

function init() {
  loadSettings();
  loadRuns();
  refreshLiveState();
  connectEvents();
  const hash = location.hash.slice(1);
  if (['test', 'history'].includes(hash)) document.querySelector(`[data-tab="${hash}"]`).click();
}

$('#tabs').addEventListener('click', event => {
  const button = event.target.closest('[data-tab]');
  if (!button) return;
  const name = button.dataset.tab;
  $$('.tab').forEach(tab => tab.classList.toggle('active', tab === button));
  $$('.tab-panel').forEach(panel => panel.classList.toggle('active', panel.id === `tab-${name}`));
  if (name === 'history') loadRuns();
});

/* ------------------------------------------------------------------ settings */

async function loadSettings() {
  try {
    const data = await api('/api/settings');
    state.settings = data.settings;
    if (!state.dirty) fillSettings(data.settings);
  } catch (e) {
    log(`Не удалось загрузить настройки: ${e.message}`, 'bad');
  }
}

const form = $('#settings-form');
form.addEventListener('input', () => {
  state.dirty = true;
  $('#save-state').textContent = 'не сохранено';
});
form.addEventListener('change', () => {
  state.dirty = true;
});

function fillSettings(s) {
  form.elements.mode.value = s.mode || 'http';
  const f = form.elements;
  f.target.value = s.target || '';
  f.healthPath.value = s.healthPath || '/health';
  f.startUsers.value = s.startUsers;
  f.maxUsers.value = s.maxUsers;
  f.growth.value = s.growth;
  f.tolerancePct.value = Math.round((s.tolerance || 0.05) * 1000) / 10;
  f.rampSec.value = s.rampSec;
  f.holdSec.value = s.holdSec;
  f.thinkMs.value = s.thinkMs;
  f.cooldownSec.value = s.cooldownSec;
  f.maxErrorRatePct.value = Math.round((s.guards?.maxErrorRate || 0.1) * 1000) / 10;
  f.max5xxRatePct.value = Math.round((s.guards?.max5xxRate || 0.02) * 1000) / 10;
  f.maxP95Ms.value = s.guards?.maxP95Ms || 1500;
  f.probeMaxMs.value = s.guards?.probeMaxMs || 2000;
  f.probeFailStreak.value = s.guards?.probeFailStreak || 3;
  $('#scenario-rows').innerHTML = '';
  (s.scenario || []).forEach(addScenarioRow);
  $('#save-state').textContent = '';
  state.dirty = false;
  updateModeHint();
}

function updateModeHint() {
  const browser = form.elements.mode.value === 'browser';
  $('#http-scenario').classList.toggle('hidden', browser);
  $('#mode-hint').textContent = browser
    ? 'Настоящий браузер: HTML, CSS, JS, картинки, скролл и мышь. Без кликов. До 20 сессий; нужен Microsoft Edge. RPS и p95 — ресурсы своего сайта, не время открытия страницы.'
    : 'HTTP-запросы по сценарию: без выполнения JS, загрузки картинок и прокрутки.';
  form.elements.maxUsers.max = browser ? '20' : '20000';
  form.elements.startUsers.max = browser ? '20' : '20000';
}

form.elements.mode.addEventListener('change', () => {
  if (form.elements.mode.value === 'browser') {
    form.elements.startUsers.value = Math.min(2, Number(form.elements.startUsers.value) || 2);
    form.elements.maxUsers.value = Math.min(20, Number(form.elements.maxUsers.value) || 10);
    form.elements.healthPath.value = '/';
  }
  updateModeHint();
});

function addScenarioRow(step = { method: 'GET', path: '/', weight: 1 }) {
  const row = document.createElement('div');
  row.className = 'step-row';

  const method = document.createElement('select');
  ['GET', 'POST', 'HEAD'].forEach((m) => {
    const o = document.createElement('option');
    o.value = m;
    o.textContent = m;
    if (m === (step.method || 'GET')) o.selected = true;
    method.appendChild(o);
  });

  const path = document.createElement('input');
  path.placeholder = '/api/items';
  path.value = step.path || '/';

  const weight = document.createElement('input');
  weight.type = 'number';
  weight.min = '0.1';
  weight.max = '100';
  weight.step = '0.1';
  weight.className = 'weight';
  weight.value = step.weight ?? 1;
  weight.title = 'Вес (доля запросов)';

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'icon-btn';
  del.textContent = '×';
  del.title = 'Удалить';
  del.addEventListener('click', () => row.remove());

  row.append(method, path, weight, del);
  $('#scenario-rows').appendChild(row);
}

$('#add-step').addEventListener('click', () => addScenarioRow({ method: 'GET', path: '/', weight: 1 }));

function readSettingsForm() {
  const f = form.elements;
  const scenario = $$('#scenario-rows .step-row').map((row) => ({
    method: row.querySelector('select').value,
    path: row.querySelector('input').value.trim() || '/',
    weight: Number(row.querySelector('.weight').value) || 1,
  }));
  return {
    mode: f.mode.value,
    target: f.target.value.trim(),
    healthPath: f.healthPath.value.trim() || '/',
    scenario: scenario.length ? scenario : [{ method: 'GET', path: '/', weight: 1 }],
    startUsers: Number(f.startUsers.value),
    maxUsers: Number(f.maxUsers.value),
    growth: Number(f.growth.value),
    tolerance: Number(f.tolerancePct.value) / 100,
    rampSec: Number(f.rampSec.value),
    holdSec: Number(f.holdSec.value),
    thinkMs: Number(f.thinkMs.value),
    cooldownSec: Number(f.cooldownSec.value),
    guards: {
      maxErrorRate: Number(f.maxErrorRatePct.value) / 100,
      max5xxRate: Number(f.max5xxRatePct.value) / 100,
      maxP95Ms: Number(f.maxP95Ms.value),
      probeFailStreak: Number(f.probeFailStreak.value),
      probeMaxMs: Number(f.probeMaxMs.value),
    },
  };
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ settings: readSettingsForm() }),
    });
    state.settings = data.settings;
    state.dirty = false;
    $('#save-state').textContent = 'сохранено';
    log('Настройки сохранены', 'ok');
  } catch (e2) {
    toast(e2.message);
  }
});

/* ------------------------------------------------------------------ test control */

$('#reset-settings').addEventListener('click', async () => {
  if (state.running) return toast('Сначала остановите активный тест');
  if (!window.confirm('Вернуть стандартные параметры теста? Адрес сайта, график и история сохранятся.')) return;
  const target = form.elements.target.value;
  const button = $('#reset-settings');
  button.disabled = true;
  try {
    const data = await api('/api/settings/reset', { method: 'POST' });
    state.settings = data.settings;
    fillSettings(data.settings);
    form.elements.target.value = target;
    state.dirty = target !== data.settings.target;
    $('#save-state').textContent = state.dirty ? 'параметры сброшены · адрес не сохранён' : 'параметры сброшены';
    toast('Стандартные параметры восстановлены', 'ok');
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = state.running;
  }
});

$('#start-btn').addEventListener('click', async () => {
  const settings = readSettingsForm();
  if (!settings.target) return toast('Укажите адрес сервера');
  try {
    const host = new URL(settings.target).hostname;
    const local = ['127.0.0.1', 'localhost', '::1'].includes(host);
    if (!local) {
      const ok = window.confirm(
        `Запустить нагрузку на ${host}?\n\nПродолжайте только если это ваш сервер.`
      );
      if (!ok) return;
    }
    resetLive();
    await api('/api/test/start', {
      method: 'POST',
      body: JSON.stringify({ settings, confirm: true }),
    });
    log('Тест запущен, ищу предел сервера…', 'ok');
  } catch (e) {
    toast(e.message);
  }
});

$('#stop-btn').addEventListener('click', async () => {
  try {
    await api('/api/test/stop', { method: 'POST' });
    log('Останавливаю тест…', 'warn');
  } catch (e) {
    toast(e.message);
  }
});

function resetLive() {
  $('#browser-summary').classList.add('hidden');
  state.levels = [];
  state.points = [];
  state.running = true;
  state.startedAt = Date.now();
  $('#levels-table tbody').innerHTML = '';
  $('#result-panel').classList.add('hidden');
  $('#chart-empty').classList.remove('hidden');
  $('#level-number').textContent = '0';
  $('#level-number').classList.add('idle');
  $('#level-progress').style.width = '0%';
  $('#m-rps').textContent = '0';
  $('#m-p95').textContent = '—';
  $('#m-err').textContent = '0%';
  $('#m-health').textContent = '—';
  $('#m-rps').parentElement.className = 'metric';
  $('#m-p95').parentElement.className = 'metric';
  $('#m-err').parentElement.className = 'metric';
  setPhase('Подготовка', 'neutral');
  updateRunningUI();
  startTimer();
}

function updateRunningUI() {
  $('#start-btn').classList.toggle('hidden', state.running);
  $('#stop-btn').classList.toggle('hidden', !state.running);
  $('#start-btn').disabled = state.running;
  $('#reset-settings').disabled = state.running;
}

function setPhase(label, kind = 'neutral') {
  const el = $('#phase-chip');
  el.textContent = label;
  el.className = `chip ${kind}`;
}

function setLevel(value) {
  const el = $('#level-number');
  el.textContent = value;
  el.classList.toggle('idle', value === '0' || value === '—' || value === '');
}

function startTimer() {
  clearInterval(state.timer);
  state.timer = setInterval(tickTimer, 1000);
  tickTimer();
}
function tickTimer() {
  if (!state.running || !state.startedAt) {
    $('#timer').textContent = '';
    return;
  }
  const sec = Math.max(0, (Date.now() - state.startedAt) / 1000);
  $('#timer').textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
}
function stopTimer() {
  clearInterval(state.timer);
  state.timer = null;
  $('#timer').textContent = '';
}

async function refreshLiveState() {
  try {
    const s = await api('/api/test/state');
    if (state.dirty) return;
    fillSettings(s.settings);
    if (s.running) {
      state.running = true;
      state.startedAt = s.startedAt;
      state.levels = s.levels || [];
      renderLevels();
      updateRunningUI();
      startTimer();
      setPhase('Идёт тест', 'accent live');
    } else {
      state.running = false;
      updateRunningUI();
      setPhase('Готов к запуску', 'neutral');
    }
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ SSE */

function connectEvents() {
  const es = new EventSource('/api/events');
  es.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }
    handleEvent(msg);
  };
  es.onerror = () => {
    /* EventSource переподключится сам */
  };
}

function handleEvent(msg) {
  switch (msg.type) {
    case 'snapshot': {
      if (msg.running) {
        state.running = true;
        state.startedAt = msg.startedAt;
        state.levels = msg.levels || [];
        renderLevels();
        updateRunningUI();
        setPhase('Идёт тест', 'accent live');
        startTimer();
      }
      break;
    }
    case 'testStarted': {
      $('#browser-summary').classList.add('hidden');
      state.running = true;
      state.startedAt = msg.startedAt || Date.now();
      state.levels = [];
      state.points = [];
      $('#levels-table tbody').innerHTML = '';
      $('#result-panel').classList.add('hidden');
      $('#chart-empty').classList.remove('hidden');
      updateRunningUI();
      startTimer();
      setPhase('Разгон', 'accent live');
      log(`Старт: ${msg.settings?.target || ''}`, 'info');
      break;
    }
    case 'phase': {
      const map = {
        level: ['Запуск уровня', 'accent'],
        ramp: ['Разгон', 'accent live'],
        hold: ['Удержание', 'accent live'],
        cooldown: ['Пауза', 'neutral'],
        recover: ['Восстановление сервера', 'warn'],
        stopping: ['Остановка', 'warn'],
      };
      const [label, kind] = map[msg.phase] || ['Идёт тест', 'accent'];
      setPhase(label, kind);
      if (msg.users) setLevel(fmtNum(msg.users));
      if (msg.phase === 'recover') log('Ждём, пока сервер восстановится…', 'warn');
      break;
    }
    case 'progress': {
      showBrowserSummary($('#browser-summary'), msg.browser);
      state.points.push({ users: msg.users, p95: msg.p95, err: msg.errorRate, t: Date.now() });
      if (state.points.length > 800) state.points.shift();
      setLevel(fmtNum(msg.users));
      $('#level-progress').style.width = `${Math.round((msg.levelProgress || 0) * 100)}%`;
      $('#m-rps').textContent = fmtNum(Math.round(msg.rps));
      $('#m-p95').textContent = fmtMs(msg.p95);
      $('#m-err').textContent = fmtPct(msg.errorRate);
      $('#m-health').textContent = fmtMs(msg.probeP95);
      $('#m-p95').parentElement.className = 'metric' + (msg.p95 > (state.settings?.guards?.maxP95Ms || 1500) ? ' alert' : '');
      $('#m-err').parentElement.className = 'metric' + (msg.errorRate > 0.05 ? ' alert' : msg.errorRate > 0.01 ? ' warn' : '');
      $('#chart-empty').classList.add('hidden');
      drawChart();
      break;
    }
    case 'verdict': {
      log(
        msg.healthy ? `✔ ${msg.users} чел. — выдержал` : `✖ ${msg.users} чел. — ${msg.reason}`,
        msg.healthy ? 'ok' : 'bad'
      );
      break;
    }
    case 'level': {
      state.levels.push(msg.level);
      appendLevelRow(msg.level);
      state.points.push({
        users: msg.level.users,
        p95: msg.level.p95,
        err: msg.level.errorRate,
        t: Date.now(),
      });
      drawChart();
      break;
    }
    case 'cooldown':
    case 'recover':
      break;
    case 'result': {
      state.running = false;
      stopTimer();
      updateRunningUI();
      setPhase('Завершено', msg.result?.aborted ? 'warn' : 'ok');
      log(msg.result?.mode === 'browser'
        ? `Готово: подтверждено ${msg.result?.maxSafeUsers || 0} браузерных сессий; ${msg.result?.stopReason || ''}`
        : `Готово: сервер выдерживает ≈ ${msg.result?.maxSafeUsers || 0} чел.`, 'ok');
      renderResult(msg.result);
      state.points.push({
        users: msg.result?.maxSafeUsers || 0,
        p95: msg.result?.atLimit?.p95 || 0,
        err: 0,
        t: Date.now(),
      });
      drawChart();
      loadRuns();
      break;
    }
    case 'testError': {
      state.running = false;
      stopTimer();
      updateRunningUI();
      setPhase('Ошибка', 'bad');
      log(`Ошибка: ${msg.message}`, 'bad');
      toast(msg.message);
      break;
    }
    case 'stopping': {
      setPhase('Останавливаю…', 'warn');
      break;
    }
    case 'settings': {
      if (!state.dirty) {
        state.settings = msg.settings;
        fillSettings(msg.settings);
      }
      break;
    }
    default:
      break;
  }
}

/* ------------------------------------------------------------------ levels table */

function renderLevels() {
  const body = $('#levels-table tbody');
  body.innerHTML = '';
  state.levels.forEach(appendLevelRow);
}

function appendLevelRow(level) {
  const body = $('#levels-table tbody');
  const tr = document.createElement('tr');
  tr.className = 'new-row';
  tr.innerHTML = `
    <td>${fmtNum(level.users)}</td>
    <td>${fmtNum(level.rps)}</td>
    <td>${fmtMs(level.p95)}</td>
    <td>${fmtPct(level.errorRate)}</td>
    <td class="${level.healthy ? 'ok' : 'fail'}">${level.healthy ? 'OK' : 'STOP'}</td>
  `;
  body.prepend(tr);
}

/* ------------------------------------------------------------------ result */

function renderResult(r) {
  if (!r) return;
  showBrowserSummary($('#result-browser'), r.browser);
  $('#result-heading').textContent = r.mode === 'browser' ? 'Подтверждено браузерных сессий' : 'Сервер выдерживает';
  const panel = $('#result-panel');
  panel.classList.remove('hidden');

  $('#result-safe').textContent = fmtNum(r.maxSafeUsers);
  const conf = { high: ['высокая точность', 'ok'], medium: ['средняя точность', 'warn'], low: ['низкая точность', 'bad'] }[r.confidence] || ['—', 'neutral'];
  const chip = $('#result-confidence');
  chip.textContent = conf[0];
  chip.className = `chip ${conf[1]}`;

  $('#result-limit').textContent = r.estimatedLimit ? `≈ ${fmtNum(r.estimatedLimit)}` : 'не найден';
  $('#result-rps').textContent = r.atLimit ? fmtNum(r.atLimit.rps) : '—';
  $('#result-p95').textContent = r.atLimit ? fmtMs(r.atLimit.p95) : '—';
  $('#result-rec').textContent = r.recommended ? `${fmtNum(r.recommended)} чел.` : '—';
  $('#result-dur').textContent = fmtDuration(r.durationSec || 0);
  $('#result-stop').textContent = r.stopReason || '—';

  const reason = $('#result-reason');
  if (r.maxSafeUsers === 0) {
    reason.textContent = 'Сервер не выдержал даже стартовую нагрузку. Уменьшите старт или проверьте health.';
  } else if (r.aborted) {
    reason.textContent = 'Тест остановлен вручную. Результат — по последнему пройденному уровню.';
  } else if (!r.estimatedLimit) {
    reason.textContent = 'Предел не найден: выдержан заданный максимум теста. Это не максимальная ёмкость сервера.';
  } else if (r.confidence === 'high') {
    reason.textContent = `Границы сходятся: ${fmtNum(r.maxSafeUsers)} выдержано, ${fmtNum(r.estimatedLimit)} — уже нет.`;
  } else {
    reason.textContent = 'Оценка приблизительная: точность можно повысить, уменьшив «Точность, %».';
  }

  renderLevels();
  panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function showBrowserSummary(element, b) {
  element.classList.toggle('hidden', !b);
  if (!b) return;
  element.textContent = `Браузер · загружено ${(b.averageBytes / 1048576).toFixed(2)} МиБ/сессию · открытие p95 ${fmtMs(b.loadP95Ms)} · ресурсов ${b.resourceRequests} · прокруток ${b.scrolls} · движений мыши ${b.mouseMoves} · ошибок JS ${b.jsErrors}. Без кликов; объём за время визита, включая lazy-load и сторонние ресурсы.`;
}

/* ------------------------------------------------------------------ chart */

const canvas = $('#chart');
const ctx = canvas.getContext('2d');

function resizeChart() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 600;
  const h = canvas.clientHeight || 250;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h };
}

function drawChart() {
  const { w, h } = resizeChart();
  ctx.clearRect(0, 0, w, h);
  const pts = state.points;
  if (!pts.length) return;

  const pad = { l: 44, r: 58, t: 16, b: 24 };
  const iw = Math.max(10, w - pad.l - pad.r);
  const ih = Math.max(10, h - pad.t - pad.b);

  let maxU = 10;
  let maxP = 100;
  for (const p of pts) {
    if (p.users > maxU) maxU = p.users;
    if (p.p95 > maxP) maxP = p.p95;
  }
  maxU *= 1.15;
  maxP *= 1.2;

  const x = (i) => pad.l + (pts.length === 1 ? iw / 2 : (i / (pts.length - 1)) * iw);
  const yU = (v) => pad.t + ih - (v / maxU) * ih;
  const yP = (v) => pad.t + ih - (v / maxP) * ih;

  // grid + labels
  ctx.font = '10px "Segoe UI", sans-serif';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const y = pad.t + (ih / 4) * i;
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();

    ctx.fillStyle = 'rgba(154,154,162,0.75)';
    ctx.textAlign = 'right';
    ctx.fillText(fmtNum(Math.round(maxU * (1 - i / 4))), pad.l - 8, y);
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(142,142,150,0.85)';
    ctx.fillText(`${Math.round(maxP * (1 - i / 4))} ms`, w - pad.r + 8, y);
  }

  // users area
  const grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + ih);
  grad.addColorStop(0, 'rgba(255,255,255,0.22)');
  grad.addColorStop(1, 'rgba(255,255,255,0.01)');
  ctx.beginPath();
  ctx.moveTo(x(0), pad.t + ih);
  pts.forEach((p, i) => ctx.lineTo(x(i), yU(p.users)));
  ctx.lineTo(x(pts.length - 1), pad.t + ih);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // users line
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(x(i), yU(p.users)) : ctx.moveTo(x(i), yU(p.users))));
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // p95 line
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(x(i), yP(p.p95)) : ctx.moveTo(x(i), yP(p.p95))));
  ctx.strokeStyle = '#8e8e96';
  ctx.lineWidth = 1.8;
  ctx.setLineDash([4, 3]);
  ctx.stroke();
  ctx.setLineDash([]);

  // error markers
  pts.forEach((p, i) => {
    if (p.err > 0.02) {
      ctx.beginPath();
      ctx.arc(x(i), yP(p.p95), 3, 0, Math.PI * 2);
      ctx.fillStyle = '#ff453a';
      ctx.fill();
    }
  });

  // last point
  const last = pts.length - 1;
  ctx.beginPath();
  ctx.arc(x(last), yU(pts[last].users), 4, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x(last), yU(pts[last].users), 8, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255,255,255,0.3)';
  ctx.stroke();

  // legend
  ctx.textAlign = 'left';
  ctx.font = '11px "Segoe UI", sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillText('● пользователи', pad.l, 8);
  ctx.fillStyle = '#8e8e96';
  ctx.fillText('— p95', pad.l + 110, 8);
}

window.addEventListener('resize', () => {
  if (state.points.length) drawChart();
});

/* ------------------------------------------------------------------ history */

async function loadRuns() {
  try {
    const data = await api('/api/runs');
    const list = $('#history-list');
    $('#history-count').textContent = data.runs.length ? `${data.runs.length} шт.` : '';
    if (!data.runs.length) {
      list.innerHTML = '<p class="muted">Пока нет ни одного прогона.</p>';
      return;
    }
    list.innerHTML = '';
    for (const run of data.runs) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'history-item';
      const conf = { high: 'высокая', medium: 'средняя', low: 'низкая' }[run.confidence] || '—';
      item.innerHTML = `
        <div>
          <div class="target">${escapeHtml(run.target)}</div>
          <div class="when">${fmtTime(run.finishedAt)} · ${fmtDuration(run.durationSec || 0)} · точность: ${conf}${
            run.aborted ? ' · остановлен вручную' : ''
          }</div>
        </div>
        <div class="num">≈ ${fmtNum(run.maxSafeUsers)}<small>пользователей</small></div>
      `;
      item.addEventListener('click', async () => {
        try {
          const r = await api(`/api/runs/${encodeURIComponent(run.id)}`);
          $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'test'));
          $$('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-test'));
          state.levels = r.levels || [];
          state.points = (r.levels || []).map((l) => ({ users: l.users, p95: l.p95, err: l.errorRate, t: 0 }));
          renderResult(r);
          drawChart();
          $('#chart-empty').classList.add('hidden');
        } catch (e) {
          toast(e.message);
        }
      });
      list.appendChild(item);
    }
  } catch (e) {
    toast(e.message);
  }
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------------------------------------------ boot */

init();
