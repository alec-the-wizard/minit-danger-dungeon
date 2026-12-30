// Composes and inlines the background music loop.
//
//   node tools/gen-music.mjs
//
// "Corridor of Bones" -- an original dark-fantasy dungeon loop written for
// Danger Dungeon and synthesised here from scratch (no samples, no downloads):
// driving low bass, a minor-key bell melody, plucked harp arpeggios, a brooding
// pad and taiko-like drums. 16 bars at 112 BPM = 34.29 s, so a 50-70 second run
// hears it roughly twice.
//
// The loop is rendered as 16 kHz mono and G.711 mu-law encoded (8-bit
// logarithmic) so it travels inside the JS bundle as base64 text and is decoded
// to an AudioBuffer in src/audio.js -- the sandbox forbids fetch() and network
// assets, and an <audio> element is unreliable on iOS.
//
// Everything is written modulo the loop length, so note tails and echoes that
// pass the end wrap around to the start: the loop is seamless by construction.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_RATE = 16000;
const PEAK = 0.82;
const BPM = 112;
const BEAT = 60 / BPM;
const BARS = 16;
const TOTAL_SEC = BARS * 4 * BEAT;
const N = Math.round(TOTAL_SEC * OUT_RATE);
console.log(`  composing "Corridor of Bones": ${BPM} BPM, ${BARS} bars, ${TOTAL_SEC.toFixed(2)}s`);

const buf = new Float64Array(N);
const tanh = Math.tanh;

/* ---- helpers ---------------------------------------------------------- */
const midi = (m) => 440 * Math.pow(2, (m - 69) / 12);
const sec = (beats) => beats * BEAT;

let noiseSeed = 0x1234567;
function rand() {
	noiseSeed = (noiseSeed * 1664525 + 1013904223) >>> 0;
	return noiseSeed / 4294967296;
}

/** RBJ biquad low-pass, in place. */
function lowpass(x, cutoff, q = 0.707) {
	const w0 = (2 * Math.PI * Math.min(cutoff, OUT_RATE * 0.45)) / OUT_RATE;
	const alpha = Math.sin(w0) / (2 * q);
	const b0 = (1 - Math.cos(w0)) / 2, b1 = 1 - Math.cos(w0), b2 = (1 - Math.cos(w0)) / 2;
	const a0 = 1 + alpha, a1 = -2 * Math.cos(w0), a2 = 1 - alpha;
	let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
	for (let i = 0; i < x.length; i++) {
		const xi = x[i];
		const yi = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
		x2 = x1; x1 = xi; y2 = y1; y1 = yi;
		x[i] = yi;
	}
	return x;
}

function highpass(x, cutoff) {
	const w0 = (2 * Math.PI * Math.min(cutoff, OUT_RATE * 0.45)) / OUT_RATE;
	const alpha = Math.sin(w0) / (2 * 0.707);
	const b0 = (1 + Math.cos(w0)) / 2, b1 = -(1 + Math.cos(w0)), b2 = (1 + Math.cos(w0)) / 2;
	const a0 = 1 + alpha, a1 = -2 * Math.cos(w0), a2 = 1 - alpha;
	let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
	for (let i = 0; i < x.length; i++) {
		const xi = x[i];
		const yi = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
		x2 = x1; x1 = xi; y2 = y1; y1 = yi;
		x[i] = yi;
	}
	return x;
}

function bandpass(x, cutoff, q = 1.2) {
	// two cascaded one-pole approximations are enough for noise bursts
	lowpass(x, cutoff, q);
	highpass(x, cutoff * 0.45);
	return x;
}

