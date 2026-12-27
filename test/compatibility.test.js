// dsh-app-boot's compatibility gate reads engines.dsh (which wins over peers) or
// every @deepseek-ai/dsh* peer. Both must cover the RC line the DSH next channel
// ships, or an otherwise working plugin is rejected on install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('DSH and package installers both see explicit prerelease ranges for each supported line', () => {
  // DSH includes prereleases, whereas package managers usually require an
  // explicit comparator for each RC base. Exclude even the next line's RCs.
  assert.deepEqual(pkg.engines.dsh.split(' || '), [
    '>=0.2.1-rc.4 <0.3.0-0',
    '>=0.3.0-rc.5 <0.4.0-0',
    '>=0.4.0-rc.1 <0.5.0-0',
  ]);
  for (const [name, range] of Object.entries(pkg.peerDependencies)) {
    if (name.startsWith('@deepseek-ai/dsh')) {
      assert.equal(range, pkg.engines.dsh, 'peer range for ' + name + ' must match engines.dsh');
    }
  }
});
