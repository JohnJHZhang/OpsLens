import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const htmlPath = path.join(root, 'renderer', 'index.html');
const mockSrc = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
await page.addInitScript({ content: mockSrc });
await page.goto('file:///' + htmlPath.replace(/\\/g, '/'));
await page.waitForTimeout(2200);

const audit = async (pageName) => {
  return await page.evaluate(() => {
    const issues = [];
    const content = document.getElementById('content');
    const cRect = content.getBoundingClientRect();

    // 1) 文字溢出容器
    [...document.querySelectorAll('.page.active *')].forEach((el) => {
      if (el.children.length === 0 && el.textContent.trim().length > 0) {
        if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0) {
          const cs = getComputedStyle(el);
          if (cs.overflow === 'visible' && cs.textOverflow !== 'ellipsis') {
            issues.push(`文字溢出: <${el.tagName.toLowerCase()} class="${el.className}"> "${el.textContent.trim().slice(0, 26)}" ${el.scrollWidth}>${el.clientWidth}`);
          }
        }
      }
    });

    // 2) 元素超出内容区右边界
    [...document.querySelectorAll('.page.active *')].forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > cRect.right + 3) {
        issues.push(`超出右边界: <${el.tagName.toLowerCase()} class="${el.className}"> right=${Math.round(r.right)} > ${Math.round(cRect.right)}`);
      }
      if (r.width > 0 && r.left < cRect.left - 3) {
        issues.push(`超出左边界: <${el.tagName.toLowerCase()} class="${el.className}"> left=${Math.round(r.left)}`);
      }
    });

    // 3) 数值/关键元素是否为空
    ['#score-num','#c-phenomenon','#c-attribution','#c-advice','#v-cpu','#v-disk'].forEach((sel) => {
      const el = document.querySelector(sel);
      if (el && !el.textContent.trim()) issues.push(`空内容: ${sel}`);
    });

    // 4) 六层状态条视觉一致性：高度是否一致
    const layerEls = [...document.querySelectorAll('#layers .layer')];
    if (layerEls.length) {
      const hs = layerEls.map(e => Math.round(e.getBoundingClientRect().height));
      if (new Set(hs).size > 1) issues.push(`层卡片高度不一致: ${hs.join(',')}`);
      const tops = layerEls.map(e => Math.round(e.getBoundingClientRect().top));
      if (new Set(tops).size > 1) issues.push(`层卡片未对齐: ${tops.join(',')}`);
    }

    // 5) 指标卡等高
    const metricEls = [...document.querySelectorAll('#page-overview .metric')];
    if (metricEls.length) {
      const hs = metricEls.map(e => Math.round(e.getBoundingClientRect().height));
      const tops = metricEls.map(e => Math.round(e.getBoundingClientRect().top));
      if (new Set(hs).size > 1) issues.push(`指标卡高度不一致: ${hs.join(',')}`);
      if (new Set(tops).size > 1) issues.push(`指标卡未对齐: ${tops.join(',')}`);
    }

    // 6) 元素重叠检测（同级卡片之间）
    const cards = [...document.querySelectorAll('.page.active .card, .page.active .metric, .page.active .hero, .page.active .layer-detail')];
    for (let i = 0; i < cards.length; i++) {
      for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i].getBoundingClientRect();
        const b = cards[j].getBoundingClientRect();
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 4 && oy > 4) {
          issues.push(`元素重叠: ${cards[i].className} 与 ${cards[j].className} 重叠 ${Math.round(ox)}x${Math.round(oy)}`);
        }
      }
    }

    // 7) 溢出裁剪：卡片内文字被裁切
    [...document.querySelectorAll('.page.active .todo-title, .page.active .metric-value, .page.active .ld-name')].forEach((el) => {
      if (el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0) {
        issues.push(`高度裁剪: "${el.textContent.trim().slice(0,20)}" ${el.scrollHeight}>${el.clientHeight}`);
      }
    });

    // 8) 色彩对比度（正文 vs 背景）
    const contrast = (fg, bg) => {
      const lum = (c) => {
        const [r,g,b] = c.map(v => { v /= 255; return v <= 0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); });
        return 0.2126*r + 0.7152*g + 0.0722*b;
      };
      const parse = (s) => s.match(/\d+/g).slice(0,3).map(Number);
      const l1 = lum(parse(fg)), l2 = lum(parse(bg));
      return ((Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05)).toFixed(2);
    };
    const samples = ['.todo-sub', '.metric-sub', '.layer-name', '.page-desc'];
    samples.forEach((sel) => {
      const el = document.querySelector('.page.active ' + sel);
      if (el) {
        const cs = getComputedStyle(el);
        let bg = 'rgb(255,255,255)';
        let p = el;
        while (p) {
          const b = getComputedStyle(p).backgroundColor;
          if (b && b !== 'rgba(0, 0, 0, 0)' && b !== 'transparent') { bg = b; break; }
          p = p.parentElement;
        }
        const c = contrast(cs.color, bg);
        if (parseFloat(c) < 3.0) issues.push(`对比度偏低: ${sel} = ${c}`);
      }
    });

    return { issues, scrollW: content.scrollWidth, clientW: content.clientWidth };
  });
};

const report = [];
for (const p of ['overview', 'network', 'system', 'report', 'settings']) {
  await page.click(`.nav-item[data-page="${p}"]`);
  await page.waitForTimeout(p === 'system' ? 1200 : 700);
  if (p === 'network') {
    // 展开全部层，检查展开态布局
    const heads = await page.locator('#layer-details .ld-head').all();
    for (const h of heads) await h.click();
    await page.waitForTimeout(500);
  }
  const r = await audit(p);
  report.push(`[${p}] scrollW=${r.scrollW} clientW=${r.clientW}`);
  if (r.issues.length === 0) report.push('  ✓ 无布局问题');
  else r.issues.forEach(i => report.push('  ✗ ' + i));
}

// 小窗口响应式检查
await page.setViewportSize({ width: 1000, height: 760 });
await page.click('.nav-item[data-page="overview"]');
await page.waitForTimeout(800);
const r2 = await audit('overview-1000');
report.push(`\n[窄窗口 1000px] scrollW=${r2.scrollW} clientW=${r2.clientW}`);
if (r2.issues.length === 0) report.push('  ✓ 无布局问题');
else r2.issues.forEach(i => report.push('  ✗ ' + i));
await page.screenshot({ path: path.join(root, 'shots', 'p7-narrow.png'), fullPage: true });

console.log(report.join('\n'));
fs.writeFileSync(path.join(root, 'layout-audit.txt'), report.join('\n'), 'utf8');
await browser.close();
