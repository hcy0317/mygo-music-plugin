import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn } from './netease-fixture.js';

// Exercise the shipped module, not an alternate implementation, and catch host calls during startup.
test('发行单文件可延迟启动，页面无网络写入，音质只在设置里变更', async t => {
  const previousHost = globalThis.host;
  const previousFetch = globalThis.fetch;
  let ready = false;
  let network = 0;
  const values = new Map();
  const settings = {};
  const storage = { get:key=>values.get(key), set:(key,value)=>values.set(key,value), remove:key=>values.delete(key) };
  globalThis.host = { get storage(){ assert.ok(ready,'module startup must not enter host storage'); return storage; }, setting:key=>settings[key]??'', player:{version:1,snapshot:async()=>{throw new Error('a page cannot control playback');},apply:async()=>{throw new Error('a page cannot control playback');}} };
  globalThis.fetch = async()=>{network++;throw new Error('Unexpected network request');};
  t.after(()=>{globalThis.host=previousHost;globalThis.fetch=previousFetch;});
  const plugin = await import('../index.js?test='+Date.now());
  ready = true;
  for (const method of ['createPlaylist', 'renamePlaylist', 'deletePlaylist']) {
    assert.equal(typeof plugin[method], 'function', method);
  }
  assert.equal(plugin.cacheQuality({quality:'high'}),'ne163-exhigh');
  assert.equal('integration' in plugin,false);
  const together = await plugin.browse({page:'together'});
  assert.ok(together.panel,'the room page carries a native panel');
  const join = together.panel.actions.find(action => action.id === 'together.join');
  assert.ok(join?.fields.some(field => field.key === 'invitation') && !join.prompt, 'the invitation input is directly available');
  assert.equal(JSON.stringify(together).includes('"quality"'),false);
  await plugin.browse({page:'together'});
  // The host writes settings.json first, then calls setSetting; the old key goes.
  values.set('quality.level','sky');
  settings.qualityLevel='jymaster';
  await plugin.setSetting({key:'qualityLevel',value:'jymaster'});
  assert.equal(plugin.cacheQuality({quality:'high'}),'ne163-jymaster');
  assert.equal(values.has('quality.level'),false);
  await assert.rejects(plugin.action({id:'quality.select',values:{level:'sky'}}),{code:'unsupported'});
  assert.equal(network,0);
});

test('发行包透传单次降级和解码能力，错误码与 JSON 详情可由宿主读取', async t => {
  const { requests, storage } = await fixture(t, (_, { level }) => ({
    code: 200, data: [{ id: 42, code: 200, url: 'https://m8.music.126.net/song',
      ...(level === 'vivid' ? { level, type: 'av3a' } : { level: 'exhigh', type: 'mp3', br: 320000, sr: 44100 }),
    }],
  }), signedIn);
  globalThis.host.setting = key => key === 'qualityFallback' ? 'confirm' : '';
  const plugin = await import('../index.js?quality-confirm');
  const params = { id: '42', quality: 'ne163-jymaster' };
  await assert.rejects(plugin.stream(params), error => {
    assert.equal(error.code, 'downgrade_confirm');
    assert.equal(JSON.parse(error.message).actualProfile, 'ne163-exhigh');
    return true;
  });
  const stream = await plugin.stream({ ...params, allowDowngrade: true });
  assert.equal(stream.quality, 'ne163-exhigh');
  await assert.rejects(plugin.stream(params), { code: 'downgrade_confirm' });
  const fallback = await plugin.stream({ ...params, quality: 'ne163-vivid', supportsAv3a: false, allowDowngrade: true });
  assert.equal(fallback.requestedLevel, 'vivid');
  assert.equal(fallback.codec, 'mp3');
  assert.deepEqual(requests.map(r => r.params.level), ['jymaster', 'jymaster', 'jymaster', 'vivid', 'lossless']);
  assert.equal(storage.has('qualityFallback'), false);
});