const WAVES = {
	sine: { partials: [[1, 1]], norm: 1 },
	tri: { partials: Array.from({ length: 9 }, (_, i) => { const k = i * 2 + 1; return [k, (((k - 1) / 2) % 2 ? -1 : 1) / (k * k)]; }), norm: 1.1 },
	square: { partials: Array.from({ length: 14 }, (_, i) => { const k = i * 2 + 1; return [k, 1 / k]; }), norm: 0.8 },
	saw: { partials: Array.from({ length: 16 }, (_, i) => { const k = i + 1; return [k, (k % 2 ? 1 : -1) / k]; }), norm: 0.62 },
	bell: {
		partials: [[1, 1, 1], [2, 0.32, 1.7], [2.76, 0.3, 2.1], [5.4, 0.12, 3.4], [8.93, 0.05, 4.6]],
		norm: 0.72,
	},
	organ: { partials: [[1, 1], [2, 0.5], [3, 0.28], [4, 0.15], [6, 0.08]], norm: 0.85 },
};

/**
 * Add one note into the loop buffer. Times are seconds; anything past the end
 * of the loop wraps around so the seam stays continuous.
 */
function addNote(startSec, durSec, freq, opts = {}) {
	const {
		wave = 'tri', amp = 0.1, attack = 0.006, hold = 1, decay = 0, release = 0.08,
		vibrato = 0, vibratoRate = 5.2, bendTo = 0, bendTime = 0.1,
		echo = 0, echoGain = 0, echoCount = 0, lp = 0, lpQ = 0.707, hp = 0,
		shapeDecay = 0,
	} = opts;
	const w = WAVES[wave];
	const limit = OUT_RATE * 0.46;
	const parts = w.partials.filter(([k]) => freq * k < limit);
	const total = durSec + release;
	const n = Math.floor(total * OUT_RATE);
	const dry = new Float64Array(n);
	const decayMul = shapeDecay || (wave === 'bell' ? 1 : 0);
	let phase = 0;
	for (let i = 0; i < n; i++) {
		const t = i / OUT_RATE;
		// envelope
		let env;
		if (t < attack) { env = t / attack; }
		else if (t < durSec) { env = decay > 0 ? 1 - 0.38 * Math.min(1, (t - attack) / decay) : 1; }
		else { env = (decay > 0 ? 0.62 : 1) * Math.max(0, 1 - (t - durSec) / release); }
		// pitch modulation
		let f = freq;
		if (bendTime > 0) {
			const bt = Math.min(1, t / bendTime);
			f = freq * Math.pow(2, (bendTo * bt) / 12);
		}
		if (vibrato) { f *= 1 + vibrato * Math.sin(2 * Math.PI * vibratoRate * t); }
		phase += (2 * Math.PI * f) / OUT_RATE;
		let s = 0;
		for (let p = 0; p < parts.length; p++) {
			const part = parts[p];
			const k = part[0];
			const c = part[1];
			const dm = part[2] ? Math.exp(-t * (part[2] - 1) * 4.5) : 1;
			const sd = decayMul ? Math.exp(-t * decayMul * 3.2) : 1;
			s += c * dm * sd * Math.sin(k * phase);
		}
		dry[i] = s * w.norm * env * amp;
	}
	if (lp) { lowpass(dry, lp, lpQ); }
	if (hp) { highpass(dry, hp); }
	const start = Math.round(startSec * OUT_RATE);
	const addAt = (offsetSec, gain) => {
		const s0 = ((start + Math.round(offsetSec * OUT_RATE)) % N + N) % N;
		for (let i = 0; i < n; i++) {
			buf[(s0 + i) % N] += dry[i] * gain;
		}
	};
	addAt(0, 1);
	for (let k = 1; k <= echoCount; k++) {
		addAt(echo * k, Math.pow(echoGain, k));
	}
}

/** Percussive noise burst. */
function addNoise(startSec, durSec, opts = {}) {
	const { amp = 0.1, cutoff = 2500, q = 1.0, hp = 0, decay = 12, attack = 0.002, kind = 'band' } = opts;
	const n = Math.floor(durSec * OUT_RATE);
	const dry = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const t = i / OUT_RATE;
		const env = Math.min(1, t / attack) * Math.exp(-t * decay);
		dry[i] = (rand() * 2 - 1) * env * amp;
	}
	if (kind === 'high') { highpass(dry, cutoff); } else if (kind === 'low') { lowpass(dry, cutoff, q); } else { bandpass(dry, cutoff, q); }
	const s0 = ((Math.round(startSec * OUT_RATE) % N) + N) % N;
	for (let i = 0; i < n; i++) { buf[(s0 + i) % N] += dry[i]; }
}

