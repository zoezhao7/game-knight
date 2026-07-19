#!/usr/bin/env node
/**
 * 静态质量检测 —— 构建产物 / 资源引用 / 预制体注册表 / 文档完整性 / 源码卫生。
 * 与 runtime-smoke.mjs（运行时冒烟）共同构成 QA 流水线：
 *   npm run qa        → 类型检查 + 本脚本
 *   npm run qa:runtime → 真实浏览器冒烟（需先 build）
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const KB = (b) => (b / 1024).toFixed(0) + ' KB';

/* ---------- 1. 构建产物完整性 ---------- */
console.log('\n■ 构建产物');
const distDir = join(root, 'dist');
const indexHtml = join(distDir, 'index.html');
check('dist/index.html 存在', existsSync(indexHtml), '（先运行 npm run build）');

if (existsSync(indexHtml)) {
  const html = readFileSync(indexHtml, 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((p) => p.startsWith('./') || p.startsWith('/'));
  let missing = 0;
  let totalSize = 0;
  let largestJs = { name: '', size: 0 };
  for (const ref of refs) {
    const p = join(distDir, ref.replace(/^\.\//, '').replace(/^\//, ''));
    if (!existsSync(p)) { missing++; console.log(`   缺失：${ref}`); continue; }
    const size = statSync(p).size;
    totalSize += size;
    if (ref.endsWith('.js') && size > largestJs.size) largestJs = { name: ref, size };
  }
  check('HTML 引用的资源全部存在', missing === 0, `${refs.length} 个引用`);
  check('主 JS 包体预算（≤1.6 MB）', largestJs.size <= 1.6 * 1024 * 1024, `${largestJs.name} = ${KB(largestJs.size)}`);
  check('总体积预算（≤4 MB）', totalSize <= 4 * 1024 * 1024, `共 ${KB(totalSize)}`);
}

/* ---------- 2. 资源素材 ---------- */
console.log('\n■ 资源素材（public/assets）');
const assetsDir = join(root, 'public', 'assets');
const assetFiles = existsSync(assetsDir) ? readdirSync(assetsDir) : [];
check('角色草稿素材已归档', assetFiles.includes('character-draft.png'), assetFiles.join(', ') || '空目录');

/* ---------- 3. 预制体注册表 ---------- */
console.log('\n■ 预制体注册表');
const prefabSrc = readFileSync(join(root, 'src', 'world', 'prefabs.ts'), 'utf8');
const expectedPrefabs = ['pine', 'broadleaf', 'mushroom', 'flower', 'grass', 'rock'];
const missingPrefabs = expectedPrefabs.filter((p) => !prefabSrc.includes(`${p}:`));
check('6 类植被/岩石预制体全部注册', missingPrefabs.length === 0, missingPrefabs.join(',') || '齐全');

/* ---------- 4. 文档完整性 ---------- */
console.log('\n■ 文档');
const requiredDocs = [
  'README.md',
  'docs/角色设计.md',
  'docs/玩法目标.md',
  'docs/已知渲染故障.md',
  'docs/性能指标.md'
];
for (const d of requiredDocs) {
  check(d, existsSync(join(root, d)));
}
const shotsDir = join(root, 'docs', 'screenshots');
const shots = existsSync(shotsDir) ? readdirSync(shotsDir).filter((f) => f.endsWith('.png')) : [];
check('截图素材 ≥3 张', shots.length >= 3, shots.join(', '));

/* ---------- 5. 源码卫生 ---------- */
console.log('\n■ 源码卫生');
function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}
const srcFiles = walk(join(root, 'src'));
let todoHits = [];
for (const f of srcFiles) {
  const text = readFileSync(f, 'utf8');
  const lines = text.split('\n');
  lines.forEach((l, i) => {
    if (/TODO|FIXME|HACK/.test(l)) todoHits.push(`${f.replace(root + '/', '')}:${i + 1}`);
  });
}
check('无遗留 TODO/FIXME', todoHits.length === 0, todoHits.slice(0, 3).join(', ') || '干净');
check('源码文件数 ≥15', srcFiles.length >= 15, `${srcFiles.length} 个 .ts`);

/* ---------- 汇总 ---------- */
console.log(`\n静态质量检测：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
