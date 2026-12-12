// ============================================================================
// util/wav.js — synthetic WAV generator (copyright-safe demo audio)
// Generates a 16-bit PCM WAV: a short sine-wave composition. Nothing sampled.
// ============================================================================

const SAMPLE_RATE = 44100;
const DURATION_SECONDS = 4;

// Frequencies that approximate a simple Tamil-film-style melody motif (original).
const NOTES = [261.63, 329.63, 392.00, 440.00, 523.25]; // C4 E4 G4 A4 C5

function generateSamples(seed) {
  // Deterministic pseudo-random from seed so the same song -> same audio.
  let state = seed >>> 0;
  function next() {
    state = (state * 1664525 + 1013904223) >>> 0;
    return (state >>> 8) / 0xffffff;
  }

  const total = SAMPLE_RATE * DURATION_SECONDS;
  const samples = new Float32Array(total);
  const noteIndex = seed % NOTES.length;
  const base = NOTES[noteIndex];
  const harmonic = base * 1.5;

  for (let i = 0; i < total; i++) {
    const t = i / SAMPLE_RATE;
    const vibrato = Math.sin(2 * Math.PI * 5.5 * t) * 0.02;
    const f = base * (1 + vibrato);
    let sample = 0.45 * Math.sin(2 * Math.PI * f * t);
    sample += 0.25 * Math.sin(2 * Math.PI * harmonic * t) * Math.exp(-t * 0.6);
    // Gentle decay + low-frequency warmth.
    sample *= 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t);
    sample += 0.05 * (next() - 0.5); // subtle noise (tape hiss)
    if (sample > 1) sample = 1;
    if (sample < -1) sample = -1;
    samples[i] = sample;
  }
  return samples;
}

function interleave16(samples) {
  const len = samples.length;
  const buf = Buffer.alloc(len * 2);
  for (let i = 0; i < len; i++) {
    let s = samples[i];
    if (s > 1) s = 1;
    if (s < -1) s = -1;
    const v = Math.round(s * 0x7fff);
    buf.writeInt16LE(v, i * 2);
  }
  return buf;
}

function writeWavHeader(byteCount) {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + byteCount, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(byteCount, 40);
  return buf;
}

export function generateWav(seed) {
  const samples = generateSamples(seed);
  const pcm = interleave16(samples);
  const header = writeWavHeader(pcm.length);
  return Buffer.concat([header, pcm]);
}

export function isValidWav(buffer) {
  if (buffer.length < 44) return false;
  return buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WAVE' &&
    buffer.toString('ascii', 12, 16) === 'fmt ';
}
