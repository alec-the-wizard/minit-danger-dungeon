/* ==========================================================================
   Audio.

   Everything the game makes noise with lives here, on one AudioContext:

     * the music loop ("Corridor of Bones"), decoded from the mu-law bytes
       tools/gen-music.mjs inlined into src/assets/music.js; and
     * every sound effect, synthesised on the spot from oscillators and noise:
       sword swishes, blocks, the blue/red monster cues, hits, level-ups.

   Two buses hang off the master gain so the `sound` and `music` config values
   can be honoured independently. Nothing is played before a real gesture has
   unlocked the context (see index.html for the host-side audio repair).
   ========================================================================== */
import { registerAudioContext } from '@minit-games/sdk';
import { MUSIC_RATE, MUSIC_MULAW_BASE64 } from './assets/music.js';

/** G.711 mu-law. Mirrors muLawEncode() in tools/gen-music.mjs. */
function muLawDecode(u) {
	u = ~u & 0xff;
	const sign = u & 0x80, exponent = (u >> 4) & 0x07, mantissa = u & 0x0f;
	const s = (((mantissa << 3) + 0x84) << exponent) - 0x84;
	return (sign ? -s : s) / 32768;
}

export function createAudio({ sound = true, music = true } = {}) {
	const Ctx = window.AudioContext || window.webkitAudioContext;
	if (!Ctx) { return nullAudio(); }

	const ctx = new Ctx();
	registerAudioContext(ctx);

	const master = ctx.createGain();
	master.gain.value = 1;
	master.connect(ctx.destination);

	const sfxBus = ctx.createGain();
	sfxBus.gain.value = sound ? 0.9 : 0;
	sfxBus.connect(master);

	const musicBus = ctx.createGain();
	musicBus.gain.value = 0;                 // faded in once the loop starts
	musicBus.connect(master);

	// Decode the inlined loop once; the buffer is reused for the whole session.
	const bytes = atob(MUSIC_MULAW_BASE64);
	const buffer = ctx.createBuffer(1, bytes.length, MUSIC_RATE);
	const channel = buffer.getChannelData(0);
	for (let i = 0; i < bytes.length; i++) { channel[i] = muLawDecode(bytes.charCodeAt(i)); }

	// One second of white noise, reused by every noisy effect.
	const noiseBuffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 1.2), ctx.sampleRate);
	{
		const d = noiseBuffer.getChannelData(0);
		let seed = 0x9e3779b9;
		for (let i = 0; i < d.length; i++) {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			d[i] = (seed / 4294967296) * 2 - 1;
		}
	}

	let musicSource = null;
	let wantMusic = music;
	let unlocked = false;

	/* ---- unlocking -----------------------------------------------------
	   A context created outside a gesture starts suspended, and anything
	   played into it is discarded rather than queued. So the music does not
	   start until a real gesture has run resume() to completion. */
	async function unlock() {
		if (ctx.state !== 'running') {
			try { await ctx.resume(); } catch { /* refused outside a gesture; retried on the next one */ }
		}
		if (ctx.state === 'running' && !unlocked) {
			unlocked = true;
			if (wantMusic) { startMusic(); }
		}
		return unlocked;
	}

	function startMusic() {
		if (musicSource || !wantMusic || ctx.state !== 'running') { return; }
		musicSource = ctx.createBufferSource();
		musicSource.buffer = buffer;
		musicSource.loop = true;
		musicSource.connect(musicBus);
		musicSource.start();
		musicBus.gain.cancelScheduledValues(ctx.currentTime);
		musicBus.gain.setValueAtTime(0, ctx.currentTime);
		musicBus.gain.linearRampToValueAtTime(0.62, ctx.currentTime + 0.8);
	}

	function stopMusic(fade = 0.4) {
		if (!musicSource) { return; }
		const source = musicSource;
		musicSource = null;
		musicBus.gain.cancelScheduledValues(ctx.currentTime);
		musicBus.gain.setValueAtTime(musicBus.gain.value, ctx.currentTime);
		musicBus.gain.linearRampToValueAtTime(0, ctx.currentTime + fade);
		try { source.stop(ctx.currentTime + fade + 0.05); } catch { /* already stopped */ }
	}

	/* ---- synth primitives ---------------------------------------------- */
	function blip({ type = 'sine', from, to = from, duration, peak, delay = 0, attack = 0.006, dest = sfxBus }) {
		if (ctx.state !== 'running') { return; }
		const t = ctx.currentTime + delay;
		const osc = ctx.createOscillator();
		const env = ctx.createGain();
		osc.type = type;
		osc.frequency.setValueAtTime(from, t);
		if (to !== from) { osc.frequency.exponentialRampToValueAtTime(Math.max(to, 1), t + duration); }
		env.gain.setValueAtTime(0.0001, t);
		env.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), t + attack);
		env.gain.exponentialRampToValueAtTime(0.0001, t + duration);
		osc.connect(env);
		env.connect(dest);
		osc.start(t);
		osc.stop(t + duration + 0.03);
	}

	function noise({ duration, peak, delay = 0, attack = 0.004, filter = 'bandpass', freq = 1200, freqTo = 0, q = 0.9, dest = sfxBus }) {
		if (ctx.state !== 'running') { return; }
		const t = ctx.currentTime + delay;
		const src = ctx.createBufferSource();
		src.buffer = noiseBuffer;
		const flt = ctx.createBiquadFilter();
		flt.type = filter;
		flt.frequency.setValueAtTime(freq, t);
		if (freqTo) { flt.frequency.exponentialRampToValueAtTime(Math.max(freqTo, 20), t + duration); }
		flt.Q.value = q;
		const env = ctx.createGain();
		env.gain.setValueAtTime(0.0001, t);
		env.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), t + attack);
		env.gain.exponentialRampToValueAtTime(0.0001, t + duration);
		src.connect(flt);
		flt.connect(env);
		env.connect(dest);
		src.start(t, Math.random() * 0.3);
		src.stop(t + duration + 0.05);
	}

	function thump(from, to, duration, peak, delay = 0) {
		blip({ type: 'sine', from, to, duration, peak, delay, attack: 0.004 });
	}

	/* ---- effects --------------------------------------------------------
	   Each effect is a few oscillators and filtered noise -- small enough to
	   ship inside the bundle and sharp enough to read on a phone speaker. */
	const fx = {
		/** A restrained whoosh whenever the shield comes up (whether or not it blocks). */
		shieldSwing() {
			noise({ duration: 0.13, peak: 0.1, filter: 'bandpass', freq: 420, freqTo: 900, q: 0.8 });
		},

		/** The monster's attack starts: an icy rising shimmer = "block me". */
		cueBlue() {
			blip({ type: 'sine', from: 520, to: 1040, duration: 0.3, peak: 0.2, attack: 0.03 });
			blip({ type: 'sine', from: 785, to: 1560, duration: 0.28, peak: 0.12, delay: 0.05, attack: 0.03 });
			blip({ type: 'triangle', from: 1560, to: 2100, duration: 0.2, peak: 0.05, delay: 0.09, attack: 0.03 });
		},

		/** The monster is distracted: a bright twin bell = "strike now". */
		cueRed() {
			blip({ type: 'triangle', from: 1175, duration: 0.34, peak: 0.18, attack: 0.004 });
			blip({ type: 'sine', from: 1760, duration: 0.3, peak: 0.1, delay: 0.07, attack: 0.004 });
		},

		/** A successful block: metallic clang with a short low punch. */
		block() {
			blip({ type: 'triangle', from: 742, duration: 0.32, peak: 0.22, attack: 0.003 });
			blip({ type: 'square', from: 1110, duration: 0.22, peak: 0.09, attack: 0.003 });
			blip({ type: 'triangle', from: 1665, duration: 0.22, peak: 0.1, attack: 0.003 });
			blip({ type: 'sine', from: 2230, duration: 0.16, peak: 0.06, attack: 0.003 });
			thump(150, 78, 0.14, 0.32);
			noise({ duration: 0.07, peak: 0.2, filter: 'highpass', freq: 2400, q: 0.7 });
		},

		/** Sword swing whoosh. */
		swordSwing() {
			noise({ duration: 0.2, peak: 0.3, filter: 'bandpass', freq: 1500, freqTo: 3200, q: 1.3 });
			blip({ type: 'sine', from: 820, to: 300, duration: 0.16, peak: 0.07 });
		},

		/** The sword connects. `power` is true for bonus (double) hits. */
		hit(power) {
			thump(210, 58, 0.17, 0.5);
			noise({ duration: 0.1, peak: 0.34, filter: 'lowpass', freq: 1700, q: 0.8 });
			blip({ type: 'triangle', from: 1250, to: 900, duration: 0.09, peak: 0.12 });
			if (power) {
				blip({ type: 'triangle', from: 1568, duration: 0.3, peak: 0.13, delay: 0.02 });
				blip({ type: 'sine', from: 2349, duration: 0.26, peak: 0.08, delay: 0.06 });
			}
		},

		/** The player let a lunge through. */
		hurt() {
			blip({ type: 'square', from: 170, to: 52, duration: 0.34, peak: 0.24, attack: 0.004 });
			noise({ duration: 0.24, peak: 0.38, filter: 'lowpass', freq: 900, q: 0.7 });
			thump(130, 44, 0.3, 0.5);
		},

		/** A monster falls. */
		monsterDeath() {
			blip({ type: 'sawtooth', from: 330, to: 62, duration: 0.42, peak: 0.22, attack: 0.004 });
			noise({ duration: 0.32, peak: 0.24, filter: 'lowpass', freq: 1400, freqTo: 300, q: 0.8 });
			blip({ type: 'triangle', from: 660, to: 1320, duration: 0.18, peak: 0.1, delay: 0.24 });
			blip({ type: 'triangle', from: 990, to: 1980, duration: 0.2, peak: 0.08, delay: 0.3 });
		},

		/** "Level Up!" jingle. */
		levelUp() {
			[523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
				blip({ type: 'square', from: f, duration: 0.24 + i * 0.05, peak: 0.13, delay: i * 0.085, attack: 0.004 });
				blip({ type: 'triangle', from: f, duration: 0.3 + i * 0.05, peak: 0.14, delay: i * 0.085, attack: 0.004 });
			});
		},

		/** Final fanfare once the crowned monster falls. */
		victory() {
			[523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => {
				blip({ type: 'triangle', from: f, duration: 0.36, peak: 0.16, delay: 0.06 + i * 0.11, attack: 0.005 });
				blip({ type: 'square', from: f / 2, duration: 0.3, peak: 0.08, delay: 0.06 + i * 0.11, attack: 0.005 });
			});
			[523.25, 659.25, 783.99, 1046.5].forEach((f) => {
				blip({ type: 'sawtooth', from: f, duration: 0.65, peak: 0.045, delay: 0.62, attack: 0.02 });
			});
		},

		/** Ninety seconds gone. */
		timeUp() {
			[392, 349.23, 293.66, 220, 174.61].forEach((f, i) => {
				blip({ type: 'square', from: f, duration: 0.28, peak: 0.13, delay: i * 0.16, attack: 0.005 });
				blip({ type: 'triangle', from: f / 2, duration: 0.34, peak: 0.12, delay: i * 0.16, attack: 0.005 });
			});
		},

		/** The sword is still recovering -- a tiny dull tick. */
		deny() {
			blip({ type: 'square', from: 150, to: 110, duration: 0.05, peak: 0.06 });
		},

		/** A soft low boom when the next monster enters the corridor. */
		rumble() {
			noise({ duration: 0.45, peak: 0.16, filter: 'lowpass', freq: 160, q: 0.7, attack: 0.12 });
		},
	};

	const named = {};
	for (const [name, fn] of Object.entries(fx)) {
		named[name] = (...args) => { if (ctx.state === 'running') { fn(...args); } };
	}

	return {
		context: ctx,
		unlock,
		...named,
		setSound(on) { sfxBus.gain.value = on ? 0.9 : 0; },
		setMusic(on) {
			wantMusic = on;
			if (on) { if (unlocked) { startMusic(); } } else { stopMusic(0.3); }
		},
		/** Fade the loop down as the run ends. */
		endMusic() { stopMusic(1.2); },
	};
}

/** Used where there is no Web Audio at all, so callers never branch. */
function nullAudio() {
	const noop = () => {};
	const names = ['shieldSwing', 'cueBlue', 'cueRed', 'block', 'swordSwing', 'hit', 'hurt', 'monsterDeath',
		'levelUp', 'victory', 'timeUp', 'deny', 'rumble', 'setSound', 'setMusic', 'endMusic'];
	const out = { context: null, unlock: async () => false };
	for (const n of names) { out[n] = noop; }
	return out;
}
