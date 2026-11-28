/**
 * Mux/remux helpers: ffmpeg-based remux to MP4 / track muxing to MKV,
 * with a pure-binary TS concat fallback when ffmpeg is unavailable.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { FFMPEG_BIN, FFPROBE_BIN, hasFfmpeg } from '../config.js';

const execFileAsync = promisify(execFile);

/** Binary concat of files -> outFile. Returns outFile. */
export async function concatFiles(inputFiles, outFile, signal) {
  await fs.promises.mkdir(path.dirname(outFile), { recursive: true });
  const out = await fs.promises.open(outFile, 'w');
  try {
    for (const f of inputFiles) {
      signal?.throwIfAborted();
      const src = await fs.promises.open(f, 'r');
      try {
        const { size } = await src.stat();
        const buf = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
        let pos = 0;
        while (pos < size) {
          signal?.throwIfAborted();
          const { bytesRead } = await src.read(buf, 0, buf.length, pos);
          if (bytesRead <= 0) break;
          await out.write(buf, 0, bytesRead);
          pos += bytesRead;
        }
      } finally {
        await src.close();
      }
    }
  } finally {
    await out.close();
  }
  return outFile;
}

/** Run ffmpeg, capture stderr, reject on non-zero exit. */
async function runFfmpeg(args, inputFiles, signal) {
  const proc = spawn(FFMPEG_BIN, args, { windowsHide: true, signal });
  const completed = new Promise((resolve, reject) => {
    let stderr = '';
    let stdout = '';
    proc.stdout.on('data', d => { stdout += d; });
    proc.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
    proc.on('error', reject);
    proc.on('exit', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-2000)}`));
    });
  });
  if (!inputFiles) {
    proc.stdin.end();
    return completed;
  }
  async function* readFiles() {
    for (const file of inputFiles) yield* fs.createReadStream(file);
  }
  try {
    const [result] = await Promise.all([completed, pipeline(Readable.from(readFiles()), proc.stdin)]);
    return result;
  } catch (error) {
    proc.kill();
    throw error;
  }
}

/**
 * Remux (concatenated) TS input(s) into an MP4.
 * Without ffmpeg, binary-concatenates into a `.ts` file instead.
 * @returns {Promise<string>} the actual output path
 */
export async function remuxToMp4(inputFiles, outFile) {
  if (!hasFfmpeg()) {
    const tsOut = outFile.replace(/\.mp4$/i, '.ts');
    return concatFiles(inputFiles, tsOut);
  }
  await fs.promises.mkdir(path.dirname(outFile), { recursive: true });
  const args = ['-y', '-i', 'pipe:0', '-c', 'copy'];
  // H.264 in TS uses ADTS AAC audio; MP4 needs ASC headers
  args.push('-bsf:a', 'aac_adtstoasc');
  args.push('-movflags', '+faststart', outFile);
  await runFfmpeg(args, inputFiles);
  return outFile;
}

/**
 * Mux a separate video file and audio file into MP4 or MKV.
 * @returns {Promise<string>} the actual output path
 */
export async function muxTracks(videoFile, audioFile, outFile) {
  if (!hasFfmpeg()) throw new Error('FFmpeg is required to merge separate video and audio tracks');
  await fs.promises.mkdir(path.dirname(outFile), { recursive: true });
  const args = ['-y', '-i', videoFile, '-i', audioFile, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy'];
  if (/\.(mp4|mov|m4v)$/i.test(outFile)) args.push('-movflags', '+faststart');
  args.push(outFile);
  await runFfmpeg(args);
  return outFile;
}

function dashExtension(period) {
  return period.audioFiles.length || period.main.mimeType.endsWith('/webm') ? '.mkv' : '.mp4';
}

const dashInput = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,mpegts'];

async function remuxDashPeriod(period, dir, index, output, signal) {
  const combine = (files, track) => files.length === 1 ? files[0]
    : concatFiles(files, path.join(dir, 'dash-' + index + '-' + track + '.bin'), signal);
  const main = await combine(period.mainFiles, 'main');
  const args = ['-y', '-xerror', ...dashInput, '-i', main];
  if (period.audioFiles.length) {
    const audio = await combine(period.audioFiles, 'audio');
    args.push(...dashInput, '-i', audio, '-map', '0:v:0', '-map', '1:a:0');
  } else {
    args.push('-map', '0:v?', '-map', '0:a?');
  }
  await runFfmpeg([...args, '-c', 'copy', output], undefined, signal);
}

async function dashStreamSignature(file, signal) {
  const fields = 'codec_type,codec_name,extradata_hash,time_base,width,height,pix_fmt,sample_aspect_ratio,sample_rate,channels,channel_layout';
  const { stdout } = await execFileAsync(FFPROBE_BIN, [
    '-v', 'error', ...dashInput, '-show_data_hash', 'sha256', '-show_entries', 'stream=' + fields,
    '-of', 'json', file,
  ], { signal, windowsHide: true });
  const { streams } = JSON.parse(stdout);
  if (!streams?.length) throw new Error('DASH Period contains no playable streams');
  return JSON.stringify(streams);
}

export async function writeDashOutput(periods, dir, wantMux, reserve, signal) {
  const outputs = [];
  if (!wantMux) {
    for (const [index, period] of periods.entries()) {
      const suffix = periods.length > 1 ? '.part-' + (index + 1) : '';
      let extension = '.mp4';
      if (period.main.mimeType.endsWith('/webm')) extension = '.webm';
      if (period.main.mimeType === 'video/mp2t') extension = '.ts';
      outputs.push(await concatFiles(period.mainFiles, await reserve(extension, suffix), signal));
      if (period.audioFiles.length) {
        const audioExtension = period.audio.mimeType.endsWith('/webm') ? '.audio.webm' : '.audio.m4s';
        outputs.push(await concatFiles(period.audioFiles, await reserve(audioExtension, suffix), signal));
      }
    }
    return outputs;
  }

  if (periods.length === 1) {
    const [period] = periods;
    const output = await reserve(dashExtension(period));
    await remuxDashPeriod(period, dir, 1, output, signal);
    return [output];
  }
  const parts = [];
  for (const [index, period] of periods.entries()) {
    const file = path.join(dir, 'dash-period-' + (index + 1) + '.mkv');
    await remuxDashPeriod(period, dir, index + 1, file, signal);
    parts.push(file);
  }

  // Adjacent Periods can contain different codecs, stream layouts and time bases.
  // Joining independently initialized files is safe only with matching streams.
  let signature;
  let compatible = true;
  for (const part of parts) {
    try {
      const current = await dashStreamSignature(part, signal);
      signature ??= current;
      if (current !== signature) {
        compatible = false;
        break;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      compatible = false;
      break;
    }
  }
  if (compatible) {
    const list = path.join(dir, 'dash-periods.txt');
    await fs.promises.writeFile(list, parts.map(file => 'file ' + path.basename(file)).join('\n') + '\n');
    const output = await reserve('.mkv');
    await runFfmpeg([
      '-y', '-xerror', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', list,
      '-map', '0', '-c', 'copy', output,
    ], undefined, signal);
    return [output];
  }

  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted();
    const output = await reserve('.mkv', '.part-' + (index + 1));
    await fs.promises.copyFile(part, output);
    outputs.push(output);
  }
  return outputs;
}
