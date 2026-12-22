"use strict";
// Runs the simulation and the analysis off the main thread.
importScripts("dsp.js");

const MAP_W = 125, MAP_H = 100;
const SPEC_W = FRAMES, SPEC_H = 64;
const SOURCE_RMS = 0.1;
// Fixed random clock offset of each microphone, scaled by the clock error
const CLOCK_PATTERN = [0.8, -0.5, -1, 0.6, -0.9, 0.3];
const ALL_FRAMES = Array.from({length: FRAMES}, (_, i) => i);

const sources = [null, null];	// time signals
const sourceSpectra = [null, null];
let noiseSpectra = null;
let scene = null;

function setSource(voice, samples) {
	sources[voice] = normalize(samples, SOURCE_RMS);
	sourceSpectra[voice] = realFftPair(sources[voice], new Float64Array(LOOP))[0];
}

function toTime(spectra) {
	const out = [];
	for (let i = 0; i < spectra.length; i += 2) {
		const both = realIfftPair(spectra[i], spectra[i + 1] || newSpectrum(LOOP_BINS), LOOP);
		out.push(both[0]);
		if (spectra[i + 1])
			out.push(both[1]);
	}
	return out;
}

function makeNoise() {
	const rnd = randomSource(5);
	const x = CLOCK_PATTERN.map(() => normalize(Float64Array.from({length: LOOP}, () => rnd() + rnd() + rnd() - 1.5), 1));
	return [0, 2, 4].flatMap(i => realFftPair(x[i], x[i + 1]));
}

function buildScene(msg) {
	const {room, mics, voices, beta, snr, clock} = msg;
	noiseSpectra = noiseSpectra || makeNoise();
	// What each voice alone contributes to each microphone. Only used to
	// measure the quality of the separation, never by the analysis.
	const parts = voices.map((p, v) => {
		const images = mirrorImages(p, room, beta, 4);
		return mics.map((m, i) => propagate(sourceSpectra[v], images, m, clock * CLOCK_PATTERN[i]));
	});
	const noiseGain = SOURCE_RMS * 10 ** (-snr / 20);
	const mixed = mics.map((_, i) => {
		const s = newSpectrum(LOOP_BINS), n = noiseSpectra[i];
		for (let k = 0; k < LOOP_BINS; k++) {
			s.re[k] = parts[0][i].re[k] + parts[1][i].re[k] + noiseGain * n.re[k];
			s.im[k] = parts[0][i].im[k] + parts[1][i].im[k] + noiseGain * n.im[k];
		}
		return s;
	});
	const signals = toTime(mixed);
	scene = {room, mics, voices, parts, mixed, signals, white: whiten(stft(signals)), whole: null};
}

// The simulation knows the truth, so name the found voices A and B by it.
// This only affects labels, colors and the displayed error.
function nameVoices(result) {
	const {places, own} = result, v = scene.voices;
	const e = (i, j) => dist(places[i], v[j]);
	if (e(0, 0) + e(1, 1) > e(1, 0) + e(0, 1)) {
		places.reverse();
		own.reverse();
	}
	return result;
}

function analyze(frames) {
	if (frames.length < FRAMES)
		return nameVoices(locate(scene.white, frames, scene.room, scene.mics, 2));
	scene.whole = scene.whole || nameVoices(locate(scene.white, ALL_FRAMES, scene.room, scene.mics, 2));
	return scene.whole;
}

function powerMap(pairs, corr) {
	const map = new Float32Array(MAP_W * MAP_H);
	const {room, mics} = scene;
	let max = 1e-9;
	for (let iy = 0, o = 0; iy < MAP_H; iy++) {
		for (let ix = 0; ix < MAP_W; ix++, o++) {
			const p = {x: (ix + 0.5) / MAP_W * room.w, y: (iy + 0.5) / MAP_H * room.h};
			map[o] = Math.max(0, steeredPower(p, mics, pairs, corr));
			max = Math.max(max, map[o]);
		}
	}
	return map.map(v => v / max);
}

function maps(frames) {
	const r = analyze(frames);
	return {
		places: r.places.map(p => ({x: p.x, y: p.y})),
		total: powerMap(r.pairs, r.total),
		own: r.own.map(c => powerMap(r.pairs, c)),
	};
}

const power = x => x.reduce((a, v) => a + v * v, 0) + 1e-20;
const ratio = (own, other) => 10 * Math.log10(power(own) / power(other));

// Log magnitudes, 0..255, low frequencies in the last row
function spectrogram(signal) {
	const frames = stft([signal]), out = new Uint8Array(SPEC_W * SPEC_H);
	const level = new Float64Array(SPEC_W * SPEC_H);
	let max = -Infinity;
	for (let f = 0; f < SPEC_W; f++) {
		for (let y = 0; y < SPEC_H; y++) {
			const lo = Math.round(y / SPEC_H * 640), hi = Math.round((y + 1) / SPEC_H * 640);	// up to 5 kHz
			let p = 1e-12;
			for (let k = lo; k < hi; k++)
				p += frames[f][0].re[k] ** 2 + frames[f][0].im[k] ** 2;
			const v = 10 * Math.log10(p);
			level[(SPEC_H - 1 - y) * SPEC_W + f] = v;
			max = Math.max(max, v);
		}
	}
	for (let i = 0; i < level.length; i++)
		out[i] = Math.max(0, Math.min(255, (level[i] - max + 50) / 50 * 255));
	return out;
}

function track(signal, db) {
	let peak = 1e-9;
	for (const v of signal)
		peak = Math.max(peak, Math.abs(v));
	return {samples: Float32Array.from(signal, v => v / peak * 0.8), spectrogram: spectrogram(signal), db};
}

function separate(method) {
	const {places} = analyze(ALL_FRAMES), {mics, voices, parts, mixed, signals} = scene;
	// Filter the mixture, and each voice alone with the very same filters
	const spectra = applySeparation(method, [mixed, parts[0], parts[1]], mics, places);
	let y = spectra.map(toTime);
	if (method === "mask")
		y = applyMask(y[0], y);
	const tracks = {};
	["A", "B"].forEach((name, v) => {
		// Fair reference: the microphone next to this voice
		const near = mics.map((m, i) => i).sort((i, j) => dist(mics[i], voices[v]) - dist(mics[j], voices[v]))[0];
		const alone = toTime([parts[v][near], parts[1 - v][near]]);
		tracks["mic" + name] = {...track(signals[near], ratio(alone[0], alone[1])), mic: near};
		tracks["rec" + name] = track(y[0][v], ratio(y[1 + v][v], y[2 - v][v]));
		tracks["orig" + name] = track(sources[v], null);
	});
	return tracks;
}

onmessage = ({data: msg}) => {
	if (msg.type === "source") {
		setSource(msg.voice, msg.samples ? Float64Array.from(msg.samples) : SOUNDS[msg.sound].make(11 + 18 * msg.voice));
		return;
	}
	const reply = {type: msg.type, id: msg.id};
	if (msg.type === "scene")
		buildScene(msg);
	if (msg.type === "separate")
		reply.tracks = separate(msg.method);
	else
		Object.assign(reply, maps(msg.frames));
	postMessage(reply);
};
