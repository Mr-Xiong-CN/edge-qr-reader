(() => {
  'use strict';

  /* global chrome */

  const MAX_CANVAS_SIDE = 1600;
  const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

  let lastPathNode = null;
  let lastPoint = null;

  // 记录最近一次右键的位置和目标元素（捕获阶段，尽量早）
  document.addEventListener(
    'contextmenu',
    (event) => {
      try {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
        lastPathNode = path && path.length ? path[0] : event.target;
      } catch (err) {
        lastPathNode = event.target;
      }
      if (typeof event.clientX === 'number' && typeof event.clientY === 'number') {
        lastPoint = { x: event.clientX, y: event.clientY };
      }
    },
    true
  );

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'GET_ELEMENT_SOURCE') {
      sendResponse(resolveElementSource());
      return;
    }

    if (message.type === 'FETCH_BLOB') {
      handleFetchBlob(message.url)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: '读取页面图片失败：' + describeError(err) }));
      return true;
    }
  });

  // 根据“右键点中的元素”推断二维码来源：Canvas > <img> > CSS 背景图
  function resolveElementSource() {
    const stack = [];
    const push = (node) => {
      if (node && node.nodeType === 1 && stack.indexOf(node) === -1) stack.push(node);
    };

    push(lastPathNode);
    if (lastPoint) {
      try {
        const under = document.elementsFromPoint(lastPoint.x, lastPoint.y) || [];
        for (const el of under) push(el);
      } catch (err) {
        // 忽略
      }
    }

    let sawTaintedCanvas = false;

    // 1) Canvas（很多登录页 / 小程序码是画在画布上的）
    for (const el of stack) {
      if (el.tagName === 'CANVAS') {
        const result = canvasToPngDataUrl(el);
        if (result.dataUrl) return { type: 'data', dataUrl: result.dataUrl };
        if (result.tainted) sawTaintedCanvas = true;
      }
    }

    // 2) <img>
    for (const el of stack) {
      if (el.tagName === 'IMG') {
        const url = el.currentSrc || el.src || el.getAttribute('src') || '';
        if (url) return { type: 'url', url: toAbsoluteUrl(url) };
      }
    }

    // 3) CSS background-image（只检查最上面的几层，避免扫到整页壁纸）
    for (const el of stack.slice(0, 8)) {
      const url = backgroundImageUrl(el);
      if (url) return { type: 'url', url };
    }

    if (sawTaintedCanvas) {
      return { type: 'error', error: '这块画布受跨域保护，无法读取其中的内容。' };
    }
    return { type: 'none' };
  }

  function canvasToPngDataUrl(canvas) {
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return {};

    try {
      const side = Math.max(w, h);
      if (side <= MAX_CANVAS_SIDE * 2) {
        return { dataUrl: canvas.toDataURL('image/png') };
      }
      // 超大画布先缩小，避免传输过多数据
      const scale = MAX_CANVAS_SIDE / side;
      const tmp = document.createElement('canvas');
      tmp.width = Math.max(1, Math.round(w * scale));
      tmp.height = Math.max(1, Math.round(h * scale));
      const ctx = tmp.getContext('2d');
      ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
      return { dataUrl: tmp.toDataURL('image/png') };
    } catch (err) {
      // 跨域污染的画布无法导出
      return { tainted: true };
    }
  }

  function backgroundImageUrl(el) {
    let style = null;
    try {
      style = getComputedStyle(el);
    } catch (err) {
      return '';
    }
    if (!style) return '';
    const bg = style.backgroundImage || '';
    if (!bg || bg === 'none') return '';

    const re = /url\((['"]?)(.*?)\1\)/g;
    let match;
    while ((match = re.exec(bg))) {
      const raw = (match[2] || '').trim();
      if (!raw || raw.startsWith('#')) continue;
      if (raw.startsWith('data:image/')) return raw;
      const abs = toAbsoluteUrl(raw);
      if (abs) return abs;
    }
    return '';
  }

  function toAbsoluteUrl(raw) {
    try {
      return new URL(raw, document.baseURI).href;
    } catch (err) {
      return '';
    }
  }

  // 页面内 blob: / data: 等图片由内容脚本代读（内容脚本与页面同源）
  async function handleFetchBlob(url) {
    if (typeof url !== 'string' || !url) return { ok: false, error: '图片地址无效' };
    if (url.startsWith('data:')) return { ok: true, dataUrl: url };

    let res;
    try {
      res = await fetch(url, { credentials: 'omit' });
    } catch (err) {
      return { ok: false, error: '读取页面图片失败：' + describeError(err) };
    }
    if (!res.ok) return { ok: false, error: '读取页面图片失败（HTTP ' + res.status + '）' };

    const blob = await res.blob();
    if (!blob.size) return { ok: false, error: '图片内容为空' };
    if (blob.size > MAX_IMAGE_BYTES) return { ok: false, error: '图片体积过大，无法识别' };

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const mime = sniffMime(bytes) || (blob.type && blob.type.startsWith('image/') ? blob.type : '') || 'image/png';
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return { ok: true, dataUrl: 'data:' + mime + ';base64,' + btoa(binary) };
  }

  function sniffMime(bytes) {
    const len = bytes.length;
    if (len >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (len >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
    if (
      len >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    if (len >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
    if (len >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
      if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return 'image/heic';
    }
    if (len >= 4) {
      const head = new TextDecoder('utf-8', { fatal: false })
        .decode(bytes.subarray(0, Math.min(len, 512)))
        .trimStart()
        .toLowerCase();
      if ((head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype svg')) && head.includes('<svg')) {
        return 'image/svg+xml';
      }
    }
    return '';
  }

  function describeError(err) {
    if (err && err.message) return err.message;
    return String(err || '未知错误');
  }
})();
