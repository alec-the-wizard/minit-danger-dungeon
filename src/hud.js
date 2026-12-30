/* ==========================================================================
   HUD: the monster health bar (top), the two action buttons (bottom corners)
   and the red damage flash. DOM + CSS only, updated from game state.

   The health bar is three stacked layers inside a gold frame:
     - #hp-taken : very dark red, the full width (this is what damage reveals)
     - #hp-red   : current health
     - #hp-white : the damage just dealt, shrinking to nothing (ghost health)
   ========================================================================== */
export function createHud() {
	const $ = (id) => document.getElementById(id);
	const bar = $('enemy-bar');
	const red = $('hp-red');
	const white = $('hp-white');
	const skull = $('skull');
	const flash = $('damage-flash');
	const shieldBtn = $('btn-shield');
	const swordBtn = $('btn-sword');
	const cdMask = $('cd-mask');

	let maxHp = 120;
	let hp = 120;
	let ghost = 120;
	let ghostDelay = 0;
	let flashT = -1;
	let lastCdStep = -1;
	let skullTimer = 0;
	let barSpawnTimer = 0;
	const pressTimers = new Map();

	const GHOST_DELAY = 0.16;
	const GHOST_RATE = 26;          // hp per second
	const FLASH_UP = 0.15, FLASH_HOLD = 0.05, FLASH_DOWN = 0.36;

	function render() {
		const rp = Math.max(0, Math.min(100, (hp / maxHp) * 100));
		const gp = Math.max(rp, Math.min(100, (ghost / maxHp) * 100));
		red.style.width = `${rp}%`;
		white.style.left = `${rp}%`;
		white.style.width = `${gp - rp}%`;
	}

	function reset(max) {
		maxHp = max;
		hp = max;
		ghost = max;
		ghostDelay = 0;
		render();
	}

	/** Call after hp has already been reduced. */
	function damage(prevHp, newHp) {
		ghost = Math.max(ghost, prevHp);
		hp = newHp;
		ghostDelay = GHOST_DELAY;
		render();
	}

	function update(dt) {
		if (ghost > hp) {
			if (ghostDelay > 0) { ghostDelay -= dt; }
			else {
				ghost = Math.max(hp, ghost - GHOST_RATE * dt);
				render();
			}
		}
		if (flashT >= 0) {
			flashT += dt;
			let op;
			if (flashT < FLASH_UP) { op = 0.5 * (flashT / FLASH_UP); }
			else if (flashT < FLASH_UP + FLASH_HOLD) { op = 0.5; }
			else { op = 0.5 * Math.max(0, 1 - (flashT - FLASH_UP - FLASH_HOLD) / FLASH_DOWN); }
			flash.style.opacity = op.toFixed(3);
			if (flashT >= FLASH_UP + FLASH_HOLD + FLASH_DOWN) { flashT = -1; flash.style.opacity = '0'; }
		}
	}

	function pulseClass(el, cls, ms, timers, key) {
		el.classList.remove(cls);
		// restart the CSS animation
		void el.offsetWidth;
		el.classList.add(cls);
		clearTimeout(timers[key]);
		timers[key] = setTimeout(() => el.classList.remove(cls), ms);
	}

	const timers = {};
	return {
		reset, damage, update,

		flashDamage() { flashT = 0; },

		/** Clear transient overlays when the run ends (the host takes over). */
		resetTransient() {
			flashT = -1;
			flash.style.opacity = '0';
			shieldBtn.classList.remove('cue');
			swordBtn.classList.remove('cue');
		},

		showBar(show) {
			bar.classList.toggle('hidden', !show);
			if (show) { pulseClass(bar, 'spawn', 340, timers, 'bar'); }
		},

		shakeSkull() { pulseClass(skull, 'shake', 420, timers, 'skull'); },

		cueShield(on) { shieldBtn.classList.toggle('cue', !!on); },
		cueSword(on) { swordBtn.classList.toggle('cue', !!on); },

		pressShield() {
			shieldBtn.classList.add('pressed');
			clearTimeout(pressTimers.get('shield'));
			pressTimers.set('shield', setTimeout(() => shieldBtn.classList.remove('pressed'), 130));
		},
		pressSword() {
			swordBtn.classList.add('pressed');
			clearTimeout(pressTimers.get('sword'));
			pressTimers.set('sword', setTimeout(() => swordBtn.classList.remove('pressed'), 130));
		},

		/** Remaining sword cooldown 0..1, drawn as a dark clock wipe. */
		setSwordCooldown(frac) {
			const step = Math.round(Math.max(0, Math.min(1, frac)) * 72);
			if (step === lastCdStep) { return; }
			lastCdStep = step;
			if (step <= 0) {
				cdMask.style.background = 'none';
			} else {
				const deg = (step / 72) * 360;
				cdMask.style.background = `conic-gradient(rgba(10, 4, 14, 0.62) ${deg.toFixed(1)}deg, rgba(0, 0, 0, 0) 0deg)`;
			}
		},

		buttonCenter(which) {
			const r = (which === 'shield' ? shieldBtn : swordBtn).getBoundingClientRect();
			return { x: r.left + r.width / 2, y: r.top + r.height / 2, radius: r.width / 2 };
		},

		get shieldButton() { return shieldBtn; },
		get swordButton() { return swordBtn; },
	};
}
