import { parentPort } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

let pipe = null;
let ready = null;
let key = '';

async function load(entry, modelDir) {
  // 组件装在家目录，只能按文件路径动态 import；它内部的 onnxruntime 等裸模块
  // 会从同级的 node_modules 解析，所以整个目录要一起带过来。
  const tf = await import(pathToFileURL(entry).href);
  tf.env.cacheDir = modelDir;
  tf.env.localModelPath = modelDir;
  tf.env.allowRemoteModels = false; // 全离线：组件里已经带着模型
  tf.env.allowLocalModels = true;
  return tf.pipeline('translation', 'Xenova/opus-mt-en-zh', { dtype: 'q8' });
}

parentPort.on('message', async (msg) => {
  const { id, text, entry, modelDir } = msg || {};
  try {
    const k = entry + '|' + modelDir;
    if (!pipe) {
      if (!ready || key !== k) {
        key = k;
        ready = load(entry, modelDir);
      }
      pipe = await ready;
    }
    const out = await pipe(String(text || ''), { max_new_tokens: 256 });
    const piece = Array.isArray(out) ? (out[0] && out[0].translation_text) : (out && out.translation_text);
    parentPort.postMessage({ id, zh: piece ? String(piece).trim() : null });
  } catch (err) {
    parentPort.postMessage({ id, error: String((err && err.message) || err) });
  }
});
