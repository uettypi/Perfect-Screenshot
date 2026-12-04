/** 与拼接截图的 offscreen 文档通信。 */
const DOCUMENT_PATH = 'src/offscreen/offscreen.html';
const CHUNK_SIZE = 8 * 1024 * 1024;
let creating = null;

export function ensureOffscreen() {
  if (!creating) {
    creating = (async () => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [chrome.runtime.getURL(DOCUMENT_PATH)],
      });
      if (!contexts.length) {
        await chrome.offscreen.createDocument({
          url: DOCUMENT_PATH,
          reasons: ['BLOBS'],
          justification: '在后台画布上合成整页截图的切片并编码为 PNG/JPEG 文件。',
        });
      }
    })().finally(() => { creating = null; });
  }
  return creating;
}

async function call(payload) {
  let res;
  try {
    res = await chrome.runtime.sendMessage({ ...payload, target: 'offscreen' });
  } catch (e) {
    throw new Error('后台渲染进程无响应：' + String(e?.message || e));
  }
  if (!res) throw new Error('后台渲染进程无响应');
  if (!res.ok) throw new Error(res.error || '后台渲染失败');
  return res;
}

export async function stitchBegin(spec) {
  await ensureOffscreen();
  return call({ ...spec, op: 'begin' });
}

export async function stitchTile(tile) {
  const { dataUrl, ...geometry } = tile;
  if (dataUrl.length <= CHUNK_SIZE) return call({ ...tile, op: 'tile' });

  // 高分辨率、高噪声的单片 PNG 也可能超过一次扩展消息允许的大小。
  for (let i = 0; i < dataUrl.length; i += CHUNK_SIZE) {
    await call({ op: 'part', data: dataUrl.slice(i, i + CHUNK_SIZE), first: i === 0 });
  }
  return call({ ...geometry, op: 'tile' });
}

export function stitchFinish() {
  return call({ op: 'finish' });
}

export async function stitchAbort() {
  try { return await call({ op: 'abort' }); } catch { return null; }
}

export async function revokeUrl(url, delay = 0) {
  try { return await call({ op: 'revoke', url, delay }); } catch { return null; }
}

export async function closeOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) await chrome.offscreen.closeDocument();
}
