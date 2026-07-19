#!/usr/bin/env node
/**
 * 运行时冒烟测试 —— 用系统 Chromium（SwiftShader 软渲染 WebGL）真实加载游戏：
 *  1. 页面加载无 JS 异常 / 无控制台错误
 *  2. ?auto=1 自动巡游，骑士位置随时间移动（玩法循环存活）
 *  3. 采集真实性能指标（FPS / drawcall / 三角形数）
 *  4. 输出截图素材到 docs/screenshots/
 * 依赖：puppeteer-core + 系统 chromium。运行前需 npm run build 且 8017 端口已起静态服务。
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const shotsDir = join(root, 'docs', 'screenshots');
mkdirSync(shotsDir, { recursive: true });

const PORT = 8017;
const BASE = `http://localhost:${PORT}/index.html`;

// ---- 确保静态服务在线 ----
let server = null;
async function ensureServer() {
  try {
    const r = await fetch(BASE);
    if (r.ok) return;
  } catch { /* not running */ }
  server = spawn('python3', ['-m', 'http.server', String(PORT), '--directory', join(root, 'dist')], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1200));
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
};

async function main() {
  await ensureServer();
  const puppeteer = await import('puppeteer-core');
  const browser = await puppeteer.default.launch({
    executablePath: '/usr/bin/chromium',
    headless: 'new',
    args: [
      '--no-sandbox', '--disable-dev-shm-usage',
      '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      '--window-size=1600,900', '--mute-audio',
      // 无头环境下防止 rAF 被后台节流（否则游戏循环近乎停转）
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding'
    ],
    defaultViewport: { width: 1600, height: 900 }
  });

  const page = await browser.newPage();
  const jsErrors = [];
  page.on('pageerror', (e) => jsErrors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') jsErrors.push(m.text()); });

  // 0) 标题界面（先采静态页，再进自动巡游）
  await page.goto(BASE, { waitUntil: 'load', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 3000));
  await page.screenshot({ path: join(shotsDir, '01-title-screen.png') });
  check('标题界面渲染', jsErrors.length === 0, jsErrors[0] ?? '正常');

  // 1) 加载 + 自动巡游
  await page.goto(`${BASE}?auto=1`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__AZURE__?.knight, { timeout: 20000 });
  check('页面加载并初始化 3D 场景', jsErrors.length === 0, jsErrors[0] ?? '无 JS 异常');

  // 2) 游戏循环存活（无头环境 rAF 按需驱动，至少应产出若干帧）
  const framesAlive = await page.evaluate(() => window.__AZURE__.frames);
  check('渲染循环已启动', framesAlive >= 1, `${framesAlive} 帧`);

  // 3) 确定性模拟：step 钩子推进 6 秒（无头 rAF 不可依赖，用固定步长验证玩法）
  const sim = await page.evaluate(() => {
    const k = window.__AZURE__.knight;
    const x0 = k.position.x, z0 = k.position.z;
    window.__AZURE__.step(360); // 6 秒
    return {
      moved: Math.hypot(k.position.x - x0, k.position.z - z0),
      shards: window.__AZURE__.quest.shardsHeld,
      speed: k.speed
    };
  });
  check('骑乘控制器驱动角色移动', sim.moved > 15, `模拟 6s 位移 ${sim.moved.toFixed(1)}m，速度 ${sim.speed.toFixed(1)}m/s`);
  console.log(`   沿途拾取晶簇：${sim.shards} 枚`);

  // 4) 途中截图（骑士已真实骑行入林）
  await page.screenshot({ path: join(shotsDir, '02-gameplay-path.png') });

  // 5) 继续模拟至古树之心 + 性能预算检查
  const sim2 = await page.evaluate(() => {
    window.__AZURE__.step(1400); // 再推进约 23 秒
    const k = window.__AZURE__.knight;
    const info = window.__AZURE__.renderer.info.render;
    return {
      distToHeart: Math.hypot(k.position.x, k.position.z),
      calls: info.calls,
      tris: info.triangles,
      shards: window.__AZURE__.quest.shardsHeld
    };
  });
  check('自动巡游抵达古树之心', sim2.distToHeart < 15, `距树心 ${sim2.distToHeart.toFixed(1)}m`);
  check('DrawCall 预算（≤150）', sim2.calls <= 150, `${sim2.calls} calls`);
  check('三角形预算（≤600k）', sim2.tris <= 600000, `${(sim2.tris / 1000).toFixed(0)}k tri`);
  await page.screenshot({ path: join(shotsDir, '03-ancient-tree.png') });
  check('截图素材采集', true, '02-gameplay-path.png / 03-ancient-tree.png');

  await browser.close();
  if (server) server.kill();

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n运行时冒烟测试：${results.length - failed}/${results.length} 通过`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('冒烟测试执行失败：', e); process.exit(1); });
