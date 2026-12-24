'use strict';

/* global chrome */

const MENU_IMAGE = 'qr-decode-image';
const MENU_ELEMENT = 'qr-decode-element';
const JOB_PREFIX = 'qrjob:';
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;

// 安装 / 更新扩展时重建右键菜单
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_IMAGE,
      title: '识别图片中的二维码',
      contexts: ['image'],
    });
    chrome.contextMenus.create({
      id: MENU_ELEMENT,
      title: '识别此处的二维码（画布 / 背景图）',
      contexts: ['page', 'frame'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  handleMenuClick(info, tab).catch((err) => {
    console.error('[QR] 处理右键菜单失败：', err);
  });
});

async function handleMenuClick(info, tab) {
  const tabId = tab && typeof tab.id === 'number' ? tab.id : -1;
  const frameId = typeof info.frameId === 'number' ? info.frameId : 0;

  let source = null;
  if (info.menuItemId === MENU_IMAGE) {
    if (!info.srcUrl) return;
    source = { type: 'url', url: info.srcUrl };
  } else if (info.menuItemId === MENU_ELEMENT) {
    source = await askElementSource(tabId, frameId);
  } else {
    return;
  }

  await openDecodeWindow(source, {
    tabId,
    frameId,
    pageUrl: info.pageUrl || (tab && tab.url) || '',
  });
}

// 让页面里的内容脚本找出“右键位置”对应的二维码来源（画布 / 图片 / 背景图）
async function askElementSource(tabId, frameId) {
  if (tabId < 0) return { type: 'none', reason: 'unreachable' };
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'GET_ELEMENT_SOURCE' }, { frameId });
    return res && res.type ? res : { type: 'none' };
  } catch (err) {
    return { type: 'none', reason: 'unreachable' };
  }
}

async function openDecodeWindow(source, meta) {
  await cleanupOldJobs();

  const jobId =
    (typeof crypto !== 'undefined' && crypto.randomUUID && crypto.randomUUID()) ||
    Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  await chrome.storage.session.set({
    [JOB_PREFIX + jobId]: Object.assign({ source, createdAt: Date.now() }, meta),
  });

  const url = chrome.runtime.getURL('decode.html') + '?job=' + encodeURIComponent(jobId);
  await chrome.windows.create({
    url,
    type: 'popup',
    width: 440,
    height: 420,
    focused: true,
  });
}

async function cleanupOldJobs() {
  try {
    const all = await chrome.storage.session.get(null);
    const now = Date.now();
    const expired = [];
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith(JOB_PREFIX) && value && now - (value.createdAt || 0) > JOB_TTL_MS) {
        expired.push(key);
      }
    }
    if (expired.length) await chrome.storage.session.remove(expired);
  } catch (err) {
    // 清理失败不影响主流程
  }
}

// 识别窗口请求：把图片地址转成 data URL（由后台代取，不受页面 CORS 限制）
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'FETCH_IMAGE') return;
  fetchImageAsDataUrl(message)
    .then((result) => sendResponse(result))
    .catch((err) => sendResponse({ ok: false, error: describeError(err) }));
  return true;
});

async function fetchImageAsDataUrl({ url, tabId, frameId }) {
  if (typeof url !== 'string' || !url) {
    return { ok: false, error: '没有可识别的图片地址' };
  }
  if (url.startsWith('data:')) {
    return { ok: true, dataUrl: url };
  }

  // blob: / filesystem: 地址只属于创建它的页面，需要让页面里的内容脚本代读
  if (url.startsWith('blob:') || url.startsWith('filesystem:')) {
    if (typeof tabId !== 'number' || tabId < 0) {
      return { ok: false, error: '无法读取页面内的临时图片' };
    }
    try {
      const res = await chrome.tabs.sendMessage(
        tabId,
        { type: 'FETCH_BLOB', url },
        { frameId: typeof frameId === 'number' ? frameId : 0 }
      );
      if (res && res.ok) return res;
      return { ok: false, error: (res && res.error) || '无法读取页面内的临时图片' };
    } catch (err) {
      return { ok: false, error: '无法读取页面内的临时图片，请刷新网页后重试' };
    }
  }

  // 普通 http(s) 图片：先带 Cookie 取，失败再匿名取一次（应对部分防盗链/登录态）
  let lastError = null;
  for (const credentials of ['include', 'omit']) {
    try {
      return { ok: true, dataUrl: await fetchAsDataUrl(url, credentials) };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('图片下载失败');
}

async function fetchAsDataUrl(url, credentials) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      credentials,
      signal: controller.signal,
      redirect: 'follow',
    });
    if (!res.ok) {
      throw new Error('图片请求失败（HTTP ' + res.status + '）');
    }
    const blob = await res.blob();
    if (!blob.size) throw new Error('图片内容为空');
    if (blob.size > MAX_IMAGE_BYTES) throw new Error('图片体积过大，无法识别');
    return await blobToDataUrl(blob);
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('图片下载超时');
    if (err instanceof TypeError) throw new Error('图片下载失败（网络错误或被网站拦截）');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!bytes.length) throw new Error('图片内容为空');
  const mime = sniffMime(bytes) || (blob.type && blob.type.startsWith('image/') ? blob.type : '') || 'image/png';

  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return 'data:' + mime + ';base64,' + btoa(binary);
}

function sniffMime(bytes) {
  const len = bytes.length;
  if (len >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (len >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'image/gif';
  }
  if (
    len >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (len >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  if (
    len >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return 'image/heic';
  }
  if (len >= 4) {
    const head = new TextDecoder('utf-8', { fatal: false })
      .decode(bytes.subarray(0, Math.min(len, 512)))
      .trimStart()
      .toLowerCase();
    if (head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype svg')) {
      if (head.includes('<svg')) return 'image/svg+xml';
    }
  }
  return '';
}

function describeError(err) {
  if (err && err.message) return err.message;
  return String(err || '未知错误');
}
