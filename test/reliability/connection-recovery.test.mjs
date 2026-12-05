import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpConnectionRecovery } from '../../server/src/aria2/connection-recovery.js';

const MiB = 1024 * 1024;
const url = 'https://download.example.invalid/media.bin';
const active = {
  id: 'fixture', engine: 'aria2', kind: 'file', status: 'active', connections: 16, canReconnect: true,
  completedLength: 256 * MiB, totalLength: 512 * MiB, files: [{}],
};
const low = { ...active, connections: 4 };

function fixture() {
  const calls = [];
  let network = 'old-address';
  const download = { ...low, pieceLength: String(MiB), files: [{ uris: [{ uri: url, status: 'used' }] }] };
  const recovery = new HttpConnectionRecovery({
    getOption: async () => ({ split: '16', 'max-connection-per-server': '16', 'min-split-size': '1M' }),
    tellStatus: async () => download,
    changeUri: async (...args) => { calls.push(args); return [0, args[3].length]; },
  }, () => network);
  return { recovery, calls, download, switchNetwork: (address = 'new-address') => { network = address; } };
}

test('HTTP connection recovery backs off until a network change, then refills the same task', async () => {
  const { recovery, calls, switchNetwork } = fixture();
  await recovery.observe([active], 0);
  await recovery.observe([low], 1000);
  await recovery.observe([low], 5000);
  assert.equal(calls.length, 0);
  await recovery.observe([low], 6000);
  assert.deepEqual(calls, [[active.id, 1, [], Array(12).fill(url)]]);
  await recovery.observe([low], 8000);
  assert.equal(calls.length, 1);
  switchNetwork();
  await recovery.observe([low], 10000);
  assert.equal(calls.length, 2);
  await recovery.observe([active], 11000);
  await recovery.observe([low], 12000);
  assert.equal(calls.length, 2);
});

test('HTTP connection recovery waits for its next probe when the local IP stays the same', async () => {
  const { recovery, calls } = fixture();
  await recovery.observe([active], 0);
  await recovery.observe([low], 1000);
  await recovery.observe([low], 6000);
  await recovery.observe([low], 15999);
  assert.equal(calls.length, 1);
  await recovery.observe([low], 16000);
  await recovery.observe([low], 35999);
  assert.equal(calls.length, 2);
  await recovery.observe([low], 36000);
  assert.equal(calls.length, 3);
});

test('network changes probe the configured capacity even when a task was already degraded on first observation', async () => {
  const { recovery, calls, switchNetwork } = fixture();
  await recovery.observe([low], 0);
  await recovery.observe([low], 5000);
  assert.equal(calls.length, 0);
  switchNetwork();
  await recovery.observe([low], 10000);
  assert.deepEqual(calls, [[active.id, 1, [], Array(12).fill(url)]]);
});

test('manual reconnect bypasses the timer and returns the number of workers requested', async () => {
  const { recovery, calls, download } = fixture();
  await recovery.observe([low], 0);
  assert.equal(await recovery.reconnect(low.id, 1000), 12);
  assert.deepEqual(calls, [[active.id, 1, [], Array(12).fill(url)]]);
  download.connections = 16;
  assert.equal(await recovery.reconnect(low.id, 2000), 0);
  download.connections = 4;
  download.status = 'paused';
  assert.equal(await recovery.reconnect(low.id, 3000), 0);
  assert.equal(calls.length, 1);
});

test('an overlapping check preserves a new network change across a missing task snapshot', async () => {
  const { recovery, calls, switchNetwork } = fixture();
  const ready = Promise.withResolvers();
  const getOption = recovery.rpc.getOption;
  let optionReads = 0;
  recovery.rpc.getOption = async () => {
    if (++optionReads === 1) await ready.promise;
    return getOption();
  };
  await recovery.observe([low], 0);
  switchNetwork();
  const firstProbe = recovery.observe([low], 5000);
  await recovery.observe([], 7000);
  switchNetwork('third-address');
  await recovery.observe([low], 10000);
  assert.equal(optionReads, 1);
  const manual = recovery.reconnect(low.id, 10500);
  ready.resolve();
  await firstProbe;
  assert.equal(await manual, 12);
  assert.equal(calls.length, 1);
  await recovery.observe([low], 11000);
  assert.equal(calls.length, 2);
});

test('HTTP connection recovery leaves small tails, paused tasks, BT, FTP and mirror lists alone', async () => {
  for (const patch of [
    { completedLength: active.totalLength - 6 * MiB },
    { status: 'paused' },
    { bittorrent: {} },
    { files: [{ uris: [{ uri: 'ftp://download.example.invalid/file', status: 'used' }] }] },
    { files: [{ uris: [{ uri: url, status: 'used' }, { uri: 'https://old-mirror.example.invalid/file', status: 'used' }] }] },
  ]) {
    const { recovery, calls, download } = fixture();
    Object.assign(download, patch);
    await recovery.observe([active], 0);
    await recovery.observe([low], 1000);
    await recovery.observe([low], 6000);
    assert.deepEqual(calls, []);
  }
});
