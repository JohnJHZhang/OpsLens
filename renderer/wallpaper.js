/**
 * 背景壁纸
 *
 * 需求要点：
 *   - 选本地图片当背景
 *   - 三种适配：填充（cover）/ 完整显示（contain）/ 原始大小（auto）
 *   - 深浅两套模式各自独立调整清晰度
 *
 * 实现说明：
 *   壁纸层放在 body 最底层（z-index 负值），上层内容用半透明底色，
 *   这样壁纸可见但又不会干扰文字对比度。
 *   图片以 base64 data URL 保存在设置里，避免切语言、切页面时闪白。
 *   超大图会先按最长边缩到 2560px 再存，防止 localStorage 超限。
 */
(function (global) {
  'use strict';

  const MAX_EDGE = 2560;
  const KEY = 'opslens.wallpaper';

  const state = {
    src: '',        // data URL
    fit: 'cover',   // cover | contain | auto
    // 深浅模式各自的清晰度（1 = 完全清晰，0 = 最模糊）
    clarity: { light: 1, dark: 1 },
    // 深浅模式各自的遮罩强度（让文字更易读）
    veil: { light: 0.55, dark: 0.7 }
  };

  let layer = null;

  function ensureLayer() {
    if (layer && document.body.contains(layer)) return layer;
    layer = document.createElement('div');
    layer.className = 'wallpaper-layer';
    layer.setAttribute('aria-hidden', 'true');
    layer.innerHTML = '<div class="wallpaper-img"></div><div class="wallpaper-veil"></div>';
    document.body.insertBefore(layer, document.body.firstChild);
    return layer;
  }

  function mode() {
    return document.body.classList.contains('dark') ? 'dark' : 'light';
  }

  function render() {
    const l = ensureLayer();
    const img = l.querySelector('.wallpaper-img');
    const veil = l.querySelector('.wallpaper-veil');
    const m = mode();

    if (!state.src) {
      l.classList.remove('on');
      document.body.classList.remove('has-wallpaper');
      return;
    }

    l.classList.add('on');
    document.body.classList.add('has-wallpaper');
    img.style.backgroundImage = `url("${state.src}")`;

    // 适配方式
    const fitMap = { cover: 'cover', contain: 'contain', auto: 'auto' };
    img.style.backgroundSize = fitMap[state.fit] || 'cover';
    img.style.backgroundRepeat = state.fit === 'auto' ? 'repeat' : 'no-repeat';
    img.style.backgroundPosition = 'center center';

    // 清晰度：1 → blur 0px，0 → blur 14px
    const c = typeof state.clarity[m] === 'number' ? state.clarity[m] : 1;
    const blur = (1 - Math.max(0, Math.min(1, c))) * 14;
    img.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : 'none';
    // 模糊时稍微放大，避免边缘露出底色
    img.style.transform = blur > 0.05 ? 'scale(1.06)' : 'none';

    // 遮罩：保证上层文字对比度
    const v = typeof state.veil[m] === 'number' ? state.veil[m] : 0.6;
    veil.style.background = m === 'dark'
      ? `rgba(12,14,18,${v})`
      : `rgba(248,250,252,${v})`;
  }

  /** 读图并压缩到最长边 MAX_EDGE，返回 data URL */
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\//.test(file.type)) {
        reject(new Error('not an image'));
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('read failed'));
      reader.onload = () => {
        const raw = String(reader.result || '');
        const im = new Image();
        im.onerror = () => reject(new Error('decode failed'));
        im.onload = () => {
          const longest = Math.max(im.width, im.height);
          if (longest <= MAX_EDGE) {
            resolve(raw);
            return;
          }
          const scale = MAX_EDGE / longest;
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(im.width * scale);
          canvas.height = Math.round(im.height * scale);
          const ctx = canvas.getContext('2d');
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(im, 0, 0, canvas.width, canvas.height);
          // JPEG 质量 0.88，在体积与观感之间取平衡
          resolve(canvas.toDataURL('image/jpeg', 0.88));
        };
        im.src = raw;
      };
      reader.readAsDataURL(file);
    });
  }

  async function setFromFile(file) {
    const dataUrl = await fileToDataUrl(file);
    state.src = dataUrl;
    render();
    save();
    return dataUrl;
  }

  function setFit(fit) {
    state.fit = ['cover', 'contain', 'auto'].includes(fit) ? fit : 'cover';
    render();
    save();
  }

  function setClarity(m, value) {
    const k = m === 'dark' ? 'dark' : 'light';
    state.clarity[k] = Math.max(0, Math.min(1, Number(value)));
    render();
    save();
  }

  function setVeil(m, value) {
    const k = m === 'dark' ? 'dark' : 'light';
    state.veil[k] = Math.max(0, Math.min(0.95, Number(value)));
    render();
    save();
  }

  function clear() {
    state.src = '';
    render();
    save();
  }

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch (e) {
      // 图片过大导致超限：保留其它设置，只丢弃图片本体
      try {
        localStorage.setItem(KEY, JSON.stringify(Object.assign({}, state, { src: '' })));
      } catch (e2) { /* 放弃持久化，本次会话内仍然生效 */ }
    }
  }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return;
      if (typeof saved.src === 'string') state.src = saved.src;
      if (saved.fit) state.fit = saved.fit;
      if (saved.clarity) {
        state.clarity.light = Number(saved.clarity.light);
        state.clarity.dark = Number(saved.clarity.dark);
        if (!Number.isFinite(state.clarity.light)) state.clarity.light = 1;
        if (!Number.isFinite(state.clarity.dark)) state.clarity.dark = 1;
      }
      if (saved.veil) {
        state.veil.light = Number(saved.veil.light);
        state.veil.dark = Number(saved.veil.dark);
        if (!Number.isFinite(state.veil.light)) state.veil.light = 0.55;
        if (!Number.isFinite(state.veil.dark)) state.veil.dark = 0.7;
      }
    } catch (e) { /* 数据损坏时当作没有壁纸 */ }
  }

  function init() {
    load();
    render();
  }

  global.Wallpaper = {
    init, render, setFromFile, setFit, setClarity, setVeil, clear,
    get state() { return state; },
    MAX_EDGE
  };
})(window);
