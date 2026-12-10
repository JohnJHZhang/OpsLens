import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const htmlPath = path.join(root, 'renderer', 'index.html');
const mockSrc = fs.readFileSync(path.join(__dirname, 'mock.js'), 'utf8');
const baseUrl = 'file:///' + htmlPath.replace(/\\/g, '/');

const browser = await chromium.launch();
const out = [];
const log = (s) => { out.push(s); console.log(s); };

for (const scene of ['mac', 'win']) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.addInitScript({ content: mockSrc });
  await page.goto(baseUrl + '#' + scene);
  await page.waitForTimeout(2400);

  const txt = async (sel) => (await page.locator(sel).first().textContent() || '').trim();
  log(`\n########## ${scene.toUpperCase()} 场景 ##########`);

  log('body class: ' + await page.getAttribute('body', 'class'));
  log('body platform: ' + await page.getAttribute('body', 'data-platform'));

  // 标题栏：macOS 应隐藏自绘按钮
  const actionsVisible = await page.locator('.titlebar-actions').isVisible();
  const brandVisible = await page.locator('.brand-name').isVisible();
  log('自绘窗口按钮可见: ' + actionsVisible + '（macOS 应为 false）');
  log('品牌名可见: ' + brandVisible + '（macOS 应为 false）');
  log('标题栏左内边距: ' + await page.evaluate(() =>
    getComputedStyle(document.querySelector('.titlebar')).paddingLeft));

  // 标题栏内容是否与红绿灯区域重叠
  const overlapCheck = await page.evaluate(() => {
    const tb = document.querySelector('.titlebar-left');
    const r = tb.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
  });
  log('标题栏内容区: ' + JSON.stringify(overlapCheck) + '（macOS 红绿灯占约 16-76px）');

  log('健康分: ' + await txt('#score-num') + ' | 等级: ' + await txt('#score-grade'));
  log('现象: ' + (await txt('#c-phenomenon')).slice(0, 50));
  log('层级: ' + JSON.stringify(await page.$$eval('#layers .layer', els =>
    els.map(e => e.dataset.layer + ':' + e.className.replace('layer ', '') + '/' + e.querySelector('.layer-val').textContent))));
  log('CPU: ' + await txt('#v-cpu') + ' | DISK: ' + await txt('#v-disk') + ' | TEMP: ' + await txt('#v-temp'));
  log('页头: ' + await txt('#ov-desc'));

  // 系统页：磁盘识别是否正确（macOS 应为 /，不是取到 APFS 数据卷）
  await page.click('.nav-item[data-page="system"]');
  await page.waitForTimeout(1000);
  log('磁盘 meta: ' + await txt('#disk-meta'));
  log('磁盘明细: ' + JSON.stringify(await page.$$eval('#disk-list > div', els =>
    els.map(e => e.textContent.replace(/\s+/g, ' ').trim()))));

  // 设置页：系统名
  await page.click('.nav-item[data-page="settings"]');
  await page.waitForTimeout(600);
  const devInfo = (await txt('#device-info')).replace(/\s+/g, ' ');
  log('设备信息: ' + devInfo.slice(0, 140));

  // 布局审计
  await page.click('.nav-item[data-page="overview"]');
  await page.waitForTimeout(700);
  const layout = await page.evaluate(() => {
    const c = document.getElementById('content');
    const issues = [];
    [...document.querySelectorAll('.page.active *')].forEach((el) => {
      const r = el.getBoundingClientRect();
      const cr = c.getBoundingClientRect();
      if (r.width > 0 && r.right > cr.right + 3) {
        issues.push(`超出右边界: <${el.tagName.toLowerCase()} class="${el.className}">`);
      }
    });
    [...document.querySelectorAll('.page.active *')].forEach((el) => {
      if (el.children.length === 0 && el.textContent.trim() && el.scrollHeight > el.clientHeight + 2 && el.clientHeight > 0) {
        issues.push(`高度裁剪: "${el.textContent.trim().slice(0, 16)}"`);
      }
    });
    return { overflow: c.scrollWidth > c.clientWidth + 2, issues: issues.slice(0, 6) };
  });
  log('布局: ' + JSON.stringify(layout));

  await page.screenshot({ path: path.join(root, 'shots', `plat-${scene}.png`), fullPage: true });
  log('JS 错误: ' + (errors.length ? errors.join(' | ') : '无'));
  await page.close();
}

fs.writeFileSync(path.join(root, 'plat-report.txt'), out.join('\n'), 'utf8');
await browser.close();
