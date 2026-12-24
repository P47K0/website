/* Copyright (c) 2026 Patrick Koorevaar (koorevaar.com). MIT License, see LICENSE in https://github.com/P47K0/website */
/* koorevaar.com/music: puts a generated track under a video, entirely in the browser.
   The video file is never uploaded. The video stream is copied as it is (no re-encoding, so no quality loss and it is
   fast); only the sound is mixed and encoded again. Uses mediabunny (MPL-2.0, self-hosted next to this file). */
import { Input, Output, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS, EncodedVideoPacketSource, AudioBufferSource, AudioBufferSink, EncodedPacketSink, canEncodeAudio } from './mediabunny.min.mjs';

// This is for short videos. iPhone and iPad kill a tab that uses too much memory, so their limits start lower (raise them once tried).
export const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const MAX_SECONDS = IOS ? 300 : 600;
export const MAX_BYTES = (IOS ? 300 : 1024) * 1024 * 1024;
const RATE = 48000;
// Only what phones and cameras record, and what plays everywhere (QuickTime, iPhone Photos, WhatsApp, Instagram). VP9 and AV1
// fit in an MP4 too, but many players refuse them, so the result would look fine here and fail on the phone.
const VIDEO_CODECS = { avc: 'H.264', hevc: 'H.265 (HEVC)' };
export const refusal = codec => 'This video uses ' + String(codec).toUpperCase() + ', which many players cannot play inside an MP4. Use a video recorded as H.264 or H.265 (the normal setting on phones and cameras), in an MP4 or MOV file.';

// Reads what is needed to decide whether the file can be used.
export async function probe(file) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const v = await input.getPrimaryVideoTrack();
    if (!v) throw new Error('This file has no video.');
    const a = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    const codec = await v.getCodec();
    const fmt = new Mp4OutputFormat({ fastStart: 'in-memory' });
    return { duration, hasAudio: !!a, codec, copyable: codec in VIDEO_CODECS && fmt.getSupportedVideoCodecs().includes(codec), format: VIDEO_CODECS[codec] || codec, width: v.displayWidth, height: v.displayHeight };
  } finally { input.dispose(); }
}

// Mixes the video's own sound (volume `videoGain`) with the track (volume `musicGain`, repeated when shorter, faded out at the
// end of the video) in pieces of 30 s, so a long video never needs a whole-length buffer. Yields stereo AudioBuffers in order.
const SEG = 30;
const SOFT_CLIP = (() => { const n = 4097, c = new Float32Array(n); for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1, a = Math.abs(x); c[i] = Math.sign(x) * (a < 0.8 ? a : 0.8 + 0.18 * Math.tanh((a - 0.8) / 0.18)); } return c; })();
async function* mixSegments(aTrack, duration, music, musicGain, videoGain) {
  const sink = aTrack && videoGain > 0 ? new AudioBufferSink(aTrack) : null;
  const fadeMusic = Math.abs(music.duration - duration) > 0.2;   // the track has its own fade-out, else fade over 2 s
  const f = Math.min(2, duration / 4);
  for (let s0 = 0; s0 < duration; s0 += SEG) {
    if (duration - s0 < 0.001) break;
    const len = Math.min(SEG, duration - s0), ctx = new OfflineAudioContext(2, Math.round(len * RATE), RATE);
    // a soft clip without latency (a compressor's look-ahead would leave a gap at the start of every piece), so the sum of
    // video sound and music does not clip
    const bus = ctx.createWaveShaper(); bus.curve = SOFT_CLIP;
    bus.connect(ctx.destination);
    if (sink) {
      const g = ctx.createGain(); g.gain.value = videoGain; g.connect(bus);
      for await (const { buffer, timestamp } of sink.buffers(Math.max(0, s0 - 0.5), s0 + len)) {
        const src = ctx.createBufferSource(), ch = Math.min(2, buffer.numberOfChannels);
        const chunk = new AudioBuffer({ length: buffer.length, numberOfChannels: ch, sampleRate: buffer.sampleRate });
        for (let c = 0; c < ch; c++) chunk.copyToChannel(buffer.getChannelData(c), c);
        src.buffer = chunk; src.connect(g);
        const at = timestamp - s0;
        if (at >= 0) src.start(at); else if (-at < chunk.duration) src.start(0, -at);   // a chunk that starts before this piece
      }
    }
    if (musicGain > 0) {
      const mg = ctx.createGain(); mg.gain.value = musicGain; mg.connect(bus);
      const src = ctx.createBufferSource(); src.buffer = music; src.loop = true; src.connect(mg); src.start(0, s0 % music.duration);
      // fade-out over the last f seconds of the video, computed from the position in the whole video (a piece can be shorter than f)
      const vol = t => musicGain * (fadeMusic ? Math.min(1, Math.max(0.0001, (duration - t) / f)) : 1);
      mg.gain.setValueAtTime(vol(s0), 0);
      if (fadeMusic && s0 + len > duration - f) {
        const a = Math.max(s0, duration - f);
        mg.gain.setValueAtTime(vol(a), a - s0); mg.gain.linearRampToValueAtTime(vol(s0 + len), len);
      }
    }
    yield await ctx.startRendering();
  }
}

