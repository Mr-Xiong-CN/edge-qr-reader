'use strict';

/* global chrome, jsQR, BarcodeDetector */

(() => {
  const $ = (id) => document.getElementById(id);
  const els = {
    closeBtn: $('closeBtn'),
    statusBox: $('statusBox'),
    statusText: $('statusText'),
    previewBox: $('previewBox'),
    previewImg: $('previewImg'),
    errorBox: $('errorBox'),
    errorText: $('errorText'),
    resultBox: $('resultBox'),
    resultText: $('resultText'),
    typeBadge: $('typeBadge'),
    copyBtn: $('copyBtn'),
    openBtn: $('openBtn'),
  };

  const MAX_SIDE = 1600;
  const MAX_UPSCALED_SIDE = 2000;

  let decodedText = '';
  let linkUrl = '';
  let copyTimer = 0;

  els.closeBtn.addEventListener('click', () => window.close());
  els.copyBtn.addEventListener('click', onCopy);
  els.openBtn.addEventListener('click', onOpen);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') window.close();
  });

  init().catch((err) => showError('初始化失败：' + describeError(err)));

  async function init() {
    const params = new URLSearchParams(location.search);
    const jobId = params.get('job');
    if (!jobId) {
      showError('缺少任务信息，请重新右键识别。');
      return;
    }

    const storage = chrome && chrome.storage && chrome.storage.session;
    if (!storage) {
      showError('当前浏览器版本过低，请更新 Edge 后重试。');
      return;
    }

    const key = 'qrjob:' + jobId;
    let job = null;
    try {
      const stored = await storage.get(key);
      job = stored && stored[key];
    } catch (err) {
      // 忽略，按过期处理
    }
    try {
      storage.remove(key);
    } catch (err) {
      // 忽略
    }

    if (!job || !job.source) {
      showError('任务已过期，请重新右键识别。');
      return;
    }

    const source = job.source;

    // 来源本身就无法读取
    if (source.type === 'error') {
      showError(source.error || '无法读取此处的二维码。');
      return;
    }
    if (source.type === 'none') {
      showError(
        source.reason === 'unreachable'
          ? '无法访问当前页面（可能是浏览器内置页面，或页面尚未刷新）。请刷新网页后重试。'
          : '点击的位置没有找到二维码图片或画布。请直接右键二维码图片，或右键绘制二维码的画布位置。'
      );
      return;
    }

    setStatus('正在获取图片…');

    let dataUrl = '';
    if (source.type === 'data') {
      dataUrl = source.dataUrl || '';
    } else if (source.type === 'url') {
      if (source.url.startsWith('data:')) {
        dataUrl = source.url;
      } else {
        try {
          const res = await chrome.runtime.sendMessage({
            type: 'FETCH_IMAGE',
            url: source.url,
            tabId: job.tabId,
            frameId: job.frameId,
            pageUrl: job.pageUrl,
          });
          if (!res || !res.ok) {
            showError('图片获取失败：' + ((res && res.error) || '未知错误'));
            return;
          }
          dataUrl = res.dataUrl;
        } catch (err) {
          showError('图片获取失败：' + describeError(err));
          return;
        }
      }
    }

    if (!dataUrl) {
      showError('没有获取到图片内容。');
      return;
    }

    setPreview(dataUrl);
    setStatus('正在识别二维码…');
    // 先让界面把预览和“识别中”画出来，再开始解码
    await delay(30);

    try {
      const text = await decodeQr(dataUrl);
      if (!text) {
        showError('没有在图片中识别到二维码。如果图片较模糊，可以尝试右键更清晰的二维码图片。');
        return;
      }
      showResult(text);
    } catch (err) {
      showError('识别失败：' + describeError(err));
    }
  }

  /* ---------------- 界面状态 ---------------- */

  function setStatus(text) {
    els.statusText.textContent = text;
    els.statusBox.classList.remove('hidden');
    els.errorBox.classList.add('hidden');
  }

  function setPreview(dataUrl) {
    els.previewImg.src = dataUrl;
    els.previewBox.classList.remove('hidden');
  }

  function showError(message) {
    els.statusBox.classList.add('hidden');
    els.resultBox.classList.add('hidden');
    els.errorText.textContent = message;
    els.errorBox.classList.remove('hidden');
  }

  function showResult(text) {
    decodedText = text;
    linkUrl = extractHttpUrl(text);

    els.statusBox.classList.add('hidden');
    els.errorBox.classList.add('hidden');

    els.resultText.textContent = text;
    els.typeBadge.textContent = linkUrl ? '链接' : '文本';
    els.openBtn.classList.toggle('hidden', !linkUrl);

    els.copyBtn.classList.remove('copied');
    els.copyBtn.textContent = '复制内容';

    els.resultBox.classList.remove('hidden');
    try {
      els.copyBtn.focus({ preventScroll: true });
    } catch (err) {
      // 忽略
    }
  }

  /* ---------------- 按钮操作 ---------------- */

  async function onCopy() {
    if (!decodedText) return;

    let ok = false;
    try {
      await navigator.clipboard.writeText(decodedText);
      ok = true;
    } catch (err) {
      ok = legacyCopy(decodedText);
    }

    if (!ok) {
      els.copyBtn.textContent = '复制失败，请手动选择复制';
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        els.copyBtn.textContent = '复制内容';
      }, 2200);
      return;
    }

    els.copyBtn.classList.add('copied');
    els.copyBtn.textContent = '已复制 ✓';
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      els.copyBtn.classList.remove('copied');
      els.copyBtn.textContent = '复制内容';
    }, 1600);
  }

  function legacyCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (err) {
      return false;
    }
  }

  function onOpen() {
    if (!linkUrl) return;
    try {
      chrome.tabs.create({ url: linkUrl });
    } catch (err) {
      window.open(linkUrl, '_blank', 'noopener');
    }
  }

  /* ---------------- 解码 ---------------- */

  async function decodeQr(dataUrl) {
    const img = await loadImage(dataUrl);
    let naturalW = img.naturalWidth || img.width || 0;
    let naturalH = img.naturalHeight || img.height || 0;
    if (!naturalW || !naturalH) {
      // 个别 SVG 没有固有尺寸，给一个默认值再尝试
      naturalW = 300;
      naturalH = 300;
    }

    const baseScale = Math.min(1, MAX_SIDE / Math.max(naturalW, naturalH));
    const baseW = Math.max(1, Math.round(naturalW * baseScale));
    const baseH = Math.max(1, Math.round(naturalH * baseScale));

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法创建画布');

    const draw = (w, h, smoothing) => {
      canvas.width = w;
      canvas.height = h;
      ctx.imageSmoothingEnabled = smoothing;
      ctx.imageSmoothingQuality = 'high';
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
    };

    // 1) 浏览器内置 BarcodeDetector 可用时优先使用（更快、更准）
    draw(baseW, baseH, true);
    if (typeof BarcodeDetector === 'function') {
      try {
        const formats =
          typeof BarcodeDetector.getSupportedFormats === 'function'
            ? await BarcodeDetector.getSupportedFormats()
            : [];
        if (Array.isArray(formats) && formats.includes('qr_code')) {
          const detector = new BarcodeDetector({ formats: ['qr_code'] });
          const codes = await detector.detect(canvas);
          for (const code of codes || []) {
            if (code && typeof code.rawValue === 'string' && code.rawValue !== '') {
              return code.rawValue;
            }
          }
        }
      } catch (err) {
        // 内置识别不可用或失败，继续用 jsQR
      }
    }

    // 2) jsQR（本地内置，离线可用）
    if (typeof jsQR !== 'function') throw new Error('二维码解码库未加载');

    const minSide = Math.min(baseW, baseH);
    const attempts = [{ scale: 1, smoothing: true }];

    if (minSide < 480) {
      // 小图：放大后更容易识别
      const factor = Math.min(4, Math.max(2, Math.ceil(480 / Math.max(1, minSide))));
      attempts.push({ scale: factor, smoothing: false });
      attempts.push({ scale: factor, smoothing: true });
    } else if (baseScale < 1 && Math.max(naturalW, naturalH) <= 2400) {
      // 大图被缩小过：再按原尺寸试一次
      attempts.push({ scale: naturalW / baseW, smoothing: true });
    }

    for (const attempt of attempts) {
      let w = Math.max(1, Math.round(baseW * attempt.scale));
      let h = Math.max(1, Math.round(baseH * attempt.scale));
      const fit = Math.min(1, MAX_UPSCALED_SIDE / Math.max(w, h));
      w = Math.max(1, Math.round(w * fit));
      h = Math.max(1, Math.round(h * fit));

      draw(w, h, attempt.smoothing);

      let imageData;
      try {
        imageData = ctx.getImageData(0, 0, w, h);
      } catch (err) {
        throw new Error('图片像素读取失败');
      }

      const result = jsQR(imageData.data, w, h, { inversionAttempts: 'attemptBoth' });
      if (result && typeof result.data === 'string' && result.data !== '') {
        return result.data;
      }
    }

    return '';
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片无法加载或格式不受支持'));
      img.src = src;
    });
  }

  /* ---------------- 工具函数 ---------------- */

  function extractHttpUrl(text) {
    const raw = String(text || '').trim();
    if (!raw) return '';

    const candidates = [raw];
    const match = raw.match(/https?:\/\/[^\s"'<>]+/i);
    if (match && match[0] !== raw) candidates.push(match[0]);

    for (const candidate of candidates) {
      for (const cleaned of [candidate, candidate.replace(/[)\]}>.,;:!?，。；：！？]+$/u, '')]) {
        try {
          const url = new URL(cleaned);
          if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
        } catch (err) {
          // 继续尝试
        }
      }
    }
    return '';
  }

  function describeError(err) {
    if (err && err.message) return err.message;
    return String(err || '未知错误');
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
})();