/** Sine with a falling pitch -- kick / tom / thud. */
function addThump(startSec, f0, f1, durSec, amp, opts = {}) {
	const { drop = 0.06, decay = 9, click = 0 } = opts;
	const n = Math.floor(durSec * OUT_RATE);
	const s0 = ((Math.round(startSec * OUT_RATE) % N) + N) % N;
	let phase = 0;
	for (let i = 0; i < n; i++) {
		const t = i / OUT_RATE;
		const f = f1 + (f0 - f1) * Math.exp(-t / drop);
		phase += (2 * Math.PI * f) / OUT_RATE;
		const env = Math.min(1, t / 0.002) * Math.exp(-t * decay);
		const s = tanh(Math.sin(phase) * 1.4) * env * amp;
		buf[(s0 + i) % N] += s;
		if (click && t < 0.012) { buf[(s0 + i) % N] += (rand() * 2 - 1) * click * (1 - t / 0.012); }
	}
}

/* ---- arrangement ------------------------------------------------------ */
const CHORDS = ['Dm', 'Dm', 'Bb', 'Bb', 'Gm', 'Gm', 'A', 'A', 'Dm', 'Dm', 'Bb', 'Bb', 'Gm', 'Gm', 'A', 'A'];
const CHORD = {
	Dm: { bass: 38, tones: [50, 57, 62, 65, 69, 74], pad: [50, 57, 62, 65] },
	Bb: { bass: 34, tones: [53, 58, 62, 65, 70, 74], pad: [46, 53, 58, 62, 65] },
	Gm: { bass: 31, tones: [55, 58, 62, 67, 70, 74], pad: [43, 50, 55, 58, 62] },
	A: { bass: 33, tones: [57, 61, 64, 69, 73, 76], pad: [45, 52, 57, 61, 64] },
};

