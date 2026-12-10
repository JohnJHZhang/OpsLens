/**
 * 截图审计：清理页（真实扫描结果）+ 设置页（语言/壁纸）+ 深色模式 + 多语言
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const outDir = path.join(root, 'shots');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

const base = 'http://127.0.0.1:9222';
const list = await (await fetch(`${base}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);

let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push('EXC: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('ERR: ' + m.params.args.map((a) => a.value ?? '').join(' '));
  }
});
const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id; pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise, userGesture: true });
  if (r.result?.exceptionDetails) return '<ERR ' + (r.result.exceptionDetails.exception?.description || '').slice(0, 120) + '>';
  return r.result?.result?.value;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  if (r.result?.data) {
    fs.writeFileSync(path.join(outDir, name + '.png'), Buffer.from(r.result.data, 'base64'));
    console.log('  已截图 ' + name + '.png');
  }
};

await new Promise((res) => ws.addEventListener('open', res));
await send('Runtime.enable');
await send('Page.enable');

// 视口设为常见笔记本尺寸
await send('Emulation.setDeviceMetricsOverride', {
  width: 1280, height: 860, deviceScaleFactor: 1, mobile: false
});
await wait(600);

console.log('【清理页 · 垃圾清理真实扫描】');
await ev(`document.querySelector('.nav-item[data-page="clean"]').click()`);
await wait(900);
await ev(`window.CleanPage.selectMod('junk')`);
await wait(400);
await ev(`document.getElementById('clean-scan').click()`);
await wait(7000);
console.log('  ' + JSON.stringify(await ev(`(() => ({
  rows: document.querySelectorAll('#clean-list .clean-row').length,
  summary: document.getElementById('clean-summary')?.textContent,
  notice: !document.getElementById('clean-notice')?.hidden
}))()`)));
await shot('新-清理页-垃圾清理');

console.log('【清理页 · 残留文件】');
await ev(`window.CleanPage.selectMod('leftovers')`);
await wait(400);
await ev(`document.getElementById('clean-scan').click()`);
await wait(9000);
console.log('  ' + JSON.stringify(await ev(`(() => ({
  rows: document.querySelectorAll('#clean-list .clean-row').length,
  summary: document.getElementById('clean-summary')?.textContent,
  badges: [...document.querySelectorAll('.conf-badge')].slice(0,5).map(b=>b.textContent)
}))()`)));
await shot('新-清理页-残留文件');

console.log('【清理页 · AI 工具（分组）】');
await ev(`window.CleanPage.selectMod('aiTools')`);
await wait(400);
await ev(`document.getElementById('clean-scan').click()`);
await wait(6000);
console.log('  ' + JSON.stringify(await ev(`(() => ({
  groups: [...document.querySelectorAll('.cg-name')].map(g=>g.textContent),
  rows: document.querySelectorAll('#clean-list .clean-row').length
}))()`)));
await shot('新-清理页-AI工具');

console.log('【清理页 · 运行库】');
await ev(`window.CleanPage.selectMod('runtimes')`);
await wait(500);
await ev(`document.getElementById('clean-scan').click()`);
await wait(5000);
console.log('  ' + JSON.stringify(await ev(`(() => ({
  panelVisible: !document.getElementById('clean-runtime-panel')?.hidden,
  rows: document.querySelectorAll('#rt-list .rt-row').length
}))()`)));
await shot('新-清理页-运行库');

console.log('【首页 · 一键加速】');
await ev(`document.querySelector('.nav-item[data-page="overview"]').click()`);
await wait(900);
await ev(`document.getElementById('btn-boost').click()`);
await wait(9000);
console.log('  ' + JSON.stringify(await ev(`(() => ({
  visible: !document.getElementById('boost-bar')?.hidden,
  title: document.getElementById('boost-title')?.textContent,
  sub: document.getElementById('boost-sub')?.textContent
}))()`)));
await shot('新-首页-一键加速');

console.log('【设置页 · 语言与壁纸】');
await ev(`document.querySelector('.nav-item[data-page="settings"]').click()`);
await wait(900);
// 造一张渐变图作为壁纸
await ev(`(async () => {
  const c = document.createElement('canvas');
  c.width = 1600; c.height = 1000;
  const x = c.getContext('2d');
  const g = x.createLinearGradient(0,0,1600,1000);
  g.addColorStop(0,'#1e3a8a'); g.addColorStop(.5,'#7c3aed'); g.addColorStop(1,'#db2777');
  x.fillStyle = g; x.fillRect(0,0,1600,1000);
  const blob = await new Promise(r => c.toBlob(r,'image/jpeg',0.9));
  await window.Wallpaper.setFromFile(new File([blob],'w.jpg',{type:'image/jpeg'}));
  return true;
})()`, true);
await wait(900);
await ev(`document.getElementById('content').scrollTop = 0`);
await wait(400);
await shot('新-设置页-浅色有壁纸');

console.log('【深色模式 + 壁纸】');
await ev(`document.body.classList.add('dark'); window.Wallpaper.render()`);
await wait(700);
await shot('新-设置页-深色有壁纸');

console.log('【清理页 · 深色】');
await ev(`document.querySelector('.nav-item[data-page="clean"]').click()`);
await wait(900);
await shot('新-清理页-深色');

console.log('【英文界面 · 清理页】');
await ev(`window.I18N.setLang('en'); document.body.classList.remove('dark'); window.Wallpaper.render()`);
await wait(800);
await ev(`window.CleanPage.selectMod('junk')`);
await wait(500);
await shot('新-清理页-英文');

console.log('【日文界面 · 清理页】');
await ev(`window.I18N.setLang('ja')`);
await wait(700);
await shot('新-清理页-日文');

console.log('【韩文界面 · 设置页】');
await ev(`window.I18N.setLang('ko')`);
await wait(600);
await ev(`document.querySelector('.nav-item[data-page="settings"]').click()`);
await wait(800);
await shot('新-设置页-韩文');

// 复位
await ev(`window.I18N.setLang('zh-CN'); window.Wallpaper.clear(); document.body.classList.remove('dark')`);
await wait(600);
console.log('  已复位中文并清除壁纸');

console.log('');
console.log('JS 错误: ' + (errors.length ? '\n  ' + errors.slice(0, 6).join('\n  ') : '无'));
ws.close();
process.exit(0);
