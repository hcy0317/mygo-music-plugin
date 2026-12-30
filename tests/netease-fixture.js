import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';

// Fake the HTTP and host boundary; production requests never reach the network.
export async function fixture(t, respond, stored = {}) {
  const savedHost = globalThis.host;
  const savedFetch = globalThis.fetch;
  const storage = new Map(Object.entries(stored));
  const requests = [];
  globalThis.host = {
    storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value), remove: key => storage.delete(key) },
    setting: () => '',
    crypto: {
      md5: text => createHash('md5').update(text).digest('hex'),
      aesEcbEncrypt: (key, text) => { const cipher = createCipheriv('aes-128-ecb', Buffer.from(key), null); return Buffer.concat([cipher.update(text), cipher.final()]).toString('hex'); },
    },
    signInPrompt: () => {},
  };
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(url);
    let path = target.pathname;
    let params = Object.fromEntries(target.searchParams);
    if (String(init.body || '').startsWith('params=')) {
      const cipher = new URLSearchParams(init.body).get('params');
      const decipher = createDecipheriv('aes-128-ecb', Buffer.from('e82ckenh8dichen8'), null);
      const clear = Buffer.concat([decipher.update(Buffer.from(cipher, 'hex')), decipher.final()]).toString();
      const parts = clear.split('-36cd479b6b5-');
      path = parts[0];
      params = JSON.parse(parts[1]);
    }
    requests.push({ path, params, hostname: target.hostname, headers: init.headers });
    const body = await respond(path, params);
    if (!body) throw new Error('Unexpected HTTP request: ' + path);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.host = savedHost; globalThis.fetch = savedFetch; });
  const base = await import('../src/base.js?fixture=' + Date.now() + Math.random());
  return { base, storage, requests };
}

export const signedIn = { session: { cookies: { MUSIC_U: 'synthetic-test-session' }, profile: { id: '7', name: 'Test Listener' } } };
export const song = id => ({ id: Number(id), name: 'Track ' + id, ar: [{ id: 2, name: 'Artist' }], al: { id: 3, name: 'Album' }, dt: 180000 });
