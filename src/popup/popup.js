const $ = (id) => document.getElementById(id);
const fields = Array.from(document.querySelectorAll('select, input[type=checkbox]'));
const goBtn = $('go');
const statusEl = $('status');
const textEl = $('status-text');
const fillEl = $('bar-fill');
let initialized = false;
let capturing = false;
let submitting = false;
let progressVersion = 0;

function setStatus(phase, text, pct) {
  statusEl.dataset.phase = phase || 'idle';
  textEl.textContent = text || '';
  if (typeof pct === 'number' && pct >= 0) {
    fillEl.style.width = Math.min(100, pct) + '%';
  } else if (phase === 'done' || phase === 'warning') {
    fillEl.style.width = '100%';
  } else if (phase === 'idle' || phase === 'error') {
    fillEl.style.width = '0%';
  } else {
    fillEl.style.width = '35%';
  }
}

function updateButton() {
  goBtn.disabled = !initialized || submitting || capturing;
  goBtn.querySelector('.go-txt').textContent = submitting || capturing ? '正在截取…' : '截取整页全部内容';
}

async function request(type, data = {}) {
  const result = await chrome.runtime.sendMessage({ type, ...data });
  if (!result) throw new Error('扩展后台没有响应，请重新打开面板。');
  if (!result.ok && !result.busy) throw new Error(result.error || '操作失败');
  return result;
}

function readValue(el) {
  if (el.type === 'checkbox') return el.checked;
  return el.id === 'scale' && el.value !== 'auto' ? Number(el.value) : el.value;
}

function showError(err) {
  setStatus('error', String(err?.message || err), 0);
}

function applyProgress(state, running) {
  capturing = running;
  setStatus(state.phase, state.text, state.pct);
  updateButton();
}

async function refreshProgress() {
  const version = progressVersion;
  const res = await request('ps:state');
  if (version === progressVersion) applyProgress(res.state, res.busy);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== 'ps:progress' || !msg.state) return;
  progressVersion++;
  applyProgress(msg.state, !['done', 'warning', 'error', 'idle'].includes(msg.state.phase));
});

async function init() {
  for (const el of fields) el.disabled = true;
  const version = progressVersion;
  try {
    const [settingsRes, stateRes] = await Promise.all([request('ps:settings-get'), request('ps:state')]);
    for (const el of fields) {
      const value = settingsRes.settings[el.id];
      if (el.type === 'checkbox') el.checked = value;
      else {
        if (el.id === 'scale' && !Array.from(el.options).some(option => option.value === String(value))) {
          el.add(new Option(value + '×', String(value)));
        }
        el.value = String(value);
      }
      el.disabled = false;
    }
    initialized = true;
    if (progressVersion === version) applyProgress(stateRes.state, stateRes.busy);
  } catch (err) {
    showError(err);
  }
  updateButton();
}

for (const el of fields) {
  el.addEventListener('change', () => {
    request('ps:settings-set', { patch: { [el.id]: readValue(el) } }).catch(err => {
      setStatus('error', '设置未保存：' + String(err?.message || err), 0);
    });
  });
}

goBtn.addEventListener('click', async () => {
  if (goBtn.disabled) return;
  submitting = true;
  updateButton();
  setStatus('start', '准备中…', 3);
  // 传入此刻显示的设置。刚修改的字段可能仍在等待同步存储的写入。
  const opts = Object.fromEntries(fields.map(el => [el.id, readValue(el)]));
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id == null) throw new Error('找不到活动标签页');
    const res = await request('ps:start', { tabId: tab.id, opts });
    if (res.busy || capturing) await refreshProgress();
    else setStatus(res.warnings?.length ? 'warning' : 'done', res.message, 100);
  } catch (err) {
    try { await refreshProgress(); } catch { capturing = false; }
    if (!capturing) showError(err);
  } finally {
    submitting = false;
    updateButton();
  }
});

$('open-viewer').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/viewer/viewer.html') }).catch(showError);
});

chrome.commands.getAll().then(commands => {
  const shortcut = commands.find(command => command.name === 'capture-perfect')?.shortcut;
  if (shortcut) {
    $('shortcut').textContent = shortcut;
    $('shortcut').hidden = false;
  }
}).catch(() => {});
init();
