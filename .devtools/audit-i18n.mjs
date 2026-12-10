/**
 * 未翻译文案清单（可信版）
 *
 * 关键修正：不能「见到 CJK 就算没翻译」。
 *   日语本来就用汉字（概要 / 設定 / 診断），韩语偶有汉字，
 *   繁体中文也是 CJK。之前那版审计把日语页面全判成「中文残留」，
 *   属于误报，无法据此判断真实覆盖率。
 *
 * 现在的判定：
 *   - en / ko：出现 CJK 即未翻译（这两种语言不该有汉字）
 *   - ja / zh-TW：出现「简体特有字」才算未翻译
 *     （个/这/们/无/扫/删/确/缓/显/统/网/络/软/库/应/数/选/开/关/设/语/图/检/测/诊/断/处/进/质/电/脑/温/内 …）
 */
const base = process.env.CDP_BASE || 'http://127.0.0.1:9222';
const list = await (await fetch(`${base}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);

let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id; pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise, userGesture: true });
  if (r.result?.exceptionDetails) return null;
  return r.result?.result?.value;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (s = '') => console.log(s);

await new Promise((res) => ws.addEventListener('open', res));
await send('Runtime.enable');

const LANGS = (process.env.LANGS || 'en,ko,ja,zh-TW').split(',');

// 简体特有字（日语/繁体都不会用）
// 注意：不要把「断/设/装/报/单/统」这类日语新字体也在用的字放进来，
// 否则日语页面里正常的「診断」「設定」会被误判成中文残留。
const SIMPLIFIED_ONLY = '这个们无扫删确缓显网络软库应数据选择开关置语图检质电脑温项户导览锭钟风扇硬盘载录页点击标记规则档删除够';

const ALLOW = /\/Users\/|\/System\/|\/Library\/|\/Applications\/|\/var\/|\/opt\/|\/usr\/|JohnJHZhang|OpsLens|Claude|Codex|Cursor|Trae|Windsurf|豆包|微信|QQ|钉钉|飞书|Telegram|Discord|Ollama|LoRA|Embedding|DirectX|Defender|Windows\.db|PowerShell|Rosetta|Xcode|Homebrew|Java|\.NET|Microsoft|Apple|Adobe|Tencent|NVIDIA|Intel|AMD|Logitech|万兴|舆图|简体中文|繁體中文|日本語|한국어|English/;

const PAGES = ['overview', 'clean', 'settings', 'network', 'system', 'display', 'report'];
const allMissing = new Map();

for (const lang of LANGS) {
  line('');
  line('════ 语言 ' + lang + ' ════');
  await ev(`window.I18N.setLang(${JSON.stringify(lang)})`);
  await wait(700);

  let total = 0, missing = 0;

  for (const p of PAGES) {
    await ev(`document.querySelector('.nav-item[data-page="${p}"]').click()`);
    await wait(p === 'clean' ? 2000 : 800);

    if (p === 'clean') {
      for (const m of ['junk', 'leftovers', 'aiTools', 'social', 'runtimes']) {
        await ev(`window.CleanPage.selectMod(${JSON.stringify(m)})`);
        await wait(250);
        if (!(await ev(`!!window.CleanPage.state.results[${JSON.stringify(m)}]`))) {
          await ev(`document.getElementById('clean-scan').click()`);
          await wait(5500);
        }
      }
    }

    const res = await ev(`(() => {
      const pg = document.querySelector('.page.active');
      if (!pg) return [];
      const out = [];
      const w = document.createTreeWalker(pg, NodeFilter.SHOW_TEXT, null);
      let n;
      while ((n = w.nextNode())) {
        const s = (n.nodeValue || '').trim();
        if (!s) continue;
        const el = n.parentElement;
        if (!el || el.closest('[data-i18n-ignore]')) continue;
        out.push(s.slice(0, 90));
      }
      return out;
    })()`);

    const texts = [...new Set(res || [])];
    const cjk = texts.filter((t) => /[\u4e00-\u9fa5]/.test(t) && !ALLOW.test(t));
    const simp = cjk.filter((t) => [...t].some((ch) => SIMPLIFIED_ONLY.includes(ch)));

    const isCJKStrict = lang === 'en' || lang === 'ko';
    const bad = isCJKStrict ? cjk : simp;

    total += texts.length;
    missing += bad.length;
    line(`  ${p.padEnd(9)} 文本 ${String(texts.length).padStart(3)} 未翻译 ${String(bad.length).padStart(3)}`);

    for (const t of bad) {
      const key = lang + '||' + t;
      if (!allMissing.has(t)) allMissing.set(t, new Set());
      allMissing.get(t).add(lang);
    }
  }
  line(`  合计：${total} 条文本，未翻译 ${missing} 条`);
}

line('');
line('════ 需补翻译的唯一中文串（按出现次数排序）════');
const rows = [...allMissing.entries()].map(([t, langs]) => ({ t, langs: [...langs] }));
rows.sort((a, b) => b.langs.length - a.langs.length || a.t.length - b.t.length);
line('共 ' + rows.length + ' 条唯一中文串');
line('');
for (const r of rows) {
  line(`[${r.langs.join(',')}] ${r.t}`);
}

await ev(`window.I18N.setLang('zh-CN')`);
ws.close();
process.exit(0);
