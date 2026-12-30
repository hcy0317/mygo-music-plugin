import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const manifest = JSON.parse(await readFile(new URL('../plugin.json', import.meta.url), 'utf8'));

test('插件清单、npm 包与发行脚本标识相同版本', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const bundle = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  assert.equal(manifest.version, pkg.version);
  assert.ok(bundle.includes(`// MyGo NetEase Enhanced ${manifest.version}\n`));
});

// Quality is a setting with a value per choice, not a page of raw level codes.
test('音质在设置里以选择项呈现，侧栏不再有音质页', () => {
  const level = manifest.settings.find(setting => setting.key === 'qualityLevel');
  assert.ok(level);
  assert.equal(level.default, 'native');
  assert.equal(level.legacyStorage, 'quality.level');
  assert.equal(level.options.length, 11);
  assert.ok(level.options.some(option => option.value === 'jymaster' && option.label.includes('超清母带')));
  assert.ok(level.options.some(option => option.value === 'sky' && option.label.includes('沉浸环绕')));
  for (const option of level.options) assert.notEqual(option.value, option.label, 'an option shows its label, never its raw code');
  const fallback = manifest.settings.find(setting => setting.key === 'qualityFallback');
  assert.deepEqual(fallback.options.map(option => option.value), ['cascade', 'confirm', 'allow', 'reject']);
  assert.equal(fallback.default, 'cascade');
  assert.equal(manifest.navigation.some(item => item.page === 'quality'), false);
});

// Together lives beside the player's lyrics and queue, not in the sidebar; the
// old standalone Heart page is no longer a navigation entry.
test('一起听在播放器底栏，侧栏不再有独立心动页', () => {
  assert.equal(manifest.navigation.some(item => item.page === 'heart'), false);
  const together = manifest.navigation.find(item => item.page === 'together');
  assert.ok(together);
  assert.equal(together.place, 'player');
  assert.equal(together.icon, 'together');
});