// Melody: [bar, eighthIndex, midi, lengthInEighths]
const MELODY_A = [
	[0, 0, 69, 1], [0, 1, 74, 1], [0, 2, 77, 1], [0, 3, 81, 1], [0, 4, 79, 1], [0, 5, 77, 1], [0, 6, 76, 1], [0, 7, 74, 1],
	[1, 0, 77, 1], [1, 1, 76, 1], [1, 2, 74, 1], [1, 3, 69, 1], [1, 4, 74, 3],
	[2, 0, 70, 1], [2, 1, 74, 1], [2, 2, 77, 1], [2, 3, 82, 1], [2, 4, 81, 1], [2, 5, 79, 1], [2, 6, 77, 1], [2, 7, 74, 1],
	[3, 0, 77, 1], [3, 1, 76, 1], [3, 2, 74, 1], [3, 3, 70, 1], [3, 4, 74, 3],
	[4, 0, 67, 1], [4, 1, 70, 1], [4, 2, 74, 1], [4, 3, 79, 1], [4, 4, 77, 1], [4, 5, 76, 1], [4, 6, 74, 1], [4, 7, 70, 1],
	[5, 0, 72, 1], [5, 1, 70, 1], [5, 2, 69, 1], [5, 3, 67, 1], [5, 4, 70, 1], [5, 5, 69, 1], [5, 6, 67, 2],
	[6, 0, 69, 1], [6, 1, 73, 1], [6, 2, 76, 1], [6, 3, 81, 1], [6, 4, 79, 1], [6, 5, 77, 1], [6, 6, 76, 1], [6, 7, 73, 1],
	[7, 0, 74, 1], [7, 1, 76, 1], [7, 2, 73, 1], [7, 3, 69, 1], [7, 4, 69, 3],
];
const MELODY_B = [
	[8, 0, 69, 1], [8, 1, 74, 1], [8, 2, 77, 1], [8, 3, 81, 1], [8, 4, 79, 1], [8, 5, 81, 1], [8, 6, 82, 1], [8, 7, 81, 1],
	[9, 0, 77, 1], [9, 1, 76, 1], [9, 2, 74, 1], [9, 3, 69, 1], [9, 4, 74, 2], [9, 6, 77, 1], [9, 7, 74, 1],
	[10, 0, 70, 1], [10, 1, 74, 1], [10, 2, 77, 1], [10, 3, 82, 1], [10, 4, 84, 1], [10, 5, 82, 1], [10, 6, 81, 1], [10, 7, 77, 1],
	[11, 0, 79, 1], [11, 1, 77, 1], [11, 2, 76, 1], [11, 3, 74, 1], [11, 4, 77, 3],
	[12, 0, 67, 1], [12, 1, 70, 1], [12, 2, 74, 1], [12, 3, 79, 1], [12, 4, 81, 1], [12, 5, 79, 1], [12, 6, 77, 1], [12, 7, 74, 1],
	[13, 0, 76, 1], [13, 1, 74, 1], [13, 2, 72, 1], [13, 3, 70, 1], [13, 4, 69, 1], [13, 5, 67, 1], [13, 6, 69, 1], [13, 7, 72, 1],
	[14, 0, 69, 1], [14, 1, 73, 1], [14, 2, 76, 1], [14, 3, 81, 1], [14, 4, 79, 1], [14, 5, 77, 1], [14, 6, 76, 1], [14, 7, 73, 1],
	[15, 0, 74, 1], [15, 1, 76, 1], [15, 2, 73, 1], [15, 3, 69, 1], [15, 4, 73, 1], [15, 5, 76, 1], [15, 6, 73, 1], [15, 7, 76, 1],
];

// --- pad: brooding chord bed -------------------------------------------------
for (let bar = 0; bar < BARS; bar++) {
	const ch = CHORD[CHORDS[bar]];
	for (const m of ch.pad) {
		addNote(sec(bar * 4), sec(3.6), midi(m), {
			wave: 'saw', amp: 0.028, attack: 0.22, release: 0.5, lp: 760, lpQ: 0.8,
			vibrato: 0.0025, vibratoRate: 4.2,
		});
		addNote(sec(bar * 4), sec(3.6), midi(m + 12), {
			wave: 'tri', amp: 0.018, attack: 0.3, release: 0.5, vibrato: 0.003,
		});
	}
}

// --- harp arpeggio: sixteenth-note ostinato ----------------------------------
const ARP_ORDER = [0, 1, 2, 3, 4, 3, 2, 1, 0, 1, 2, 3, 5, 4, 3, 2];
for (let bar = 0; bar < BARS; bar++) {
	const ch = CHORD[CHORDS[bar]];
	const lift = bar >= 8 ? 1.0 : 0.85;
	for (let s = 0; s < 16; s++) {
		const m = ch.tones[ARP_ORDER[s]] + (bar >= 8 && s % 4 === 3 ? 12 : 0);
		addNote(sec(bar * 4 + s * 0.25), 0.11, midi(m), {
			wave: 'tri', amp: 0.052 * lift * (s % 4 === 0 ? 1.25 : 1), attack: 0.003, release: 0.16,
			echo: sec(0.75), echoGain: 0.3, echoCount: 2, decay: 0.045,
		});
	}
}

