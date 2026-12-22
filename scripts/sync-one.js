// 开发用：只同步指定的几个包，验证图标/详情是否正常
// 用法：node scripts/sync-one.js org.mozilla.firefox org.videolan.VLC

const path = require('node:path');
const os = require('node:os');
const { Catalog } = require('../src/main/catalog');

const ids = process.argv.slice(2);
if (!ids.length) {
  console.error('用法: node scripts/sync-one.js <app-id> [app-id...]');
  process.exit(1);
}

const base =
  process.platform === 'win32'
    ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const dir = path.join(base, 'AppDock', 'flathub');

const catalog = new Catalog(dir).load();

Promise.all(ids.map((id) => catalog.syncOne(id).catch((e) => ({ id, error: e.message }))))
  .then((rows) => {
    catalog.save();
    for (const r of rows) {
      if (r.error) console.log(`✗ ${r.id}  ${r.error}`);
      else console.log(`✓ ${r.id}  ${r.name}  icon=${r.icon}  cats=${r.cats.join(',')}`);
    }
    console.log('本地已缓存:', catalog.status().synced);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
