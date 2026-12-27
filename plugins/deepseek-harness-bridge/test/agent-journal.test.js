import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AgentJournal } from '../src/agent-journal.js';
import { createTaskContext } from '../src/task-context.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-journal-')); const id = randomUUID();
  const journal = new AgentJournal(root, id, { lockWaitMs: 25 });
  await journal.initialize({ taskId: id, taskContext: createTaskContext({ assignment: 'Keep all constraints.', requestId: id }) });
  t.after(async () => { if (t.passed) await rm(root, { recursive: true, force: true }); });
  return { root, id, journal };
}

test('journal commits idempotent messages with operation identity and CAS instruction changes', async t => {
  const { journal, id } = await fixture(t);
  const first = await journal.accept('send', { requestId: 'message-1', text: 'NO_RETRAIN' });
  assert.equal(first.contextRevision, 2);
  assert.equal((await journal.accept('send', { requestId: 'message-1', text: 'NO_RETRAIN' })).messageId, first.messageId);
  await assert.rejects(journal.accept('followup', { requestId: 'message-1', text: 'NO_RETRAIN' }), { code: 'REQUEST_ID_CONFLICT' });
  await assert.rejects(journal.accept('send', { requestId: 'replace-stale', text: 'Changed', change: 'replace', targetMessageIds: [id], expectedContextRevision: 1 }), { code: 'CONTEXT_CONFLICT' });
  const second = await journal.accept('send', { requestId: 'replace-good', text: 'New rule', change: 'replace', targetMessageIds: [id], expectedContextRevision: 2 });
  assert.equal(second.contextRevision, 3);
  assert.equal((await journal.context()).entries[0].status, 'inactive');
  assert.equal((await journal.read()).pending.length, 2);
});

test('an old activity cannot expire context or overwrite a new activity during handoff', async t => {
  const { journal, id } = await fixture(t); await journal.startActivity(`${id}:2`);
  const before = await journal.read();
  await assert.rejects(journal.finishActivity({ number: 1, status: 'completed', cleanup: 'confirmed' }), { code: 'STALE_ACTIVITY' });
  assert.deepEqual(await journal.read(), before);
  await journal.startEpoch('current-epoch', 'current-session');
  assert.equal((await journal.read()).runtime.epoch, 'current-epoch');
});

test('agent events have independent durable cursors, full maximum messages and honest gaps', async t => {
  const { root, id, journal } = await fixture(t); await journal.startActivity(`${id}:1`); await journal.startEpoch('epoch-one', 'session-one');
  const page = await journal.events();
  await journal.workerMessage('epoch-one', { kind: 'question', text: '问'.repeat(8192) });
  const reopened = new AgentJournal(root, id);
  const a = await reopened.events(page.cursor); const b = await journal.events(page.cursor);
  assert.deepEqual(a.events, b.events); assert.equal(a.events[0].text.length, 8192);
  assert.equal((await journal.events(a.cursor)).events.length, 0);
  await assert.rejects(journal.events(Buffer.from(JSON.stringify({ v: 1, a: id, g: 'wrong', s: 0 })).toString('base64url')), { code: 'INVALID_CURSOR' });
  const head = await journal.read();
  await assert.rejects(journal.events(journal.cursor(head, head.eventSeq + 1)), { code: 'CURSOR_GAP' });
});

test('turn scope expires only after inclusion and persistent context survives worker summaries', async t => {
  const { journal, id } = await fixture(t);
  const included = await journal.accept('send', { requestId: 'turn-1', text: 'THIS_ACTIVITY_ONLY', scope: 'turn' });
  await journal.startActivity(`${id}:1`); await journal.startEpoch('one', 'session');
  await journal.included('one', { contextRevision: 2, instructionIds: [id, included.messageId], materialIds: [], inputSha256: 'a'.repeat(64) });
  const pending = await journal.accept('send', { requestId: 'turn-2', text: 'NOT_YET_INCLUDED', scope: 'turn' });
  await journal.finishEpoch('one', 'confirmed');
  await journal.finishActivity({ number: 1, status: 'completed', cleanup: 'confirmed' });
  const context = await journal.context();
  assert.equal(context.entries.find(item => item.id === included.messageId).status, 'inactive');
  assert.equal(context.entries.find(item => item.id === pending.messageId).status, 'active');
  assert.equal((await journal.read()).pending.length, 1);
});