// --- bass: driving eighth notes with octave/fifth movement -------------------
const BASS_STEPS = [0, 0, 12, 0, 0, 7, 12, 7];
for (let bar = 0; bar < BARS; bar++) {
	const root = CHORD[CHORDS[bar]].bass;
	for (let s = 0; s < 8; s++) {
		const m = root + BASS_STEPS[s];
		const accent = (s === 0 || s === 4) ? 1.15 : 0.9;
		addNote(sec(bar * 4 + s * 0.5), sec(0.38), midi(m), {
			wave: 'saw', amp: 0.2 * accent, attack: 0.004, release: 0.06, decay: 0.05, lp: 420, lpQ: 1.3,
		});
		addNote(sec(bar * 4 + s * 0.5), sec(0.36), midi(m), {
			wave: 'square', amp: 0.07 * accent, attack: 0.004, release: 0.05, lp: 300, lpQ: 0.9,
		});
	}
	addNote(sec(bar * 4), sec(3.7), midi(root - 0), { wave: 'sine', amp: 0.16, attack: 0.03, release: 0.2 });
}

// --- melody: bell-pluck lead with dotted-eighth echoes ------------------------
function playMelody(list, gainMul) {
	for (const [bar, eighth, m, len] of list) {
		const t = sec(bar * 4 + eighth * 0.5);
		const dur = sec(len * 0.5) * 0.82;
		addNote(t, dur, midi(m), {
			wave: 'tri', amp: 0.2 * gainMul, attack: 0.004, release: 0.14, decay: 0.07,
			vibrato: 0.006, vibratoRate: 5.4, echo: sec(0.75), echoGain: 0.3, echoCount: 3,
		});
		addNote(t, dur * 0.7, midi(m + 12), {
			wave: 'bell', amp: 0.055 * gainMul, attack: 0.002, release: 0.22,
			echo: sec(0.75), echoGain: 0.34, echoCount: 3,
		});
	}
}
playMelody(MELODY_A, 1.0);
playMelody(MELODY_B, 1.05);
// a quiet octave-below counter line in the second half for lift
for (const [bar, eighth, m, len] of MELODY_B) {
	if (eighth % 2 === 0) {
		addNote(sec(bar * 4 + eighth * 0.5) + 0.012, sec(len * 0.5) * 0.7, midi(m - 12), {
			wave: 'organ', amp: 0.035, attack: 0.03, release: 0.18, lp: 1800,
		});
	}
}

// --- percussion --------------------------------------------------------------
const KICK = [[0, 1.0], [6, 0.7], [8, 0.9], [11, 0.6]];
for (let bar = 0; bar < BARS; bar++) {
	const barBeats = bar * 4;
	for (const [step, v] of KICK) {
		addThump(sec(barBeats + step * 0.25), 150, 46, 0.3, 0.4 * v, { drop: 0.045, decay: 10, click: 0.05 * v });
	}
	// backbeat: snare-ish burst on beats 2 and 4
	for (const step of [4, 12]) {
		addNoise(sec(barBeats + step * 0.25), 0.16, { amp: 0.14, cutoff: 1900, q: 0.9, decay: 18 });
		addThump(sec(barBeats + step * 0.25), 190, 150, 0.09, 0.1, { drop: 0.02, decay: 26 });
	}
	// eighth-note shaker / hat
	for (let s = 0; s < 16; s += 2) {
		addNoise(sec(barBeats + s * 0.25), 0.05, {
			amp: (s % 4 === 2 ? 0.05 : 0.032), cutoff: 5600, decay: 60, kind: 'high',
		});
	}
	// fills at the end of each 8-bar half
	if (bar === 7 || bar === 15) {
		const hits = [[12, 120, 78, 0.28], [13, 108, 68, 0.3], [14, 96, 58, 0.34], [15, 82, 48, 0.38]];
		for (const [step, f0, f1, amp] of hits) {
			addThump(sec(barBeats + step * 0.25), f0, f1, 0.26, amp, { drop: 0.05, decay: 11 });
		}
	}
}
// low impact + rising breath into bar 9
addThump(sec(32), 120, 38, 0.7, 0.42, { drop: 0.12, decay: 6 });
addNoise(sec(32), 1.1, { amp: 0.06, cutoff: 4200, decay: 4.5, kind: 'high' });
addThump(0, 120, 38, 0.7, 0.36, { drop: 0.12, decay: 6 });
// quiet room tone so the loop never drops to dead silence between phrases
for (let i = 0; i < N; i++) {
	buf[i] += Math.sin((2 * Math.PI * 55 * i) / OUT_RATE) * 0.012
		+ Math.sin((2 * Math.PI * 110 * i) / OUT_RATE + 1.3) * 0.006;
}

