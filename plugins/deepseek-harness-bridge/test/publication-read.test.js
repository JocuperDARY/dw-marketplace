import test from 'node:test';
import assert from 'node:assert/strict';
import { readPublished, readPublishedSync } from '../src/publication-read.js';

for (const [name, read] of [['async', readPublished], ['sync', readPublishedSync]]) {
  test(`${name} mutable-pointer read survives a transient Windows miss and reruns validation`, async () => {
    let attempts = 0; const waits = [];
    const failures = ['ENOENT', 'EPERM', 'EBUSY'];
    const result = await read(() => {
      const code = failures[attempts++];
      if (code) throw Object.assign(new Error('sharing failure'), { code });
      return { revision: 2 };
    },
      { platform: 'win32', wait: value => { waits.push(value); } });
    assert.deepEqual(result, { revision: 2 }); assert.equal(attempts, 4); assert.deepEqual(waits, [5, 10, 20]);
  });
  test(`${name} missing, malformed, unsafe and non-Windows paths fail without repair`, async () => {
    for (const [platform, code, expectedAttempts] of [
      ['win32', 'ENOENT', 4], ['win32', 'EPERM', 4], ['win32', 'EBUSY', 4],
      ['win32', 'INVALID_STATE', 1], ['win32', 'EACCES', 1], ['win32', undefined, 1],
      ['linux', 'ENOENT', 1], ['linux', 'EPERM', 1], ['linux', 'EBUSY', 1],
    ]) {
      let attempts = 0; const waits = []; const original = Object.assign(new Error('preserved failure'), { code });
      await assert.rejects(async () => read(() => { attempts++; throw original; },
        { platform, wait: ms => waits.push(ms) }), error => error === original);
      assert.equal(attempts, expectedAttempts);
      assert.deepEqual(waits, expectedAttempts === 4 ? [5, 10, 20] : []);
    }
  });
}