test('journal preserves foreign locks and rejects stale runtime commands', async t => {
  const { journal, id } = await fixture(t);
  await journal.startActivity(`${id}:1`); await journal.startEpoch('new', 'session');
  await assert.rejects(journal.workerMessage('old', { kind: 'progress', text: 'cannot cross epoch' }), { code: 'STALE_EPOCH' });
  const path = join(journal.directory, 'transaction.lock'); const bytes = '{"nonce":"foreign"}'; await writeFile(path, bytes);
  await assert.rejects(journal.accept('send', { requestId: 'blocked', text: 'queue' }), { code: 'STATE_LOCKED' });
  assert.equal(await readFile(path, 'utf8'), bytes);
});

const filesystemError = code => Object.assign(new Error(`fixture ${code}`), { code });

test('journal open retries Windows sharing errors for a regular lock and then a retired lock', async t => {
  const { root, id, journal } = await fixture(t);
  const path = join(journal.directory, 'transaction.lock');
  await writeFile(path, 'previous owner');
  let opens = 0; let calls = 0; const waits = [];
  const contender = new AgentJournal(root, id, { lockWaitMs: 100, lockIO: {
    platform: 'win32', now: () => 0,
    openFile: async (target, flags, mode) => {
      assert.equal(target, path); assert.equal(flags, 'wx'); assert.equal(mode, 0o600);
      opens++;
      if (opens === 1) throw filesystemError('EPERM');
      if (opens === 2) throw filesystemError('EACCES');
      return open(target, flags, mode);
    },
    wait: async ms => {
      waits.push(ms);
      if (waits.length === 1) {
        assert.equal(await readFile(path, 'utf8'), 'previous owner');
        await unlink(path);
      }
    },
  } });
  await contender.transaction(async tx => { calls++; await tx.emit('acquired'); });
  assert.equal(opens, 3); assert.equal(calls, 1); assert.deepEqual(waits, [10, 10]);
  assert.equal((await journal.read()).eventSeq, 2);
  await assert.rejects(lstat(path), { code: 'ENOENT' });
});

test('journal open bounds Windows sharing retries independently of EEXIST and preserves the open error', async t => {
  const { root, id } = await fixture(t);
  for (const [platform, code, lockWaitMs, expected, opens = expected.length + 1] of [
    ['win32', 'EPERM', 5000, Array(8).fill(10)], ['win32', 'EACCES', 5000, Array(8).fill(10)],
    ['win32', 'EACCES', 13, [10, 3], 2], ['win32', 'EPERM', 0, []],
    ['win32', 'EEXIST', 85, [...Array(8).fill(10), 5]],
    ['win32', 'EBUSY', 5000, []], ['linux', 'EPERM', 5000, []], ['linux', 'EACCES', 5000, []],
  ]) {
    let elapsed = 0; let attempts = 0; let probes = 0; const waits = [];
    const failure = filesystemError(code);
    const journal = new AgentJournal(root, id, { lockWaitMs, lockIO: {
      platform, now: () => elapsed, wait: ms => { waits.push(ms); elapsed += ms; },
      openFile: async () => { attempts++; throw failure; },
      lstatFile: async () => { probes++; throw filesystemError('ENOENT'); },
    } });
    await assert.rejects(journal.transaction(() => assert.fail('lock required')),
      error => code === 'EEXIST' ? error.code === 'STATE_LOCKED' : error === failure);
    assert.deepEqual(waits, expected); assert.equal(attempts, opens);
    assert.equal(probes, code === 'EEXIST' ? 0 : expected.length);
  }
});

