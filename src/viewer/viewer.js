import { listShotSummaries, getShot, deleteShots } from '../lib/db.js';

const $ = id => document.getElementById(id);
const listEl = $('list');
const stageEl = $('stage');
const imgEl = $('shot');
const metaEl = $('meta');
const zoomLabel = $('zoom-label');
let shots = [];
let selected = null;
let currentUrl = null;
let zoom = 0;
let listGeneration = 0;
let selectionGeneration = 0;
let statusTimer;
let clearing = false;
const thumbnailUrls = new Set();

function fmtBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}

function fmtTime(ts) {
  const d = new Date(ts || Date.now());
  const p = x => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function metadata() {
  if (!selected) return '未选择截图';
  return (selected.name || 'perfect-screenshot') + ' · ' + selected.width + ' × ' + selected.height +
    ' px · ' + fmtBytes(selected.bytes) + ' · ' + fmtTime(selected.ts);
}

function setStatus(message) {
  clearTimeout(statusTimer);
  metaEl.textContent = message;
}

function showError(error) {
  setStatus('操作失败：' + String(error?.message || error));
}

function releaseThumb(url) {
  if (thumbnailUrls.delete(url)) URL.revokeObjectURL(url);
}

const thumbObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    thumbObserver.unobserve(target);
    loadThumbnail(target).catch(() => { /* 缩略图损坏不影响原图的读取。 */ });
  }
}, { root: listEl });

async function loadThumbnail(img) {
  const shot = img.shot;
  // v1.0 的记录没有预生成的缩略图，仅在滚动到这条记录时读取原图。
  const blob = shot.thumbnail || (await getShot(shot.id))?.blob;
  if (!blob || !img.isConnected) return;
  const url = URL.createObjectURL(blob);
  thumbnailUrls.add(url);
  img.onload = img.onerror = () => releaseThumb(url);
  img.src = url;
}

function renderList() {
  thumbObserver.disconnect();
  for (const url of thumbnailUrls) releaseThumb(url);
  listEl.replaceChildren();
  $('count').textContent = shots.length + ' 张';
  $('clear').disabled = clearing || !shots.length;
  if (!shots.length) {
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = '暂无截图。';
    listEl.appendChild(hint);
  }
  for (const shot of shots) {
    const row = document.createElement('button');
    row.className = 'item';
    row.dataset.id = shot.id;
    row.classList.toggle('sel', shot.id === selected?.id);

    const thumb = document.createElement('img');
    thumb.alt = '';
    thumb.shot = shot;
    const info = document.createElement('span');
    info.className = 'info';
    const size = document.createElement('b');
    size.textContent = shot.width + ' × ' + shot.height;
    const detail = document.createElement('span');
    detail.textContent = fmtTime(shot.ts) + ' · ' + fmtBytes(shot.bytes);
    info.append(size, detail);
    row.append(thumb, info);
    row.addEventListener('click', () => select(shot.id).catch(showError));
    listEl.appendChild(row);
    thumbObserver.observe(thumb);
  }
}

function applyZoom() {
  if (!selected) { zoomLabel.textContent = '—'; return; }
  imgEl.style.width = zoom === 0 ? '100%' : Math.max(1, Math.round(selected.width * zoom)) + 'px';
  zoomLabel.textContent = zoom === 0 ? '适应' : Math.round(zoom * 100) + '%';
}

function show(shot) {
  if (currentUrl) URL.revokeObjectURL(currentUrl);
  selected = shot;
  currentUrl = shot ? URL.createObjectURL(shot.blob) : null;
  if (shot) imgEl.src = currentUrl;
  else imgEl.removeAttribute('src');
  imgEl.hidden = !shot;
  $('empty').hidden = !!shot;
  for (const button of document.querySelectorAll('.tools button')) button.disabled = !shot;
  zoom = 0;
  stageEl.scrollTop = stageEl.scrollLeft = 0;
  applyZoom();
  setStatus(metadata());
  for (const row of listEl.querySelectorAll('.item')) row.classList.toggle('sel', row.dataset.id === shot?.id);
  history.replaceState(null, '', shot ? '#' + encodeURIComponent(shot.id) : location.pathname + location.search);
}

async function select(id) {
  const version = ++selectionGeneration;
  const shot = id ? await getShot(id) : null;
  if (version !== selectionGeneration) return;
  if (id && !shot) { await refresh(); return; }
  show(shot);
}

async function refresh(preferredId) {
  const version = ++listGeneration;
  const records = await listShotSummaries();
  if (version !== listGeneration) return;
  shots = records;
  renderList();
  if (selected && records.some(s => s.id === selected.id)) return;
  const next = records.find(s => s.id === preferredId) || records[0];
  await select(next?.id);
}

$('download').addEventListener('click', () => {
  if (!selected) return;
  const a = document.createElement('a');
  a.href = currentUrl;
  a.download = (selected.name || 'perfect-screenshot') + '-' + selected.width + 'x' + selected.height +
    (selected.type === 'image/jpeg' ? '.jpg' : '.png');
  document.body.appendChild(a);
  a.click();
  a.remove();
});

async function asPng(blob) {
  if (blob.type === 'image/png') return blob;
  const bmp = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    return await canvas.convertToBlob({ type: 'image/png' });
  } finally {
    bmp.close();
  }
}

$('copy').addEventListener('click', async () => {
  const shot = selected;
  if (!shot) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': asPng(shot.blob) })]);
    if (shot !== selected) return;
    setStatus('已复制到剪贴板');
    statusTimer = setTimeout(() => setStatus(metadata()), 1800);
  } catch (err) {
    if (shot === selected) showError(err);
  }
});

function changeZoom(factor) {
  if (!selected) return;
  const previous = zoom || imgEl.getBoundingClientRect().width / selected.width;
  const step = Math.min(4, Math.max(0.1, previous * factor));
  zoom = factor > 1 ? Math.max(previous, step) : Math.min(previous, step);
  applyZoom();
}

$('zoom-in').addEventListener('click', () => changeZoom(1.25));
$('zoom-out').addEventListener('click', () => changeZoom(1 / 1.25));
$('fit').addEventListener('click', () => { zoom = 0; applyZoom(); });
$('refresh').addEventListener('click', () => refresh().catch(showError));
$('clear').addEventListener('click', async () => {
  if (clearing || !shots.length || !confirm('清空全部 ' + shots.length + ' 张截图？')) return;
  clearing = true;
  $('clear').disabled = true;
  try {
    await deleteShots(shots.map(s => s.id));
    await refresh();
  } catch (err) {
    showError(err);
  } finally {
    clearing = false;
    $('clear').disabled = !shots.length;
  }
});

let hash;
try { hash = decodeURIComponent(location.hash.slice(1)); } catch { /* 无效片段时打开最近截图。 */ }
imgEl.addEventListener('error', () => {
  if (selected) setStatus('无法显示这张截图，图像可能已损坏。');
});
refresh(hash).catch(showError);