// -> { blob, audioCodec }. `music` is an AudioBuffer. Volumes are 0..1.
export async function addMusic(file, music, { musicGain = 0.35, videoGain = 1, onProgress = () => {} } = {}) {
  if (file.size > MAX_BYTES) throw new Error('This video is larger than ' + (IOS ? '300 MB' : '1 GB') + '. This tool is for short videos.');
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error('This file has no video.');
    const at = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    if (duration > MAX_SECONDS) throw new Error('This video is longer than ' + (IOS ? '5' : '10') + ' minutes. This tool is for short videos.');
    const vcodec = await vt.getCodec(), fmt = new Mp4OutputFormat({ fastStart: 'in-memory' });
    if (!(vcodec in VIDEO_CODECS) || !fmt.getSupportedVideoCodecs().includes(vcodec)) throw new Error(refusal(vcodec));
    // AAC everywhere: natively where the browser can encode it (Chrome, Edge, newer Safari), else with the small encoder
    // module (loaded only then); Opus is the last resort.
    let acodec = null;
    const can = c => canEncodeAudio(c, { numberOfChannels: 2, sampleRate: RATE, bitrate: 192000 });
    if (await can('aac')) acodec = 'aac';
    else {
      try { const m = await import('./aac-encoder.min.mjs'); m.registerAacEncoder(); if (await can('aac')) acodec = 'aac'; } catch (e) {}
      if (!acodec && await can('opus')) acodec = 'opus';
    }
    if (!acodec) throw new Error('This browser cannot encode audio for a video. Try Chrome, Edge or Safari.');
    // The video's own sound can only be mixed in when the browser can decode it.
    const keepOriginal = !!at && videoGain > 0 && await at.canDecode();
    const lostSound = !!at && videoGain > 0 && !keepOriginal;

    onProgress(0.02);

    const target = new BufferTarget(), output = new Output({ format: fmt, target });
    const vsrc = new EncodedVideoPacketSource(vcodec), asrc = new AudioBufferSource({ codec: acodec, bitrate: 192000 });
    output.addVideoTrack(vsrc, { rotation: await vt.getRotation() });
    output.addAudioTrack(asrc);
    await output.start();
    const decoderConfig = await vt.getDecoderConfig();
    // the bar follows whichever of the two (video copy, sound) is behind
    let vDone = 0, aDone = 0;
    const report = () => onProgress(0.03 + 0.95 * Math.min(vDone, aDone));
    const copyVideo = async () => {
      const sink = new EncodedPacketSink(vt); let first = true;
      for await (const p of sink.packets()) {
        await vsrc.add(p, first ? { decoderConfig } : undefined); first = false;
        vDone = Math.min(1, p.timestamp / duration); report();
      }
      vsrc.close();
    };
    const addAudio = async () => { for await (const seg of mixSegments(keepOriginal ? at : null, duration, music, musicGain, videoGain)) { await asrc.add(seg); aDone = Math.min(1, (aDone * duration + seg.duration) / duration); report(); } asrc.close(); };
    try { await Promise.all([copyVideo(), addAudio()]); } catch (e) { try { await output.cancel(); } catch (e2) {} throw e; }
    await output.finalize();
    onProgress(1);
    return { blob: new Blob([target.buffer], { type: 'video/mp4' }), audioCodec: acodec, duration, lostSound };
  } finally { input.dispose(); }
}
