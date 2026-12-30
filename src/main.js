/* ==========================================================================
   Danger Dungeon -- lifecycle, fight logic, HUD wiring and tutorial.

   The host wraps every game in the same three-call contract:

     initializeSDK()   once, at startup
     loadingDone()     once the first interactive frame is on screen
     reportResult()    once, when the run ends

   A Minit drop is one session: load, play, result. No title screen, no "tap to
   begin", no replay menu -- the host owns both ends.

   How the fight works
   -------------------
   The player faces three monsters, one after another, drawn from the seven
   models with the post's `seed`. After a short idle beat each monster picks
   its next move with the seeded combat RNG -- 50% an attack, 50% a
   distraction, never the same one more than three times in a row:

     attack:   windup (leans back, shield button pulses BLUE) -> lunge
               (towards the player) -> recover -> gap -> idle
     opening:  opening (looks around, sword button pulses RED) -> gap -> idle

   The monster itself is never tinted: the blue / red hint lives on the two HUD
   buttons (and their sound cues).

   * Tap SHIELD while the monster is in windup or lunge: the attack is blocked,
     and the next sword hit deals +50% damage.
   * Tap SWORD at any time: it always lands (10 base damage). During the red
     opening it deals +50%, and stacked with a block bonus that doubles it.
   * Let a lunge land and the player is knocked back, loses 3 seconds and the
     screen flashes red.
   * Each monster has 120 health. When one falls, "Level Up!" flashes and the
     next enters; the third one wears a crown.

   The clock is capped at 90 seconds. The final score depends only on how fast
   the challenge was cleared: 100 points at 90 seconds, rising geometrically
   to 100,000 at 30 seconds (clamped). Even the fastest possible clean run
   takes a little over 40 seconds, comfortably above the 35 second floor, so
   the 30 second ceiling stays out of reach. No score and no timer are shown
   in-game.
   ========================================================================== */
import { initializeSDK, getConfigValue, reportResult, loadingDone } from '@minit-games/sdk';
import {
	showPositiveFeedback, showNegativeFeedback, preloadFeedbackFont,
	shouldShowTutorial, createTutorialOverlay,
} from '@minit-games/sdk/ui';

import { createScene, MONSTERS, MONSTER_IDS } from './scene.js';
import { createAudio } from './audio.js';
import { createHud } from './hud.js';

initializeSDK();

/* ---- config ----------------------------------------------------------
   Config values always arrive as strings. `seed` decides which three of the
   seven monsters appear (and the cosmetic randomness of the scene); `sound`
   and `music` toggle the two audio buses. */
const SEED = String(getConfigValue('seed', '1') ?? '1');
const SOUND_ON = getConfigValue('sound', 'true') !== 'false';
const MUSIC_ON = getConfigValue('music', 'true') !== 'false';

