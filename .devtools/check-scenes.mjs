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

for (const scene of ['fail', 'ok']) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.addInitScript({ content: mockSrc });
  await page.goto(baseUrl + '#' + scene);
  await page.waitForTimeout(2200);

  const txt = async (sel) => (await page.locator(sel).first().textContent() || '').trim();
  log(`\n########## 场景: ${scene} ##########`);
  log('健康分: ' + await txt('#score-num') + ' | 等级: ' + await txt('#score-grade'));
  log('现象: ' + await txt('#c-phenomenon'));
  log('归因: ' + await txt('#c-attribution'));
  log('建议: ' + await txt('#c-advice'));
  log('解释: ' + await txt('#hero-explain'));
  log('层级: ' + JSON.stringify(await page.$$eval('#layers .layer', els => els.map(e => e.dataset.layer + ':' + e.className.replace('layer ', '') + '/' + e.querySelector('.layer-val').textContent))));
  log('待办数: ' + await page.locator('#todo-list .todo').count());
  log('待办: ' + JSON.stringify(await page.$$eval('#todo-list .todo-title', e => e.map(x => x.textContent.trim()))));
  // 空状态文案
  const emptyText = await page.locator('#todo-list .empty').count() ? await txt('#todo-list .empty') : '(非空状态)';
  log('空态文案: ' + emptyText);
  // 圆环颜色
  log('圆环: ' + await page.getAttribute('#ring-bar', 'style'));
  log('等级样式: ' + await page.getAttribute('#score-grade', 'class'));

  await page.screenshot({ path: path.join(root, 'shots', `scene-${scene}.png`), fullPage: true });

  // 网络页在 skipped 状态下的表现
  await page.click('.nav-item[data-page="network"]');
  await page.waitForTimeout(700);
  log('网络页层数: ' + await page.locator('#layer-details .layer-detail').count());
  const reasons = await page.$$eval('#layer-details .ld-reason', e => e.map(x => x.textContent.trim().slice(0, 30)));
  log('网络页理由: ' + JSON.stringify(reasons));
  // 展开一个 skipped 层，看空数据处理
  await page.locator('#layer-details .layer-detail[data-layer="L4"] .ld-head').click();
  await page.waitForTimeout(400);
  const bodyText = await page.locator('#layer-details .layer-detail[data-layer="L4"] .ld-body').textContent();
  log('L4 展开内容: ' + (bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 90));
  await page.screenshot({ path: path.join(root, 'shots', `scene-${scene}-net.png`), fullPage: true });

  log('JS 错误: ' + (errors.length ? errors.join(' | ') : '无'));
  await page.close();
}

fs.writeFileSync(path.join(root, 'scene-report.txt'), out.join('\n'), 'utf8');
await browser.close();
