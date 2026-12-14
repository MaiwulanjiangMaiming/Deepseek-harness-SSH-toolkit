// The plugin manager resolves the icon and display metadata from the package
// manifest/exports without activating the plugin. Keep the files and exports in
// sync with what the UI reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const packageUrl = new URL('../package.json', import.meta.url);
const pkg = JSON.parse(readFileSync(packageUrl, 'utf8'));

test('plugin icon and locale metadata are exported and packaged', () => {
  assert.equal(pkg.exports['./icon'], './icon.svg');
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.ok(pkg.files.includes('icon.svg'));
  assert.ok(pkg.files.includes('locale/*.json'));
  assert.ok(existsSync(new URL('../icon.svg', import.meta.url)), 'icon.svg must exist');
  for (const lang of ['en', 'zh']) {
    const meta = JSON.parse(readFileSync(new URL(`../locale/${lang}.json`, import.meta.url), 'utf8')).meta;
    assert.ok(meta.title && meta.description, `${lang} locale needs meta.title and meta.description`);
    assert.equal(meta.detail, undefined, 'no detail image is shipped');
  }
  const svg = readFileSync(new URL('../icon.svg', import.meta.url), 'utf8');
  assert.match(svg, /viewBox="0 0 36 36"/);
  assert.doesNotMatch(svg, /<script|<style|<animate|<text|<foreignObject/i);
});
