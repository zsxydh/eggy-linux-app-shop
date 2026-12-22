import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, '..', 'src', 'data', 'apps.json');
const data = JSON.parse(fs.readFileSync(file, 'utf8'));

const problems = [];
const manual = [];
const ids = new Set();

for (const app of data.apps) {
  if (!app.id) problems.push(`缺少 id：${app.name || '未命名'}`);
  if (ids.has(app.id)) problems.push(`id 重复：${app.id}`);
  ids.add(app.id);

  for (const key of ['name', 'cn', 'desc', 'long', 'license', 'homepage']) {
    if (!app[key]) problems.push(`${app.id} 缺少字段 ${key}`);
  }
  if (!Array.isArray(app.cats) || app.cats.length === 0) problems.push(`${app.id} 缺少分类`);
  if (!Array.isArray(app.tags) || app.tags.length === 0) problems.push(`${app.id} 缺少标签`);

  const i = app.install || {};
  if (!i.flatpak && !i.apt && !i.snap && !i.appimage) {
    if (!app.homepage) problems.push(`${app.id} 既没有安装方式也没有官网`);
    else manual.push(app.id);
  }
}

for (const cat of data.categories || []) {
  if (!data.apps.some((a) => a.cats.includes(cat.id))) problems.push(`分类 ${cat.id} 是空的`);
}

console.log(`共 ${data.apps.length} 个应用，${(data.categories || []).length} 个分类`);
if (manual.length) console.log(`其中 ${manual.length} 个只能走官网下载：${manual.join(', ')}`);

/* 在线校验 Flathub 上的包名是否存在（加 --online 才会跑） */
if (process.argv.includes('--online')) {
  const targets = data.apps.filter((a) => a.install && a.install.flatpak);
  console.log(`\n核对 ${targets.length} 个 Flatpak 包名…\n`);
  let missing = 0;
  for (const app of targets) {
    const id = app.install.flatpak;
    const url = `https://flathub.org/api/v2/appstream/${id}`;
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.ok) {
        console.log(`✓ ${id}`);
      } else {
        missing += 1;
        console.log(`✗ ${id}  (${app.name}) → HTTP ${res.status}`);
      }
    } catch (err) {
      console.log(`? ${id}  网络不可达：${err.message}`);
    }
  }
  if (missing) console.log(`\n有 ${missing} 个包名可能不对，逐条核对一下。`);
}

if (problems.length) {
  console.log('\n发现问题：');
  for (const p of problems) console.log(` - ${p}`);
  process.exitCode = 1;
} else {
  console.log('数据结构校验通过。');
}