/* ---- deterministic randomness ---------------------------------------- */
function makeRng(text) {
	let h = 1779033703 ^ text.length;
	for (let i = 0; i < text.length; i++) {
		h = Math.imul(h ^ text.charCodeAt(i), 3432918353);
		h = (h << 13) | (h >>> 19);
	}
	let a = h >>> 0;
	return function next() {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Fisher-Yates with the seeded RNG: three distinct monsters, in order. */
function pickTeam(seedText) {
	const rng = makeRng(`${seedText}|team`);
	const pool = MONSTER_IDS.slice();
	for (let i = pool.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		[pool[i], pool[j]] = [pool[j], pool[i]];
	}
	return pool.slice(0, 3);
}

/* ---- tuning ----------------------------------------------------------- */
const MAX_HP = 120;
const BASE_DAMAGE = 10;
const SWORD_COOLDOWN = 1.44;     // seconds between sword swings (1.6 s - 10%)
const HIT_PENALTY = 3.0;         // seconds lost when the monster lands a lunge
const MAX_TIME = 90;             // hard stop
const DUR = {
	enter: 0.70, idle: 0.60, windup: 0.50, lunge: 0.20,
	recover: 0.45, recBlocked: 0.50, opening: 1.00, gap: 0.12, dying: 0.62,
};
const TARGETABLE = new Set(['idle', 'windup', 'lunge', 'recover', 'opening', 'gap']);

/**
 * Final score from the elapsed run time (seconds, penalties included):
 * 100 points at 90 s, 100,000 at 30 s, ten times more for every 20 s saved.
 * Outside 30..90 s the value is clamped.
 */
function scoreForTime(seconds) {
	if (!(seconds > 30)) { return 100000; }
	if (seconds >= MAX_TIME) { return 100; }
	return Math.max(100, Math.min(100000, Math.round(100 * Math.pow(10, (MAX_TIME - seconds) / 20))));
}

const canvas = document.getElementById('application-canvas');
const hud = createHud();
const audio = createAudio({ sound: SOUND_ON, music: MUSIC_ON });
const rng = makeRng(`${SEED}|scene`);
const combatRng = makeRng(`${SEED}|combat`);
const team = pickTeam(SEED);

preloadFeedbackFont();

/* ---- feedback ----------------------------------------------------------
   Only four short messages exist: "Block" and "Hit" (green), "Ouch!" (red)
   and "Level Up!" (green). One at a time: anything new replaces what is on
   screen, and while "Level Up!" is up every other message is suppressed so
   nothing can ever share the screen with it. */
const LEVEL_UP_MS = 1000;
const LEVEL_UP_FADE_MS = 180;
let feedbackMutedUntil = 0;

function clearFeedbackDom() {
	for (const el of document.querySelectorAll('.drop-feedback-text')) { el.remove(); }
}

function say(text, variant, duration) {
	if (performance.now() < feedbackMutedUntil) { return; }
	clearFeedbackDom();
	if (variant === 'negative') { showNegativeFeedback(text, duration); }
	else { showPositiveFeedback(text, duration); }
}

function sayLevelUp() {
	clearFeedbackDom();
	feedbackMutedUntil = performance.now() + LEVEL_UP_MS + LEVEL_UP_FADE_MS;
	showPositiveFeedback('Level Up!', LEVEL_UP_MS);
}

/* ---- game state ------------------------------------------------------- */
const state = {
	phase: 'boot',
	phaseT: 0,
	elapsed: 0,
	monsterIndex: 0,
	team,
	hp: MAX_HP,
	blockBonus: false,
	swordCd: 0,
	blockedThisAttack: false,
	lastAction: null,      // 'attack' | 'opening', for the max-3-in-a-row rule
	runLength: 0,          // how many times in a row lastAction happened
	stats: { blocks: 0, doubleHits: 0, hitsTaken: 0, kills: 0 },
	finished: false,
	win: false,
	result: null,
};

/**
 * The monster's next move: an attack (blue lunge) or a distraction (red
 * opening), 50% each, never the same one more than three times in a row.
 * Drawn from the seeded combat RNG so a post's seed fixes the whole fight.
 */
function nextAction() {
	if (state.lastAction !== null && state.runLength >= 3) {
		state.lastAction = state.lastAction === 'attack' ? 'opening' : 'attack';
		state.runLength = 1;
		return state.lastAction;
	}
	const action = combatRng() < 0.5 ? 'attack' : 'opening';
	if (action === state.lastAction) { state.runLength++; }
	else { state.lastAction = action; state.runLength = 1; }
	return action;
}

let scene = null;
let app = null;
let ready = false;
let paused = false;

/* ---- tutorial: gesture hints through the Minit SDK overlay ------------
   First-time players only. No dialog and no text box: the first time the
   monster attacks (shield button pulses blue), a pointing finger and a
   highlight ring sit on the shield button; the first time it gets distracted
   (sword button pulses red) they sit on the sword button. Once both moves
   have been tried (or after a few moves) the overlay disappears for the rest
   of the run. `shouldShowTutorial()` gates it on the host's returning-player
   flag. */
let tut = null;

function tutorialInit() {
	if (!shouldShowTutorial()) { return; }
	try {
		tut = {
			overlay: createTutorialOverlay({ container: document.body }),
			actions: 0, blockDone: false, strikeDone: false,
			showing: null, finger: null, highlight: null,
		};
	} catch { tut = null; }
}

function tutorialShow(target) {
	if (!tut) { return; }
	const c = hud.buttonCenter(target);
	if (!tut.highlight) {
		tut.highlight = tut.overlay.highlight({ x: c.x, y: c.y, radius: c.radius + 10, periodMs: 900 });
	} else {
		tut.highlight.setPosition(c.x, c.y);
	}
	if (!tut.finger) {
		tut.finger = tut.overlay.showFinger({ x: c.x, y: c.y, direction: 'down', gesture: 'tap' });
	} else {
		tut.finger.setPosition(c.x, c.y);
	}
	try { tut.finger.restartGesture(); } catch { /* optional */ }
	tut.showing = target;
}

function tutorialHide() {
	if (!tut || !tut.showing) { return; }
	if (tut.finger) { tut.finger.remove(); tut.finger = null; }
	if (tut.highlight) { tut.highlight.remove(); tut.highlight = null; }
	tut.showing = null;
}

function tutorialEnd() {
	if (!tut) { return; }
	tutorialHide();
	try { tut.overlay.destroy(); } catch { /* already gone */ }
	tut = null;
}

function tutorialUpdate() {
	if (!tut || !tut.showing) { return; }
	const c = hud.buttonCenter(tut.showing);
	if (tut.finger) { tut.finger.setPosition(c.x, c.y); }
	if (tut.highlight) { tut.highlight.setPosition(c.x, c.y); }
}

/** Point at the right button for whichever move the monster just started. */
function tutorialOnAction(action) {
	if (!tut) { return; }
	tut.actions++;
	if (tut.actions > 6) { tutorialEnd(); return; }
	if (action === 'attack') {
		if (tut.showing === 'sword') { tutorialHide(); }
		if (!tut.blockDone) { tutorialShow('shield'); }
	} else {
		if (tut.showing === 'shield') { tutorialHide(); }
		if (!tut.strikeDone) { tutorialShow('sword'); }
	}
}

function tutorialOnBlocked() {
	if (!tut) { return; }
	tut.blockDone = true;
	if (tut.showing === 'shield') { tutorialHide(); }
	if (tut.strikeDone) { tutorialEnd(); }
}

function tutorialOnOpeningEnd() {
	if (tut && tut.showing === 'sword') { tutorialHide(); }
}

function tutorialOnStrike() {
	if (!tut) { return; }
	tut.strikeDone = true;
	if (tut.showing) { tutorialHide(); }
	if (tut.blockDone) { tutorialEnd(); }
}

/* ---- phases ----------------------------------------------------------- */
function enterPhase(next) {
	state.phase = next;
	state.phaseT = 0;
	if (scene) { scene.setMonsterState(next); }
}

function beginMonster(index) {
	state.monsterIndex = index;
	const id = state.team[index];
	const isBoss = index === 2;
	state.hp = MAX_HP;
	state.blockBonus = false;
	state.blockedThisAttack = false;
	state.swordCd = 0;
	state.lastAction = null;
	state.runLength = 0;
	state.phase = 'enter';
	state.phaseT = 0;
	hud.reset(MAX_HP);
	hud.showBar(true);
	hud.cueShield(false);
	hud.cueSword(false);
	scene.spawnMonster(id, isBoss);
	scene.setMonsterState('enter');
	audio.rumble();
}

function playerStruck() {
	// The monster's lunge landed: pushed back, red flash, time lost.
	state.elapsed += HIT_PENALTY;
	state.stats.hitsTaken++;
	state.blockedThisAttack = false;
	hud.cueShield(false);
	hud.flashDamage();
	hud.shakeSkull();
	scene.playerHit();
	audio.hurt();
	say('Ouch!', 'negative', 800);
	// The penalty itself can push the clock to the 90 second stop.
	if (state.elapsed >= MAX_TIME) {
		state.elapsed = MAX_TIME;
		finish(false);
		return;
	}
	enterPhase('recover');
}

function defeatMonster() {
	state.stats.kills++;
	state.phase = 'dying';
	state.phaseT = 0;
	state.blockedThisAttack = false;
	hud.cueShield(false);
	hud.cueSword(false);
	scene.setMonsterState('dying');
	scene.monsterDeath();
	audio.monsterDeath();
	audio.levelUp();
	sayLevelUp();
	tutorialEnd();
}

function updateCooldownUi() {
	hud.setSwordCooldown(state.swordCd > 0 ? state.swordCd / SWORD_COOLDOWN : 0);
}

/* ---- per-frame fight logic -------------------------------------------- */
function stepGame(dt) {
	if (state.finished) { return; }
	state.elapsed += dt;
	state.phaseT += dt;
	state.swordCd = Math.max(0, state.swordCd - dt);

	// 90 second stop. If the third monster has already taken its killing blow
	// and is falling, let that final beat play out: the run still scores as a
	// 90 second clear (the 100 point floor). Otherwise the clock ends the run.
	const bossFalling = state.phase === 'dying' && state.monsterIndex >= state.team.length - 1;
	if (state.elapsed >= MAX_TIME && !bossFalling) {
		state.elapsed = MAX_TIME;
		finish(false);
		return;
	}

	switch (state.phase) {
		case 'enter':
			if (state.phaseT >= DUR.enter) { enterPhase('idle'); }
			break;
		case 'idle':
			if (state.phaseT >= DUR.idle) {
				if (nextAction() === 'attack') {
					state.blockedThisAttack = false;
					enterPhase('windup');
					audio.cueBlue();
					hud.cueShield(true);
					tutorialOnAction('attack');
				} else {
					enterPhase('opening');
					audio.cueRed();
					hud.cueSword(true);
					tutorialOnAction('opening');
				}
			}
			break;
		case 'windup':
			if (state.phaseT >= DUR.windup) {
				state.phase = 'lunge';
				state.phaseT = 0;
				scene.setMonsterState('lunge');
			}
			break;
		case 'lunge':
			if (state.phaseT >= DUR.lunge) { playerStruck(); }
			break;
		case 'recover':
			if (state.phaseT >= (state.blockedThisAttack ? DUR.recBlocked : DUR.recover)) {
				enterPhase('gap');
			}
			break;
		case 'opening':
			if (state.phaseT >= DUR.opening) {
				hud.cueSword(false);
				tutorialOnOpeningEnd();
				enterPhase('gap');
			}
			break;
		case 'gap':
			if (state.phaseT >= DUR.gap) { enterPhase('idle'); }
			break;
		case 'dying':
			if (state.phaseT >= DUR.dying + 0.04) {
				if (state.monsterIndex >= state.team.length - 1) {
					finish(true);
				} else {
					hud.showBar(false);
					beginMonster(state.monsterIndex + 1);
				}
			}
			break;
		default: break;
	}
}

/* ---- player actions ---------------------------------------------------- */
function doBlock() {
	if (state.finished || !scene || state.elapsed >= MAX_TIME) { return; }
	hud.pressShield();
	scene.shieldRaise();
	audio.shieldSwing();
	if ((state.phase === 'windup' || state.phase === 'lunge') && !state.blockedThisAttack) {
		// Successful block: the lunge is stopped, the next sword hit is boosted.
		state.blockedThisAttack = true;
		state.blockBonus = true;
		state.stats.blocks++;
		hud.cueShield(false);
		scene.blockedFx();
		scene.setMonsterState('recover', { blocked: true });
		state.phase = 'recover';
		state.phaseT = 0;
		audio.block();
		say('Block', 'positive', 620);
		tutorialOnBlocked();
	}
}

function doSword() {
	if (state.finished || !scene || state.elapsed >= MAX_TIME) { return; }
	hud.pressSword();
	if (state.swordCd > 0) { audio.deny(); return; }
	state.swordCd = SWORD_COOLDOWN;
	scene.swordSwing();
	audio.swordSwing();
	if (!TARGETABLE.has(state.phase)) { return; }

	const opening = state.phase === 'opening';
	const hadBonus = state.blockBonus;
	const dmg = BASE_DAMAGE * (1 + (opening ? 0.5 : 0) + (hadBonus ? 0.5 : 0));
	state.blockBonus = false;
	const prevHp = state.hp;
	state.hp = Math.max(0, state.hp - dmg);
	const isDouble = opening && hadBonus;
	if (isDouble) { state.stats.doubleHits++; }

	hud.damage(prevHp, state.hp);
	scene.monsterHit(dmg >= 15, isDouble);
	audio.hit(dmg >= 15);
	if (opening) { tutorialOnStrike(); }
	if (state.hp <= 0) { defeatMonster(); }
	else { say('Hit', 'positive', 620); }
}

/* ---- ending the run ---------------------------------------------------- */
function finish(win) {
	if (state.finished) { return; }
	state.finished = true;
	state.win = win;
	state.phase = 'done';
	const t = win ? Math.min(state.elapsed, MAX_TIME) : MAX_TIME;
	const score = scoreForTime(t);
	const s = state.stats;

	hud.resetTransient();
	tutorialEnd();
	if (win) { audio.victory(); } else { audio.timeUp(); clearFeedbackDom(); }
	audio.endMusic();

	// flavorText is a session moment rendered by the host beneath the score --
	// never the score again, and never drawn in-game (64 character cap).
	const flavorText = win
		? `${s.blocks} blocks · ${s.doubleHits} double hits · ${s.hitsTaken} hits taken`
		: `Fell to the ${MONSTERS[state.team[state.monsterIndex]].name} · ${s.kills} of 3 slain`;
	state.result = { score, time: t, win, flavorText, stats: { ...s } };

	// Persisting anything non-empty retires the tutorial for this player.
	reportResult(score, { flavorText, userData: 'played' });

	// The host overlays its result screen and takes focus.
	if (app) { app.timeScale = 0; }
}

/* ---- boot -------------------------------------------------------------- */
async function boot() {
	scene = await createScene(canvas, { rng });
	app = scene.app;
	tutorialInit();

	// Buttons: pointerdown covers touch and mouse from one path.
	hud.shieldButton.addEventListener('pointerdown', (e) => {
		e.preventDefault();
		audio.unlock();
		doBlock();
	}, { passive: false });
	hud.swordButton.addEventListener('pointerdown', (e) => {
		e.preventDefault();
		audio.unlock();
		doSword();
	}, { passive: false });
	canvas.addEventListener('pointerdown', () => { audio.unlock(); }, { passive: true });
	canvas.addEventListener('contextmenu', (e) => e.preventDefault());

	// Keyboard is a desktop extra; touch is the real input.
	window.addEventListener('keydown', (e) => {
		audio.unlock();
		if (e.repeat) { return; }
		if (e.code === 'ArrowLeft' || e.code === 'KeyA') { e.preventDefault(); doBlock(); }
		else if (e.code === 'ArrowRight' || e.code === 'KeyD' || e.code === 'Space' || e.code === 'Enter') {
			e.preventDefault();
			doSword();
		}
	});

	beginMonster(0);

	app.on('update', (dt) => {
		const d = paused ? 0 : Math.min(dt, 0.05);
		if (d > 0 && !state.finished) {
			stepGame(d);
			if (!state.finished) {
				hud.update(d);
				updateCooldownUi();
			}
		}
		if (d > 0) { scene.step(d); }
		if (tut && tut.showing) { tutorialUpdate(); }

		if (!ready) {
			ready = true;
			// The app holds a loading screen until this fires.
			loadingDone();
		}
	});

	app.start();
}

/* ---- small debug / test surface ---------------------------------------
   Lets the balance and seed checks drive the real fight logic without
   waiting on wall-clock time. Not used by gameplay. */
const manualStep = (dt) => {
	if (state.finished || state.phase === 'boot') { return; }
	stepGame(dt);
	if (!state.finished) {
		hud.update(dt);
		updateCooldownUi();
	}
	scene.step(dt);
	if (tut && tut.showing) { tutorialUpdate(); }
};
window.__dd = {
	get scene() { return scene; },
	pause() { paused = true; },
	resume() { paused = false; },
	step(dt) { manualStep(dt); },
	block: () => doBlock(),
	sword: () => doSword(),
	scoreForTime,
	constants: { MAX_HP, BASE_DAMAGE, SWORD_COOLDOWN, HIT_PENALTY, MAX_TIME, DUR },
	teamsForSeed: (seed) => pickTeam(String(seed)),
	/** Test helper: draw n monster actions from the live rule (mutates the run history). */
	sampleActions(n) {
		const out = [];
		for (let i = 0; i < n; i++) { out.push(nextAction()); }
		return out;
	},
	buttonCenter: (which) => hud.buttonCenter(which),
	get snapshot() {
		return {
			phase: state.phase, phaseT: Number(state.phaseT.toFixed(3)), elapsed: Number(state.elapsed.toFixed(3)),
			hp: state.hp, monsterIndex: state.monsterIndex, team: state.team.slice(), blockBonus: state.blockBonus,
			swordCd: Number(state.swordCd.toFixed(3)), finished: state.finished, win: state.win,
			stats: { ...state.stats }, result: state.result,
			monster: scene && scene.actor ? { id: scene.actor.id, state: scene.actor.state, isBoss: scene.actor.isBoss } : null,
			lastAction: state.lastAction, runLength: state.runLength,
			tutorial: tut ? { actions: tut.actions, blockDone: tut.blockDone, strikeDone: tut.strikeDone, showing: tut.showing } : null,
		};
	},
};

boot();