/* ---- master: gentle glue, normalise, encode -------------------------------- */
let peak = 0;
for (let i = 0; i < N; i++) { peak = Math.max(peak, Math.abs(buf[i])); }
const drive = 1.05 / Math.max(peak, 1e-6);
for (let i = 0; i < N; i++) { buf[i] = tanh(buf[i] * drive) * 0.92; }
peak = 0;
let rms = 0;
for (let i = 0; i < N; i++) { peak = Math.max(peak, Math.abs(buf[i])); rms += buf[i] * buf[i]; }
const gain = PEAK / peak;
rms = Math.sqrt(rms / N) * gain;
for (let i = 0; i < N; i++) { buf[i] *= gain; }
console.log(`  mix: peak ${PEAK.toFixed(2)}, RMS ${rms.toFixed(3)}`);

function muLawEncode(sample) {
	const BIAS = 0x84, CLIP = 32635;
	let s = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
	let sign = (s >> 8) & 0x80;
	if (sign) { s = -s; }
	if (s > CLIP) { s = CLIP; }
	s += BIAS;
	let exponent = 7;
	for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; exponent--, mask >>= 1);
	const mantissa = (s >> (exponent + 3)) & 0x0f;
	return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function muLawDecode(u) {
	u = ~u & 0xff;
	const sign = u & 0x80, exponent = (u >> 4) & 0x07, mantissa = u & 0x0f;
	const s = (((mantissa << 3) + 0x84) << exponent) - 0x84;
	return (sign ? -s : s) / 32768;
}

const encoded = Buffer.alloc(N);
for (let i = 0; i < N; i++) { encoded[i] = muLawEncode(buf[i]); }

// seam quality: wrap-around step vs the distribution of ordinary steps
const steps = [];
for (let i = 1; i < N; i++) { steps.push(Math.abs(buf[i] - buf[i - 1])); }
steps.sort((a, b) => a - b);
const p95 = steps[Math.floor(steps.length * 0.95)];
const seam = Math.abs(buf[N - 1] - buf[0]);
console.log(`  loop seam ${seam.toFixed(4)} vs p95 adjacent step ${p95.toFixed(4)} -> ` +
	(seam <= p95 ? 'continuous' : 'AUDIBLE SEAM'));

let err = 0, sig = 0;
for (let i = 0; i < N; i++) {
	const d = muLawDecode(encoded[i]) - buf[i];
	err += d * d; sig += buf[i] * buf[i];
}
const snr = 20 * Math.log10(Math.sqrt(sig / N) / Math.sqrt(err / N));
console.log(`  mu-law round trip: ${snr.toFixed(1)} dB SNR`);

const b64 = encoded.toString('base64');
await mkdir(join(ROOT, 'src', 'assets'), { recursive: true });
await writeFile(join(ROOT, 'src', 'assets', 'music.js'),
	`// GENERATED by tools/gen-music.mjs -- do not edit by hand.\n` +
	`// "Corridor of Bones": original Danger Dungeon music, synthesised in gen-music.mjs.\n` +
	`// Mono ${OUT_RATE} Hz, G.711 mu-law, decoded by muLawDecode() in ../audio.js.\n` +
	`export const MUSIC_RATE = ${OUT_RATE};\n` +
	`export const MUSIC_MULAW_BASE64 =\n  '${b64}';\n`);

console.log(`  wrote src/assets/music.js - mono ${OUT_RATE} Hz, ${(N / OUT_RATE).toFixed(1)}s, ` +
	`${(b64.length / 1024).toFixed(0)} KB of base64 (${(encoded.length / 1024).toFixed(0)} KB decoded)`);
