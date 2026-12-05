import { networkInterfaces } from 'node:os';

const LOSS_GRACE_MS = 5000;
const NETWORK_POLL_MS = 5000;
const MAX_BACKOFF_MS = 120000;
const HTTP = /^https?:\/\//i;

function networkSignature() {
  return Object.entries(networkInterfaces())
    .flatMap(([name, addresses]) => (addresses || []).filter(address => !address.internal)
      .map(address => name + ':' + address.family + ':' + (address.cidr || address.address)))
    .sort().join('|');
}

function splitBytes(value) {
  const match = /^(\d+)([KM]?)$/i.exec(value || '');
  if (!match) return NaN;
  return Number(match[1]) * ({ K: 1024, M: 1048576 }[match[2].toUpperCase()] || 1);
}

export function reconnectSource(task) {
  if (task.status !== 'active' || task.bittorrent || task.infoHash || task.files?.length !== 1 ||
      !(Number(task.completedLength) > 0 && Number(task.completedLength) < Number(task.totalLength))) return;
  const sources = task.files[0].uris || [];
  const url = sources[0]?.uri;
  // The used URI list includes old mirrors. Only replenish tasks with a single source URL.
  if (HTTP.test(url) && sources.every(source => source.uri === url)) return url;
}

export class HttpConnectionRecovery {
  constructor(rpc, readNetwork = networkSignature) {
    this.rpc = rpc;
    this.readNetwork = readNetwork;
    this.tasks = new Map();
    this.network = undefined;
    this.nextNetworkPoll = 0;
  }

  stateFor(id) {
    let state = this.tasks.get(id);
    if (!state) {
      state = { peak: 0, nextAttempt: 0, backoff: LOSS_GRACE_MS, pending: null, networkRefreshPending: false };
      this.tasks.set(id, state);
    }
    return state;
  }

  startRefill(id, state, peak) {
    state.pending = this.refill(id, peak).finally(() => { state.pending = null; });
    return state.pending;
  }

  reconnect(id, now = performance.now()) {
    const state = this.stateFor(id);
    if (state.pending) return state.pending;
    state.nextAttempt = now + state.backoff;
    return this.startRefill(id, state, Infinity);
  }

  async observe(tasks, now = performance.now()) {
    let networkChanged = false;
    if (now >= this.nextNetworkPoll) {
      this.nextNetworkPoll = now + NETWORK_POLL_MS;
      try {
        const network = this.readNetwork();
        networkChanged = this.network !== undefined && this.network !== network;
        this.network = network;
      } catch { /* Engine retries are still available without a network fingerprint. */ }
    }

    const active = new Set();
    const attempts = [];
    for (const task of tasks) {
      if (!task.canReconnect) continue;
      active.add(task.id);
      const state = this.stateFor(task.id);
      state.peak = Math.max(state.peak, task.connections);
      if (networkChanged) state.networkRefreshPending = true;
      if (state.pending) continue;
      const networkRefresh = state.networkRefreshPending;
      if (!networkRefresh && task.connections >= state.peak) {
        state.nextAttempt = 0;
        state.backoff = LOSS_GRACE_MS;
        continue;
      }
      if ((!networkRefresh && state.peak < 2) || task.totalLength - task.completedLength < Math.max(2, state.peak) * 2 * 1024) continue;
      if (networkRefresh) {
        state.nextAttempt = now;
        state.backoff = LOSS_GRACE_MS;
      } else if (!state.nextAttempt) {
        state.nextAttempt = now + LOSS_GRACE_MS;
      }
      if (now < state.nextAttempt) continue;
      state.networkRefreshPending = false;
      state.backoff = Math.min(MAX_BACKOFF_MS, state.backoff * 2);
      state.nextAttempt = now + state.backoff;
      attempts.push(this.startRefill(task.id, state, networkRefresh ? Infinity : state.peak).catch(() => {}));
    }
    for (const [id, state] of this.tasks) {
      if (!active.has(id) && !state.pending) this.tasks.delete(id);
    }
    await Promise.all(attempts);
  }

  async refill(id, peak) {
    const options = await this.rpc.getOption(id);
    const task = await this.rpc.tellStatus(id, [
      'status', 'connections', 'totalLength', 'completedLength', 'pieceLength', 'files', 'bittorrent', 'infoHash',
    ]);
    const url = reconnectSource(task);
    if (!url || options['dry-run'] === 'true') return 0;
    const pieceSize = Math.max(Number(task.pieceLength), splitBytes(options['min-split-size']));
    // aria2 needs enough data for pieces to be split. Avoid refreshing small tails.
    const remaining = Number(task.totalLength) - Number(task.completedLength);
    const hostLimit = Number(options['max-connection-per-server']);
    const target = Math.min(peak, Number(options.split), hostLimit, Math.floor(remaining / (2 * pieceSize)));
    const missing = target - Number(task.connections);
    if (target < 2 || !Number.isSafeInteger(missing) || missing <= 0) return 0;
    const waiting = task.files[0].uris.filter(source => source.status === 'waiting').length;
    const replacements = Array(Math.max(0, missing - waiting)).fill(url);
    // changeUri starts missing workers on the current GID and preserves its checkpoint.
    if (!replacements.length) return 0;
    const [, queued] = await this.rpc.changeUri(id, 1, [], replacements);
    return queued;
  }
}
