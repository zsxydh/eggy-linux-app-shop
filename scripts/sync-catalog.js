// 开发用：命令行预同步 Flathub 目录，方便离线调试和截图
// 用法：node scripts/sync-catalog.js 48

const path = require('node:path');
const os = require('node:os');
const { Catalog } = require('../src/main/catalog');

const limit = Number(process.argv[2] || 0);
const base =
  process.platform === 'win32'
    ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const dir = path.join(base, 'AppDock', 'flathub');

console.log('缓存目录:', dir);

const catalog = new Catalog(dir).load();

catalog
  .sync({
    limit: limit || undefined,
    onProgress: (p) => {
      if (p.phase === 'apps') {
        process.stdout.write(`\r${p.done}/${p.total}  ${(p.current || '').padEnd(40)}`);
      } else if (p.message) {
        process.stdout.write(`\n${p.message}\n`);
      }
    }
  })
  .then((res) => {
    console.log('\n结果:', res);
    console.log('本地已缓存:', catalog.status());
  })
  .catch((err) => {
    console.error('失败:', err);
    process.exit(1);
  });
