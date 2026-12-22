import { parentPort } from 'node:worker_threads';

let pipe = null;
let ready = null;
let dir = '';

async function load(cacheDir) {
  const tf = await import('@huggingface/transformers');
  tf.env.cacheDir = cacheDir;
  tf.env.allowRemoteModels = true;
  tf.env.remoteHost = 'https://hf-mirror.com';
  tf.env.allowLocalModels = false;
  return tf.pipeline('translation', 'Xenova/opus-mt-en-zh', { dtype: 'q8' });
}

parentPort.on('message', async (msg) => {
  const { id, text, cacheDir } = msg || {};
  try {
    if (!pipe) {
      if (!ready || dir !== cacheDir) {
        dir = cacheDir;
        ready = load(cacheDir);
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
