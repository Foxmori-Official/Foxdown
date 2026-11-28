/**
 * NativeStreamEngine: built-in HLS/DASH download pipeline.
 *
 *  - master playlist variant selection (best | worst | id | WxH | bandwidth)
 *  - concurrent segment downloads with per-segment retries + timeout
 *  - AES-128-CBC decryption (EXT-X-KEY), EXT-X-BYTERANGE, EXT-X-MAP init
 *  - live playlists: refresh by targetDuration, dedupe by media sequence,
 *    optional recording time limit (task.options.liveRecordLimitMin)
 *  - resume via manifest.json in the task tmp dir (<DATA_DIR>/.kimi-stream/<id>)
 *  - merge -> ffmpeg remux (MP4/MKV) or raw binary concat fallback
 *
 * Events: 'progress' (task), 'done' (task), 'error' (task)
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR, hasFfmpeg } from '../config.js';
import { probeStream } from './probe-native.js';
import { filterVariants, filterAdSegments, parseCustomRange } from './selector.js';
import { buildSaveName } from '../util/naming.js';
import { parseMaster, parseMedia, isMasterPlaylist } from './hls.js';
import { parseMpd } from './dash.js';
import { planDashPeriods, migrateDashSegments } from './dash-plan.js';
import { remuxToMp4, muxTracks, concatFiles, writeDashOutput } from './mux.js';
import { sanitizeFilename } from '../util/helpers.js';
import { writeJsonAtomic } from '../util/atomic-json.js';
import { readMetadata } from '../util/metadata.js';
import { reserveOutputPath } from '../util/paths.js';

const TMP_ROOT = path.join(DATA_DIR, '.kimi-stream');
const PAUSE = Symbol('pause');
const CANCEL = Symbol('cancel');
const SPEED_WINDOW_MS = 5000;
const EMIT_INTERVAL_MS = 500;

export class NativeStreamEngine extends EventEmitter {
  constructor(store, settings) {
    super();
    this.store = store;
    this.settings = settings;
    this.runs = new Map(); // id -> ctx
  }

  /* ------------------------------------------------ public API ------- */

  probe(url, headers) { return probeStream(url, headers); }

  async start(task) {
    const existing = this.runs.get(task.id);
    if (existing) {
      await existing.settled.catch(() => {});
      const t0 = this.store.getStreamTask(task.id);
      // a finished task must not restart itself; paused/waiting ones may
      if (t0 && !['paused', 'waiting'].includes(t0.status)) return;
    }
    const ctx = this._mkCtx(task);
    const run = this._execute(task, ctx);
    ctx.settled = run;
    this.runs.set(task.id, ctx);
    // A start/resume API call acknowledges the launch, not the whole download.
    // Keep the completion promise for restart and shutdown coordination.
    void run.catch(error => console.error('[stream] download failed:', error.message));
  }

  async _execute(task, ctx) {
    try {
      await this._run(task, ctx);
    } catch (err) {
      if (err === PAUSE || err === CANCEL) return;
      const t = this.store.getStreamTask(task.id);
      if (!t || ['paused', 'cancelled'].includes(t.status)) return;
      this.store.updateStreamTask(task.id, {
        status: 'error',
        errorMessage: err.message || String(err),
        downloadSpeed: 0,
      });
      this.emit('error', this.store.getStreamTask(task.id));
    } finally {
      for (const output of ctx.pendingOutputs) await fs.promises.rm(output, { force: true }).catch(() => {});
      try { await this._saveManifest(ctx); }
      catch (error) { console.error('[stream] failed to save download progress:', error.message); }
      this.runs.delete(task.id);
      clearInterval(ctx.emitTimer);
    }
  }

  async pause(task) {
    const ctx = this.runs.get(task.id);
    if (ctx) {
      ctx.paused = true;
      ctx.abort.abort();
    }
    const t = this.store.getStreamTask(task.id);
    if (t && !['complete', 'cancelled', 'error'].includes(t.status)) {
      this.store.updateStreamTask(task.id, { status: 'paused', downloadSpeed: 0 });
      this.emit('progress', this.store.getStreamTask(task.id));
    }
  }

  async resume(task, { restart } = {}) {
    if (restart) {
      const existing = this.runs.get(task.id);
      if (existing) {
        existing.paused = true;
        existing.abort.abort();
        await existing.settled.catch(() => {});
      }
      await fs.promises.rm(this._dir(task.id), { recursive: true, force: true }).catch(() => {});
      this.store.updateStreamTask(task.id, {
        status: 'waiting',
        progress: { totalSegments: 0, doneSegments: 0, bytesDownloaded: 0, speed: 0, eta: 0, live: false },
        totalLength: 0, completedLength: 0, downloadSpeed: 0, outputFiles: [], errorMessage: '',
        outputName: '',
      });
    } else if (!this.runs.has(task.id)) {
      this.store.updateStreamTask(task.id, { status: 'waiting', downloadSpeed: 0 });
    }
    return this.start(task);
  }

  async cancel(task, { deleteFiles } = {}) {
    const ctx = this.runs.get(task.id);
    if (ctx) { ctx.cancelled = true; ctx.abort.abort(); }
    if (deleteFiles) {
      for (const f of task.outputFiles || []) { try { await fs.promises.unlink(f); } catch {} }
    }
    this.store.updateStreamTask(task.id, { status: 'cancelled', downloadSpeed: 0 });
    this.store.removeStreamTask(task.id);
  }

  async shutdownAll() {
    const active = [...this.runs.values()];
    for (const ctx of active) {
      ctx.paused = true;
      ctx.abort.abort();
    }
    await Promise.allSettled(active.map(ctx => ctx.settled));
  }

  /* ------------------------------------------------ internals -------- */

  _dir(id) { return path.join(TMP_ROOT, id); }

  _mkCtx(task) {
    return {
      taskId: task.id,
      abort: new AbortController(),
      paused: false,
      cancelled: false,
      samples: [],           // speed sliding window: {t, bytes}
      bytesDownloaded: 0,
      live: false,
      startTime: Date.now(),
      emitTimer: null,
      keyCache: new Map(),   // key uri -> Buffer
      manifest: null,
      manifestDirty: false,
      initFile: null,        // downloaded init segment (HLS map / DASH init)
      audioInitFile: null,
      pendingOutputs: [],
    };
  }

  _settings() {
    const s = this.settings || {};
    return {
      threads: Math.max(1, Number(s.streamThreadCount) || 8),
      retries: Math.max(0, Number(s.streamRetryCount ?? 5)),
      timeoutMs: Math.max(1000, Number(s.streamTimeoutMs) || 20000),
    };
  }

  _headers(task) {
    const o = task.options || {};
    const h = {};
    for (const raw of o.headers || []) {
      const i = raw.indexOf(':');
      if (i > 0) h[raw.slice(0, i).trim()] = raw.slice(i + 1).trim();
    }
    if (o.referer) h['Referer'] = o.referer;
    if (o.userAgent) h['User-Agent'] = o.userAgent;
    return h;
  }

  async _fetch(url, headers, ctx, { isPlaylist = false } = {}) {
    const { timeoutMs } = this._settings();
    const tries = isPlaylist ? 3 : 1;
    let lastErr;
    for (let i = 0; i < tries; i++) {
      if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
      try {
        const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ctx.abort.signal]);
        const resp = await fetch(url, { headers, redirect: 'follow', signal });
        if (!resp.ok) {
          await resp.body?.cancel();
          throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
        }
        return resp;
      } catch (err) {
        if (err === PAUSE || err === CANCEL || ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
        lastErr = err;
        if (i < tries - 1) await new Promise(r => setTimeout(r, 400 * (i + 1)));
      }
    }
    throw lastErr;
  }

  /* ---- manifest (resume state) ---- */

  _loadManifest(task) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this._dir(task.id), 'manifest.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  async _saveManifest(ctx) {
    while (ctx.manifestWriting) await ctx.manifestWriting;
    if (!ctx.manifest || !ctx.manifestDirty) return;
    ctx.manifestDirty = false;
    ctx.manifestWriting = writeJsonAtomic(path.join(this._dir(ctx.taskId), 'manifest.json'), ctx.manifest);
    try { await ctx.manifestWriting; }
    catch (error) { ctx.manifestDirty = true; throw error; }
    finally { ctx.manifestWriting = null; }
  }

  _saveManifestNow(ctx) {
    ctx.manifestDirty = true;
    return this._saveManifest(ctx);
  }

  /* ---- speed ---- */

  _addBytes(ctx, n) {
    const now = Date.now();
    ctx.samples.push({ t: now, bytes: n });
    const cut = now - SPEED_WINDOW_MS;
    while (ctx.samples.length && ctx.samples[0].t < cut) ctx.samples.shift();
    ctx.bytesDownloaded += n;
  }

  _speed(ctx) {
    const now = Date.now();
    const cut = now - SPEED_WINDOW_MS;
    const s = ctx.samples.filter(x => x.t >= cut);
    if (!s.length) return 0;
    const total = s.reduce((a, x) => a + x.bytes, 0);
    const span = Math.max(0.2, (now - s[0].t) / 1000);
    return Math.round(total / span);
  }

  /* ---- progress ---- */

  _startProgressTicker(task, ctx) {
    clearInterval(ctx.emitTimer);
    ctx.emitTimer = setInterval(() => {
      const t = this.store.getStreamTask(task.id);
      if (t?.status !== 'downloading') return;
      const done = Object.keys(ctx.manifest?.segments || {}).length;
      const total = Math.max(ctx.manifest?.totalSegments ?? 0, done);
      const speed = this._speed(ctx);
      const remaining = Math.max(0, total - done);
      const eta = speed > 0 && !ctx.live && done > 0
        ? Math.round((remaining * (ctx.bytesDownloaded / done)) / speed)
        : 0;
      this.store.updateStreamTask(task.id, {
        status: 'downloading',
        downloadSpeed: speed,
        completedLength: ctx.bytesDownloaded,
        totalLength: ctx.live ? ctx.bytesDownloaded
          : (total ? Math.round((ctx.bytesDownloaded / Math.max(1, done)) * total) : ctx.bytesDownloaded),
        progress: {
          totalSegments: total,
          doneSegments: done,
          bytesDownloaded: ctx.bytesDownloaded,
          speed,
          eta,
          live: ctx.live,
        },
      });
      this.emit('progress', this.store.getStreamTask(task.id));
    }, EMIT_INTERVAL_MS);
    ctx.emitTimer.unref?.();
  }

  /* ---- main pipeline ---- */

  async _run(task, ctx) {
    const dir = this._dir(task.id);
    await fs.promises.mkdir(dir, { recursive: true });
    ctx.manifest = this._loadManifest(task) || {
      version: 1, format: null, playlistUrl: task.url, segments: {}, totalSegments: 0,
    };
    ctx.manifest.playlistUrl = task.url;
    const headers = this._headers(task);
    const { threads } = this._settings();

    this.store.updateStreamTask(task.id, { status: 'downloading', errorMessage: '' });

    // 1. fetch top-level manifest
    const resp = await this._fetch(task.url, headers, ctx, { isPlaylist: true });
    const text = (await readMetadata(resp)).toString('utf8');

    if (/<MPD[\s>]/.test(text)) return this._runDash(task, ctx, text, headers, threads);
    const plan = isMasterPlaylist(text)
      ? await this._planHlsMaster(task, ctx, text, headers)
      : this._planHlsMedia(task, ctx, text, task.url);
    ctx.manifest.format = plan.format;

    // 2.5 广告分片剔除 + custom-range 截取（N_m3u8DL --ad-keyword / --custom-range 语义）
    plan.segments = filterAdSegments(plan.segments, task.options?.adKeywords);
    if (plan.audio) plan.audio.segments = filterAdSegments(plan.audio.segments, task.options?.adKeywords);
    if (!plan.live && task.options?.customRange) {
      const [s, e] = parseCustomRange(task.options.customRange, plan.segments);
      if (plan.audio) {
        const duration = (sum, seg) => sum + seg.duration;
        const start = plan.segments.slice(0, s).reduce(duration, 0);
        const end = plan.segments.slice(0, e).reduce(duration, 0);
        let audioTime = 0;
        plan.audio.segments = plan.audio.segments.filter(segment => {
          const segmentStart = audioTime;
          audioTime += segment.duration;
          return start < end && segmentStart < end && audioTime > start;
        });
      }
      plan.segments = plan.segments.slice(s, e);
      // ctx.manifest.segments 是按 manifestKey 的对象映射：同步裁剪为保留下来的键
      const kept = new Set(plan.segments.map(seg => String(seg.manifestKey)));
      for (const segment of plan.audio?.segments || []) kept.add(this._mkey('audio_', segment));
      for (const k of Object.keys(ctx.manifest.segments)) {
        if (!kept.has(k)) delete ctx.manifest.segments[k];
      }
    }

    // 2. init segment (HLS EXT-X-MAP / DASH init)
    if (plan.init?.uri) ctx.initFile = await this._ensureInit(task, ctx, plan.init.uri, headers, 'init.bin', plan.init.byterange);
    if (plan.audio?.init?.uri) ctx.audioInitFile = await this._ensureInit(task, ctx, plan.audio.init.uri, headers, 'audio_init.bin', plan.audio.init.byterange);

    this._startProgressTicker(task, ctx);
    this.emit('progress', this.store.getStreamTask(task.id));

    // 3. download segments
    if (plan.live) {
      await this._runLive(task, ctx, plan, headers, threads);
    } else {
      await this._downloadSegments(task, ctx, plan.segments, headers, threads, '');
      if (plan.audio) {
        await this._downloadSegments(task, ctx, plan.audio.segments, headers, threads, 'audio_');
      }
    }
    await this._saveManifestNow(ctx);

    if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;

    // 4. merge + mux
    await this._finalize(task, ctx, plan);
  }

  async _ensureInit(task, ctx, uri, headers, fname, byterange) {
    const p = path.join(this._dir(task.id), fname);
    try {
      const st = await fs.promises.stat(p);
      if (st.size > 0) return p;
    } catch {}
    const segment = { uri };
    if (Array.isArray(byterange)) segment.byterange = byterange;
    else if (byterange) {
      const [length, offset = 0] = byterange.split('@').map(Number);
      segment.byterange = [offset, length];
    }
    const buf = await this._fetchSegment(ctx, segment, headers);
    await fs.promises.writeFile(p, buf);
    return p;
  }

  /* ---- planning ---- */

  _selectVariant(variants, select) {
    if (!variants.length) return null;
    return this._pickVariant(variants, select, null);
  }

  _pickVariant(variants, select, drop) {
    // N_m3u8DL -dv/-da/-ds：先反向剔除匹配项
    if (drop) {
      const dropped = new Set(filterVariants(variants, drop).map(v => v.id ?? v.uri ?? v));
      variants = variants.filter(v => !dropped.has(v.id ?? v.uri ?? v));
    }
    if (!variants.length) return null;
    // N_m3u8DL 风格 DSL：含子键（冒号分隔）或 for= 语法时走完整选择器
    if (select && /[:=]/.test(String(select)) && !/^https?:/i.test(String(select))) {
      const picked = filterVariants(variants, select);
      return picked[0] || null;
    }
    if (!select || select === 'best') {
      return variants.reduce((a, b) => (b.bandwidth > (a?.bandwidth ?? -1) ? b : a), null);
    }
    if (select === 'worst') {
      return variants.reduce((a, b) => (b.bandwidth < (a?.bandwidth ?? Infinity) ? b : a), null);
    }
    const s = String(select).trim().toLowerCase();
    let v = variants.find(x => String(x.id).toLowerCase() === s);
    if (v) return v;
    const res = /^(\d+)x(\d+)$/.exec(s) || /^(\d+)p$/.exec(s);
    if (res) {
      const w = res[1], h = res[2];
      v = variants.find(x => x.resolution === `${w}x${h}` ||
        (x.width && String(x.width) === w) ||
        (x.height && String(x.height) === h));
      if (v) return v;
    }
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      const sorted = [...variants].sort((a, b) => a.bandwidth - b.bandwidth);
      return sorted.find(x => x.bandwidth >= n * 1000) || sorted[sorted.length - 1];
    }
    return variants[0];
  }

  async _planHlsMaster(task, ctx, text, headers) {
    const master = parseMaster(text, task.url);
    const sel = this._pickVariant(master.variants, task.options?.select, task.options?.drop);
    if (!sel) throw new Error('master playlist has no variants');
    const resp = await this._fetch(sel.uri, headers, ctx, { isPlaylist: true });
    const plan = this._planHlsMedia(task, ctx, (await readMetadata(resp)).toString('utf8'), sel.uri);
    plan.variant = sel;

    if (sel.audio) {
      const tracks = master.audioTracks.filter(track => track.groupId === sel.audio);
      const track = tracks.find(track => track.default) || tracks.find(track => track.uri);
      if (track?.uri) plan.audio = await this._loadHlsAudio(track.uri, headers, ctx);
    }
    return plan;
  }

  async _loadHlsAudio(playlistUrl, headers, ctx) {
    const response = await this._fetch(playlistUrl, headers, ctx, { isPlaylist: true });
    const text = (await readMetadata(response)).toString('utf8');
    return { ...this._hlsSegmentPlan(parseMedia(text, playlistUrl)), playlistUrl };
  }

  _planHlsMedia(task, ctx, text, playlistUrl) {
    const media = parseMedia(text, playlistUrl);
    ctx.live = !media.endList;
    const plan = this._hlsSegmentPlan(media);
    plan.format = 'hls';
    plan.playlistUrl = playlistUrl;
    plan.targetDuration = media.targetDuration || 4;
    plan.endList = media.endList;
    plan.live = !media.endList;
    return plan;
  }

  _hlsSegmentPlan(media) {
    // expand byteranges: "n" without offset continues from previous segment end
    let offset = 0;
    const segments = media.segments.map((seg, i) => {
      let br = null;
      if (seg.byterange) {
        if (seg.byterange.includes('@')) {
          const [n, o] = seg.byterange.split('@').map(Number);
          br = [o, n];
        } else {
          br = [offset, Number(seg.byterange)];
        }
        offset = br[0] + br[1];
      } else {
        offset = 0;
      }
      return {
        index: i,
        seq: seg.sequence,
        manifestKey: 's' + seg.sequence,   // stable across playlist refreshes
        uri: seg.uri,
        duration: seg.duration,
        key: seg.key || null,
        map: seg.map || null,
        byterange: br,
        discontinuity: !!seg.discontinuity,
      };
    });
    return { format: 'hls', segments, init: media.map || null, mediaSequence: media.mediaSequence };
  }

  async _runDash(task, ctx, text, headers, threads) {
    let mpd = parseMpd(text, task.url);
    const manifest = ctx.manifest;
    const firstSnapshot = !manifest.dashPeriods;
    if (firstSnapshot && (mpd.live || task.progress?.live) && Object.keys(manifest.segments).length) {
      throw new Error('Previous DASH live segments have no Period information. Restart the task to record the current stream.');
    }
    const recordingLive = Boolean(mpd.live || manifest.dashLive);
    manifest.format = 'dash';
    manifest.dashLive = recordingLive;
    ctx.live = recordingLive;
    const limit = Number(task.options?.liveRecordLimitMin);
    const deadline = recordingLive && limit > 0 ? Date.now() + limit * 60000 : Infinity;

    manifest.dashPeriods ||= {};
    let periods = planDashPeriods(mpd, manifest.dashPeriods, task.options || {}, this._pickVariant, recordingLive);
    if (firstSnapshot) {
      manifest.segments = !recordingLive && mpd.periods.length === 1 ? migrateDashSegments(manifest.segments, periods) : {};
    }
    if (Object.keys(manifest.segments).length || Object.keys(manifest.dashPeriods).length) {
      const files = new Set((await fs.promises.readdir(this._dir(task.id), { withFileTypes: true }))
        .filter(file => file.isFile()).map(file => file.name));
      for (const [key, segment] of Object.entries(manifest.segments)) {
        if (!files.has(segment.file)) delete manifest.segments[key];
      }
      for (const record of Object.values(manifest.dashPeriods)) {
        for (const track of [record.main, record.audio]) {
          if (track?.initFile && !files.has(track.initFile)) delete track.initFile;
        }
      }
    }
    if (!recordingLive) {
      const selected = new Set(periods.flatMap(({ main, audio }) => [main, audio].filter(Boolean)
        .flatMap(track => track.segments.map(segment => this._mkey(track.prefix, segment)))));
      for (const key of Object.keys(manifest.segments)) {
        if (!selected.has(key)) delete manifest.segments[key];
      }
      const ids = new Set(periods.map(period => period.id));
      for (const id of Object.keys(manifest.dashPeriods)) {
        if (!ids.has(id)) delete manifest.dashPeriods[id];
      }
    }
    ctx.bytesDownloaded = Object.values(manifest.segments).reduce((bytes, segment) => bytes + (segment.rawSize || segment.size || 0), 0);
    this._startProgressTicker(task, ctx);

    while (true) {
      if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
      if (Date.now() >= deadline) break;
      const newKeys = new Set();
      for (const { main, audio } of periods) {
        for (const track of [main, audio].filter(Boolean)) {
          for (const segment of track.segments) {
            const key = this._mkey(track.prefix, segment);
            if (!manifest.segments[key]) newKeys.add(key);
          }
        }
      }
      manifest.totalSegments = Object.keys(manifest.segments).length + newKeys.size;
      for (const { id, start, variant, main, audio } of periods) {
        const record = manifest.dashPeriods[id] ||= {
          start,
          variant: { resolution: variant.resolution, codecs: variant.codecs,
            bandwidth: variant.bandwidth, frameRate: variant.frameRate },
        };
        record.start ??= start;
        for (const name of ['main', 'audio']) {
          const track = name === 'main' ? main : audio;
          if (!track?.segments.length) continue;
          const saved = record[name] ||= { key: track.key, prefix: track.prefix, mimeType: track.mimeType };
          if (!saved.initFile && track.init) {
            const filename = track.prefix + 'init.bin';
            await this._ensureInit(task, ctx, track.init.uri, headers, filename, track.init.byterange);
            saved.initFile = filename;
          }
          await this._downloadSegments(task, ctx, track.segments, headers, threads, track.prefix);
        }
      }
      await this._saveManifestNow(ctx);
      if (!mpd.live) break;

      const wait = Math.max(1000, (mpd.minimumUpdatePeriodSec || 5) * 1000);
      await this._sleep(Math.min(wait, Math.max(0, deadline - Date.now())), ctx);
      if (Date.now() >= deadline) break;
      const response = await this._fetch(task.url, headers, ctx, { isPlaylist: true });
      mpd = parseMpd((await readMetadata(response)).toString('utf8'), task.url);
      periods = planDashPeriods(mpd, manifest.dashPeriods, task.options || {}, this._pickVariant, recordingLive);
    }

    const dir = this._dir(task.id);
    const tracks = new Map();
    for (const segment of Object.values(manifest.segments)) {
      if (!tracks.has(segment.track)) tracks.set(segment.track, []);
      tracks.get(segment.track).push(segment);
    }
    const files = track => {
      const segments = tracks.get(track?.prefix);
      if (!segments?.length) return [];
      return [
        ...(track.initFile ? [track.initFile] : []),
        ...segments.sort((a, b) => a.idx - b.idx).map(segment => segment.file),
      ].map(file => path.join(dir, file));
    };
    const ordered = recordingLive ? Object.values(manifest.dashPeriods)
      : periods.map(period => manifest.dashPeriods[period.id]).filter(Boolean);
    if (recordingLive && ordered.every(period => period.start != null)) ordered.sort((a, b) => a.start - b.start);
    const outputs = ordered
      .map(period => ({ ...period, mainFiles: files(period.main), audioFiles: files(period.audio) }))
      .filter(period => period.mainFiles.length);
    if (!outputs.length) throw new Error('DASH download has no media segments');
    if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
    await this._finalize(task, ctx, { format: 'dash', variant: outputs[0].variant, periods: outputs });
  }

  /* ---- live loop ---- */

  async _runLive(task, ctx, plan, headers, threads) {
    const limitMin = Number(task.options?.liveRecordLimitMin) || 0;
    const deadline = limitMin > 0 ? Date.now() + limitMin * 60000 : Infinity;
    const waitSec = Math.max(1, plan.targetDuration || 4);

    let current = plan;
    while (true) {
      if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
      if (Date.now() >= deadline) break;

      // download whatever is new in the current snapshot
      await this._downloadSegments(task, ctx, current.segments, headers, threads, '');
      if (current.audio) {
        await this._downloadSegments(task, ctx, current.audio.segments, headers, threads, 'audio_');
      }
      await this._saveManifestNow(ctx);
      if (current.endList) return;

      // wait then refresh the playlist
      await this._sleep(waitSec * 1000, ctx);
      const resp = await this._fetch(current.playlistUrl, headers, ctx, { isPlaylist: true });
      const text = (await readMetadata(resp)).toString('utf8');
      current = this._planHlsMedia(task, ctx, text, current.playlistUrl);
      if (plan.audio?.playlistUrl) {
        current.audio = await this._loadHlsAudio(plan.audio.playlistUrl, headers, ctx);
        current.audio.segments = filterAdSegments(current.audio.segments, task.options?.adKeywords);
      }
    }
  }

  _sleep(ms, ctx) {
    if (ctx.abort.signal.aborted) return Promise.reject(ctx.cancelled ? CANCEL : PAUSE);
    return new Promise((resolve, reject) => {
      const onAbort = () => { cleanup(); reject(ctx.cancelled ? CANCEL : PAUSE); };
      const cleanup = () => { clearTimeout(to); ctx.abort.signal.removeEventListener('abort', onAbort); };
      const to = setTimeout(() => { cleanup(); resolve(); }, ms);
      ctx.abort.signal.addEventListener('abort', onAbort);
    });
  }

  /* ---- segment downloading ---- */

  _mkey(prefix, seg) { return prefix + (seg.manifestKey ?? seg.index); }

  async _downloadSegments(task, ctx, segments, headers, threads, prefix) {
    const store2 = ctx.manifest.segments;
    const pending = [...new Map(segments.filter(s => !store2[this._mkey(prefix, s)])
      .map(segment => [this._mkey(prefix, segment), segment])).values()];
    if (pending.length) {
      if (ctx.manifest.format !== 'dash') ctx.manifest.totalSegments = Object.keys(store2).length + pending.length;
      await this._saveManifestNow(ctx);
    }

    let cursor = 0;
    let failure;
    const self = this;
    async function worker() {
      try {
        while (!failure && cursor < pending.length) {
          if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
          const seg = pending[cursor++];
          await self._downloadOne(task, ctx, seg, headers, prefix);
        }
      } catch (error) {
        failure ||= error;
      }
    }
    await Promise.all(Array.from({ length: Math.min(threads, Math.max(1, pending.length)) }, worker));
    if (failure) throw failure;
  }

  async _downloadOne(task, ctx, seg, headers, prefix) {
    const { retries } = this._settings();
    const mkey = this._mkey(prefix, seg);
    // hash of the manifest key -> stable unique file name across playlist refreshes
    const fname = `${prefix}seg-${crypto.createHash('md5').update(mkey).digest('hex').slice(0, 16)}.bin`;
    const file = path.join(this._dir(task.id), fname);
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
      try {
        const data = await this._fetchSegment(ctx, seg, headers);
        const plain = await this._maybeDecrypt(task, ctx, seg, data);
        await fs.promises.writeFile(file, plain);
        this._addBytes(ctx, data.length);
        ctx.manifest.segments[mkey] = {
          file: fname,
          size: plain.length,
          rawSize: data.length,
          uri: seg.uri,
          seq: seg.seq,
          idx: seg.seq ?? seg.index,
          ...(ctx.manifest.format === 'dash' ? { track: prefix } : {}),
        };
        ctx.manifestDirty = true;
        if (attempt > 0 || (seg.index % 8) === 0) await this._saveManifestNow(ctx);
        return;
      } catch (err) {
        if (err === PAUSE || err === CANCEL) throw err;
        lastErr = err;
      }
    }
    throw new Error(`segment ${seg.seq} failed after ${retries + 1} attempts: ${lastErr?.message || lastErr}`);
  }

  async _fetchSegment(ctx, seg, headers) {
    const { timeoutMs } = this._settings();
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ctx.abort.signal]);
    const h = new Headers(headers);
    if (seg.byterange) {
      const [start, length] = seg.byterange;
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length <= 0 || !Number.isSafeInteger(start + length)) {
        throw new Error('Invalid byte-range request');
      }
      h.set('Range', `bytes=${start}-${start + length - 1}`);
      h.set('Accept-Encoding', 'identity');
    }
    const resp = await fetch(seg.uri, { headers: h, redirect: 'follow', signal });
    if (!resp.ok) {
      await resp.body?.cancel();
      throw new Error(`HTTP ${resp.status}`);
    }
    if (seg.byterange) {
      const [start, length] = seg.byterange;
      const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(resp.headers.get('content-range') || '');
      const encoding = resp.headers.get('content-encoding');
      if ((encoding && encoding.toLowerCase() !== 'identity') || resp.status !== 206 || !match || Number(match[1]) !== start || Number(match[2]) !== start + length - 1 ||
          (match[3] !== '*' && (!Number.isSafeInteger(Number(match[3])) || Number(match[3]) <= Number(match[2])))) {
        await resp.body?.cancel();
        throw new Error('Invalid byte-range response: expected HTTP 206 with matching Content-Range');
      }
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (seg.byterange && buf.length !== seg.byterange[1]) throw new Error('Incomplete byte-range response');
    return buf;
  }

  async _getKey(task, ctx, seg, headers) {
    if (task.options?.key) {
      const hex = String(task.options.key).replace(/^0x/i, '');
      const b = Buffer.from(hex, 'hex');
      if (b.length !== 16) throw new Error('options.key must be 16 bytes of hex');
      return b;
    }
    if (!seg.key?.uri) return null;
    if (ctx.keyCache.has(seg.key.uri)) return ctx.keyCache.get(seg.key.uri);
    const resp = await this._fetch(seg.key.uri, headers, ctx);
    const buf = await readMetadata(resp, 16);
    if (buf.length !== 16) throw new Error(`key from ${seg.key.uri} is ${buf.length} bytes, expected 16`);
    ctx.keyCache.set(seg.key.uri, buf);
    return buf;
  }

  _ivFor(seg) {
    if (seg.key?.iv) {
      let b = Buffer.from(String(seg.key.iv).replace(/^0x/i, ''), 'hex');
      if (b.length < 16) b = Buffer.concat([Buffer.alloc(16 - b.length), b]);
      if (b.length > 16) b = b.subarray(b.length - 16);
      return b;
    }
    // RFC 8216 5.2: default IV = media sequence number as big-endian 16-byte
    const iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(seg.seq), 8);
    return iv;
  }

  async _maybeDecrypt(task, ctx, seg, data) {
    if (!seg.key || seg.key.method === 'NONE') return data;
    if (seg.key.method !== 'AES-128') throw new Error(`unsupported key method ${seg.key.method}`);
    const key = await this._getKey(task, ctx, seg, this._headers(task));
    // 任务级自定义 IV 覆盖（对齐猫抓/N_m3u8DL-RE --custom-hls-iv）
    let iv;
    if (task.options?.iv) {
      iv = Buffer.from(String(task.options.iv).replace(/^0x/i, ''), 'hex');
      if (iv.length !== 16) throw new Error('options.iv must be 16 bytes of hex');
    } else {
      iv = this._ivFor(seg);
    }
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
    return Buffer.concat([d.update(data), d.final()]);
  }

  /* ---- finalize: merge + mux ---- */

  _collectPrefix(ctx, prefix, exclude) {
    return Object.entries(ctx.manifest.segments)
      .filter(([k]) => k.startsWith(prefix) && (!exclude || !k.startsWith(exclude)))
      .map(([, v]) => ({ file: v.file, idx: v.idx ?? 0 }))
      .sort((a, b) => a.idx - b.idx)
      .map(x => path.join(this._dir(ctx.taskId), x.file));
  }

  async _finalize(task, ctx, plan) {
    const dir = this._dir(task.id);
    const id = task.id;
    this.store.updateStreamTask(id, { status: 'muxing', downloadSpeed: 0 });
    this.emit('progress', this.store.getStreamTask(id));

    let base = task.name;
    if (!base) {
      try { base = decodeURIComponent(new URL(task.url).pathname.split('/').filter(Boolean).pop() || ''); } catch {}
      base = base.replace(/\.[^.]+$/, '');
    }
    base = base.replace(/\.(?:mp4|mkv|ts|m4s)$/i, '');
    // 命名模板（N_m3u8DL --save-pattern 变量集 + UTF-8 字节安全截断）：
    // 用户显式命名且未指定任务级模板时尊重原名；否则按模板渲染
    const pattern = task.options?.savePattern || (task.name ? null : (this.settings?.savePattern || '<SaveName>'));
    let name;
    if (pattern) {
      const vars = {
        SaveName: base || 'stream',
        Host: (() => { try { return new URL(task.url).hostname; } catch { return ''; } })(),
        Resolution: plan.variant?.resolution,
        Codecs: plan.variant?.codecs,
        Bandwidth: plan.variant?.bandwidth ? Math.round(plan.variant.bandwidth / 1000) : undefined,
        FrameRate: plan.variant?.frameRate,
        MediaType: 'video',
        Id: task.id,
      };
      name = buildSaveName(pattern, vars, { maxBytes: 200 });
      if (!name) name = sanitizeFilename(base || 'stream');
    } else {
      name = sanitizeFilename(base || 'stream');
    }
    const wantMux = (task.options?.mux !== false) && hasFfmpeg();

    const videoFiles = plan.format === 'hls' ? [
      ...(ctx.initFile ? [ctx.initFile] : []),
      ...this._collectPrefix(ctx, '', 'audio_'),
    ] : [];
    const audioSegments = plan.audio ? this._collectPrefix(ctx, 'audio_', null) : [];

    let outputFiles = [];
    let mainOut;
    const reserve = async (extension, suffix = '') => {
      const output = await reserveOutputPath(task.saveDir, name + suffix + extension);
      ctx.pendingOutputs.push(output);
      return output;
    };

    if (plan.format === 'dash') {
      outputFiles = await writeDashOutput(plan.periods, dir, wantMux, reserve, ctx.abort.signal);
      [mainOut] = outputFiles;
    } else if (plan.audio && audioSegments.length) {
      const audioFiles = [...(ctx.audioInitFile ? [ctx.audioInitFile] : []), ...audioSegments];
      if (wantMux) {
        const videoTrack = await concatFiles(videoFiles, path.join(dir, 'video.track'));
        const audioTrack = await concatFiles(audioFiles, path.join(dir, 'audio.track'));
        mainOut = await muxTracks(videoTrack, audioTrack, await reserve('.mp4'));
        outputFiles.push(mainOut);
      } else {
        mainOut = await concatFiles(videoFiles, await reserve(ctx.initFile ? '.mp4' : '.ts'));
        const audioUri = plan.audio.segments[0]?.uri || '';
        const audioSuffix = ctx.audioInitFile ? '.audio.m4a' : /\.aac(?:[?#]|$)/i.test(audioUri) ? '.audio.aac' : '.audio.ts';
        const audioOut = await concatFiles(audioFiles, await reserve(audioSuffix));
        outputFiles.push(mainOut, audioOut);
      }
    } else {
      const outExt = wantMux ? '.mp4' : '.ts';
      mainOut = await reserve(outExt);
      if (wantMux) {
        mainOut = await remuxToMp4(videoFiles, mainOut);
      } else {
        mainOut = await concatFiles(videoFiles, mainOut);
      }
      outputFiles.push(mainOut);
    }

    if (ctx.abort.signal.aborted) throw ctx.cancelled ? CANCEL : PAUSE;
    const stat = await fs.promises.stat(mainOut).catch(() => null);
    this.store.updateStreamTask(id, {
      status: 'complete',
      downloadSpeed: 0,
      completedLength: ctx.bytesDownloaded,
      totalLength: ctx.bytesDownloaded,
      outputFiles,
      outputName: path.basename(mainOut),
      outputSize: stat?.size || 0,
      progress: {
        ...(this.store.getStreamTask(id)?.progress || {}),
        doneSegments: Object.keys(ctx.manifest.segments).length,
        totalSegments: ctx.manifest.totalSegments,
        speed: 0, eta: 0, live: ctx.live,
      },
    });
    ctx.pendingOutputs = [];
    this.emit('done', this.store.getStreamTask(id));
    this.emit('progress', this.store.getStreamTask(id));

    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