test('journal open fails closed on a directory, link, inconclusive probe or expired probe budget', async t => {
  const { root, id } = await fixture(t);
  let elapsed = 0;
  for (const lstatFile of [
    async () => ({ isFile: () => false, isSymbolicLink: () => false }),
    async () => ({ isFile: () => true, isSymbolicLink: () => true }),
    async () => { throw filesystemError('EPERM'); },
    async () => { elapsed += 10; throw filesystemError('ENOENT'); },
  ]) {
    let attempts = 0; const failure = filesystemError('EACCES');
    const journal = new AgentJournal(root, id, { lockWaitMs: 10, lockIO: {
      platform: 'win32', now: () => elapsed, lstatFile, wait: () => assert.fail('unsafe retry'),
      openFile: async () => { attempts++; throw failure; },
    } });
    await assert.rejects(journal.transaction(() => assert.fail('lock required')), error => error === failure);
    assert.equal(attempts, 1);
  }
});

test('journal cleanup retries Windows EPERM and EBUSY without replaying the transaction', async t => {
  const { root, id, journal } = await fixture(t);
  let attempts = 0; let calls = 0; const waits = [];
  const writer = new AgentJournal(root, id, { lockIO: {
    platform: 'win32', now: () => 0, wait: ms => waits.push(ms),
    lstatFile: () => assert.fail('no acquisition probe after a successful open'),
    unlinkFile: async path => {
      attempts++;
      if (attempts === 1) throw filesystemError('EPERM');
      if (attempts === 2) throw filesystemError('EBUSY');
      await unlink(path);
    },
  } });
  await writer.transaction(async tx => { calls++; await tx.emit('committed'); });
  assert.equal(attempts, 3); assert.deepEqual(waits, [10, 20]); assert.equal(calls, 1);
  assert.equal((await journal.read()).eventSeq, 2);
  await assert.rejects(lstat(join(journal.directory, 'transaction.lock')), { code: 'ENOENT' });
});

for (const change of ['nonce', 'inode', 'disappearance']) {
  test(`journal cleanup stops during backoff on ${change === 'disappearance' ? 'lock disappearance' : 'a different ' + change}`, async t => {
    const { root, id, journal } = await fixture(t);
    if (change === 'inode' && !(await lstat(root, { bigint: true })).ino) return t.skip('No file IDs on this filesystem');
    const path = join(journal.directory, 'transaction.lock');
    let attempts = 0; let replacement; let inode; const waits = [];
    const writer = new AgentJournal(root, id, { lockIO: {
      platform: 'win32', now: () => 0,
      wait: async ms => {
        waits.push(ms);
        if (change === 'disappearance') return unlink(path);
        const bytes = await readFile(path, 'utf8');
        if (change === 'nonce') {
          replacement = JSON.stringify({ ...JSON.parse(bytes), nonce: randomUUID() });
          await writeFile(path, replacement);
        } else {
          const original = await lstat(path, { bigint: true });
          replacement = bytes;
          await writeFile(path + '.tmp', replacement, { flag: 'wx', mode: 0o600 });
          await rename(path + '.tmp', path);
          inode = (await lstat(path, { bigint: true })).ino;
          assert.notEqual(inode, original.ino);
        }
      },
      unlinkFile: async target => {
        if (++attempts === 1) throw filesystemError('EBUSY');
        await unlink(target);
      },
    } });
    await assert.rejects(writer.transaction(() => {}), { code: change === 'disappearance' ? 'ENOENT' : 'RECOVERY_REQUIRED' });
    assert.equal(attempts, 1); assert.deepEqual(waits, [10]);
    if (change !== 'disappearance') assert.equal(await readFile(path, 'utf8'), replacement);
    if (change === 'inode') assert.equal((await lstat(path, { bigint: true })).ino, inode);
  });
}
