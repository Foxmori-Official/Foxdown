import { createHash } from 'node:crypto';
import { filterAdSegments, parseCustomRange } from './selector.js';

function byteRange(range) {
  if (!range) return null;
  const match = /^(\d+)-(\d+)$/.exec(range);
  if (!match) throw new Error('Invalid DASH byte range');
  const first = Number(match[1]);
  const last = Number(match[2]);
  return [first, last - first + 1];
}

function trackPlan(rep, prefix, live, adKeywords) {
  const segments = rep.segments.map((segment, index) => {
    const position = segment.time ?? segment.number;
    return {
      index,
      seq: position ?? index,
      manifestKey: live && position != null ? String(position) : JSON.stringify([segment.url, segment.mediaRange, live ? null : index]),
      uri: segment.url,
      duration: segment.duration || 0,
      byterange: byteRange(segment.mediaRange),
    };
  });
  return {
    prefix,
    key: rep.trackKey,
    mimeType: rep.mimeType,
    init: rep.initUrl ? { uri: rep.initUrl, byterange: byteRange(rep.initRange) } : null,
    segments: filterAdSegments(segments, adKeywords),
  };
}

function retainRepresentation(candidates, saved, select, pickVariant) {
  if (saved) {
    const representation = candidates.find(item => item.trackKey === saved.key);
    if (!representation) throw new Error('Previously selected DASH representation is unavailable in this Period');
    return representation;
  }
  return pickVariant(candidates, select);
}

export function planDashPeriods(mpd, savedPeriods, options, pickVariant, recordingLive) {
  const periods = [];
  let selectedResolution = Object.values(savedPeriods)[0]?.variant?.resolution;
  for (const period of mpd.periods) {
    const { representations, audioRepresentations } = period;
    const id = createHash('sha256').update(period.key).digest('hex').slice(0, 24);
    const saved = savedPeriods[id];
    if (mpd.live && !representations.some(track => track.segments.length) &&
        !audioRepresentations.some(track => track.segments.length)) continue;
    const video = representations.length > 0;
    const candidates = (video ? representations : audioRepresentations).map(rep => ({
      ...rep, resolution: rep.width && rep.height ? rep.width + 'x' + rep.height : '',
    }));
    let selection = options.select;
    if (selectedResolution && selection && !/^(?:best|worst|\d+|\d+p|\d+x\d+)$/i.test(selection) &&
        !selection.includes('=') && !candidates.some(item => item.id === selection)) {
      selection = selectedResolution;
    }
    const variant = retainRepresentation(candidates, saved?.main, selection, pickVariant);
    if (!variant) throw new Error('DASH Period has no matching media representation');
    selectedResolution ||= variant.resolution;
    const audio = video ? retainRepresentation(audioRepresentations, saved?.audio, 'best', pickVariant) : null;
    if (!mpd.live && (!variant.segments.length || (audio && !audio.segments.length))) {
      throw new Error('DASH Period has an empty media representation');
    }
    const main = trackPlan(variant, 'dash-' + id + '-main_', recordingLive, options.adKeywords);
    periods.push({
      id, start: period.start, variant, main,
      audio: audio ? trackPlan(audio, 'dash-' + id + '-audio_', recordingLive, options.adKeywords) : null,
    });
  }
  if (!recordingLive && options.customRange) limitDashPeriods(periods, options.customRange);
  return periods.filter(period => period.main.segments.length);
}

function limitDashPeriods(periods, range) {
  const [start, end] = parseCustomRange(range, periods.flatMap(period => period.main.segments));
  let preceding = 0;
  for (const { main, audio } of periods) {
    const from = Math.max(0, start - preceding);
    const to = Math.max(0, Math.min(main.segments.length, end - preceding));
    preceding += main.segments.length;
    const source = main.segments;
    main.segments = source.slice(from, to);
    if (audio && main.segments.length && (from > 0 || to < source.length)) {
      const duration = (sum, segment) => sum + segment.duration;
      const first = source.slice(0, from).reduce(duration, 0);
      const last = first + main.segments.reduce(duration, 0);
      if (last === first || audio.segments.every(segment => !segment.duration)) {
        throw new Error('DASH segment durations are required to trim separate audio');
      }
      let position = 0;
      audio.segments = audio.segments.filter(segment => {
        const beginning = position;
        position += segment.duration;
        return beginning < last && position > first;
      });
    }
  }
}

// Earlier releases keyed downloads by URL alone. Reuse only unambiguous
// whole-resource downloads from a single static Period.
export function migrateDashSegments(previous, periods) {
  const matches = new Map();
  for (const { main, audio } of periods) {
    for (const track of [main, audio].filter(Boolean)) {
      for (const segment of track.segments) {
        const key = (track === audio ? 'audio_' : '') + segment.uri;
        if (Object.hasOwn(previous, key)) {
          const match = { track, segment };
          matches.set(key, matches.has(key) || segment.byterange ? null : match);
        }
      }
    }
  }
  const segments = {};
  for (const [oldKey, match] of matches) {
    if (!match) continue;
    const { track, segment } = match;
    segments[track.prefix + segment.manifestKey] = { ...previous[oldKey], idx: segment.seq, track: track.prefix };
  }
  return segments;
}
