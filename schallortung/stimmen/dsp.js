"use strict";
// Signal processing for sound localization with distributed microphones.
// Plain functions without DOM access, so they also run in Node and can be
// fed with real recordings later. Distances in m, times in s.

const SPEED_OF_SOUND = 343;
const SAMPLE_RATE = 16000;
const LOOP = 65536;		// samples of the periodic scene, 4.1 s
const LOOP_BINS = LOOP / 2 + 1;
const WIN = 2048;		// analysis window, 128 ms
const HOP = 1024;
const FRAMES = LOOP / HOP;
const BINS = WIN / 2 + 1;
const BIN_LO = Math.round(120 * WIN / SAMPLE_RATE);
const BIN_HI = Math.round(7000 * WIN / SAMPLE_RATE);
const UPSAMPLE = 4;		// finer lag grid of the correlation
const LAG_RATE = SAMPLE_RATE * UPSAMPLE;
const MAX_LAG = Math.ceil(6.6 / SPEED_OF_SOUND * LAG_RATE);

// ---- FFT ----

const fftPlans = new Map();

function fftPlan(n) {
	if (fftPlans.has(n))
		return fftPlans.get(n);
	const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n);
	for (let i = 0; i < n / 2; i++) {
		cos[i] = Math.cos(2 * Math.PI * i / n);
		sin[i] = -Math.sin(2 * Math.PI * i / n);
	}
	for (let i = 1; i < n; i++)
		rev[i] = (rev[i >> 1] >> 1) | (i & 1 ? n >> 1 : 0);
	const plan = {cos, sin, rev};
	fftPlans.set(n, plan);
	return plan;
}

// In-place forward FFT; fft(im, re) is the unscaled inverse
function fft(re, im) {
	const n = re.length, {cos, sin, rev} = fftPlan(n);
	for (let i = 0; i < n; i++) {
		const j = rev[i];
		if (j > i) {
			let t = re[i]; re[i] = re[j]; re[j] = t;
			t = im[i]; im[i] = im[j]; im[j] = t;
		}
	}
	for (let half = 1; half < n; half *= 2) {
		const step = n / (2 * half);
		for (let k = 0; k < half; k++) {
			const c = cos[k * step], s = sin[k * step];
			for (let a = k; a < n; a += 2 * half) {
				const b = a + half;
				const xr = re[b] * c - im[b] * s, xi = re[b] * s + im[b] * c;
				re[b] = re[a] - xr; im[b] = im[a] - xi;
				re[a] += xr; im[a] += xi;
			}
		}
	}
}

function newSpectrum(bins) {
	return {re: new Float64Array(bins), im: new Float64Array(bins)};
}

// Half spectra of two real signals with one complex FFT
function realFftPair(x, y) {
	const n = x.length, re = Float64Array.from(x), im = Float64Array.from(y);
	fft(re, im);
	const a = newSpectrum(n / 2 + 1), b = newSpectrum(n / 2 + 1);
	for (let k = 0; k <= n / 2; k++) {
		const l = (n - k) % n;
		a.re[k] = (re[k] + re[l]) / 2; a.im[k] = (im[k] - im[l]) / 2;
		b.re[k] = (im[k] + im[l]) / 2; b.im[k] = (re[l] - re[k]) / 2;
	}
	return [a, b];
}

// Two real signals of length n from half spectra (missing bins are zero)
function realIfftPair(a, b, n) {
	const re = new Float64Array(n), im = new Float64Array(n);
	const last = Math.min(a.re.length - 1, n / 2);
	for (let k = 0; k <= last; k++) {
		re[k] = a.re[k] - b.im[k]; im[k] = a.im[k] + b.re[k];
		if (k > 0 && k < n / 2) {
			re[n - k] = a.re[k] + b.im[k]; im[n - k] = b.re[k] - a.im[k];
		}
	}
	fft(im, re);
	for (let i = 0; i < n; i++) {
		re[i] /= n; im[i] /= n;
	}
	return [re, im];
}

// ---- Room simulation ----

function dist(p, q) {
	return Math.hypot(p.x - q.x, p.y - q.y);
}

// Mirror images of a source in a rectangular room, up to `order` reflections
function mirrorImages(p, room, beta, order) {
	const images = [];
	for (let i = -order; i <= order; i++) {
		for (let j = -order; j <= order; j++) {
			const n = Math.abs(i) + Math.abs(j);
			if (n > order || (n && beta <= 0))
				continue;
			images.push({
				x: i % 2 ? (i + 1) * room.w - p.x : i * room.w + p.x,
				y: j % 2 ? (j + 1) * room.h - p.y : j * room.h + p.y,
				gain: beta ** n,
			});
		}
	}
	return images;
}

const attenuation = r => 1 / Math.max(r, 0.3);

// Spectrum of one source as heard by one microphone. The scene repeats
// every LOOP samples, so any delay is an exact phase ramp.
function propagate(source, images, mic, clockError) {
	const out = newSpectrum(LOOP_BINS);
	for (const img of images) {
		const r = dist(img, mic), g = img.gain * attenuation(r);
		const w = -2 * Math.PI * (r / SPEED_OF_SOUND + clockError) * SAMPLE_RATE / LOOP;
		const cr = Math.cos(w), ci = Math.sin(w);
		let pr = g, pi = 0;
		for (let k = 0; k < LOOP_BINS; k++) {
			out.re[k] += source.re[k] * pr - source.im[k] * pi;
			out.im[k] += source.re[k] * pi + source.im[k] * pr;
			const t = pr * cr - pi * ci;
			pi = pr * ci + pi * cr;
			pr = t;
		}
	}
	return out;
}

// ---- Analysis: uses only the microphone signals and positions ----

function micPairs(n) {
	const pairs = [];
	for (let i = 0; i < n; i++)
		for (let j = i + 1; j < n; j++)
			pairs.push([i, j]);
	return pairs;
}

const hann = Float64Array.from({length: WIN}, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / WIN));

// Short-time spectra [frame][mic] of periodic signals
function stft(signals) {
	const frames = [];
	const x = new Float64Array(WIN), y = new Float64Array(WIN);
	for (let f = 0; f < FRAMES; f++) {
		const row = [];
		for (let m = 0; m < signals.length; m += 2) {
			const a = signals[m], b = signals[m + 1];
			for (let i = 0; i < WIN; i++) {
				const k = (f * HOP + i) % LOOP;
				x[i] = a[k] * hann[i];
				y[i] = b ? b[k] * hann[i] : 0;
			}
			const [sa, sb] = realFftPair(x, y);
			row.push(sa);
			if (b)
				row.push(sb);
		}
		frames.push(row);
	}
	return frames;
}

// Keep the phase only (PHAT), but let bins below the floor fade out
function whiten(frames) {
	let power = 0;
	for (const row of frames)
		for (const s of row)
			for (let k = BIN_LO; k < BIN_HI; k++)
				power += s.re[k] ** 2 + s.im[k] ** 2;
	const floor = 0.05 * Math.sqrt(power / (frames.length * frames[0].length * (BIN_HI - BIN_LO))) + 1e-12;
	return frames.map(row => row.map(s => {
		const u = newSpectrum(BINS);
		for (let k = BIN_LO; k < BIN_HI; k++) {
			const g = 1 / (Math.hypot(s.re[k], s.im[k]) + floor);
			u.re[k] = s.re[k] * g;
			u.im[k] = s.im[k] * g;
		}
		return u;
	}));
}

// Which of the places explains the phases of each bin best?
// This is the fingerprint: the set of time-frequency bins of a voice.
function assignBins(white, frameList, mics, places) {
	const w = 2 * Math.PI * SAMPLE_RATE / WIN / SPEED_OF_SOUND;
	const phase = places.map(p => mics.map(m => {
		const s = newSpectrum(BINS), r = dist(p, m);
		for (let k = BIN_LO; k < BIN_HI; k++) {
			s.re[k] = Math.cos(w * k * r);
			s.im[k] = Math.sin(w * k * r);
		}
		return s;
	}));
	return frameList.map(f => {
		const owner = new Int8Array(BINS);
		for (let k = BIN_LO; k < BIN_HI; k++) {
			let best = -1;
			for (let s = 0; s < places.length; s++) {
				let re = 0, im = 0;
				for (let m = 0; m < mics.length; m++) {
					const u = white[f][m], q = phase[s][m];
					re += u.re[k] * q.re[k] - u.im[k] * q.im[k];
					im += u.re[k] * q.im[k] + u.im[k] * q.re[k];
				}
				const e = re * re + im * im;
				if (e > best) {
					best = e;
					owner[k] = s;
				}
			}
		}
		return owner;
	});
}

function smoothLags(c, sigma) {
	const half = Math.ceil(2.5 * sigma), n = c.length, out = new Float32Array(n);
	const w = [];
	let sum = 0;
	for (let i = -half; i <= half; i++) {
		w.push(Math.exp(-((i / sigma) ** 2) / 2));
		sum += w[w.length - 1];
	}
	for (let i = 0; i < n; i++) {
		let s = 0;
		for (let j = -half; j <= half; j++)
			if (i + j >= 0 && i + j < n)
				s += w[j + half] * c[i + j];
		out[i] = s / sum;
	}
	return out;
}

// Generalized cross correlation of all pairs, averaged over frames.
// Index MAX_LAG is lag 0. With owners, only bins of `voice` count.
function correlate(white, frameList, pairs, owners, voice) {
	const acc = pairs.map(() => newSpectrum(BINS));
	frameList.forEach((f, n) => {
		const row = white[f], owner = owners && owners[n];
		pairs.forEach(([i, j], p) => {
			const a = row[i], b = row[j], r = acc[p];
			for (let k = BIN_LO; k < BIN_HI; k++) {
				if (owner && owner[k] !== voice)
					continue;
				r.re[k] += a.re[k] * b.re[k] + a.im[k] * b.im[k];
				r.im[k] += a.im[k] * b.re[k] - a.re[k] * b.im[k];
			}
		});
	});
	const n = WIN * UPSAMPLE, scale = n / (2 * frameList.length * (BIN_HI - BIN_LO));
	const result = [];
	for (let p = 0; p < pairs.length; p += 2) {
		const both = realIfftPair(acc[p], acc[p + 1] || newSpectrum(BINS), n);
		for (let q = p; q < Math.min(p + 2, pairs.length); q++) {
			const c = new Float32Array(2 * MAX_LAG + 1);
			for (let l = -MAX_LAG; l <= MAX_LAG; l++)
				c[l + MAX_LAG] = both[q - p][(l + n) % n] * scale;
			result.push(c);
		}
	}
	return result;
}

const SMOOTH_WIDE = 0.05 / SPEED_OF_SOUND * LAG_RATE;	// 5 cm, for the search grid
const SMOOTH_FINE = 0.02 / SPEED_OF_SOUND * LAG_RATE;

function pyramid(corr) {
	return [corr.map(c => smoothLags(c, SMOOTH_WIDE)), corr.map(c => smoothLags(c, SMOOTH_FINE))];
}

// Sum of the correlations of all pairs at the lags belonging to a place
function steeredPower(p, mics, pairs, corr) {
	let sum = 0;
	for (let k = 0; k < pairs.length; k++) {
		const lag = (dist(p, mics[pairs[k][0]]) - dist(p, mics[pairs[k][1]])) / SPEED_OF_SOUND * LAG_RATE + MAX_LAG;
		const i = Math.floor(lag), t = lag - i;
		sum += corr[k][i] * (1 - t) + corr[k][i + 1] * t;
	}
	return sum / pairs.length;
}

function findMaximum(room, mics, pairs, levels) {
	let best = null, power = -Infinity;
	const step = 0.08;
	for (let y = step / 2; y < room.h; y += step) {
		for (let x = step / 2; x < room.w; x += step) {
			const s = steeredPower({x, y}, mics, pairs, levels[0]);
			if (s > power) {
				power = s;
				best = {x, y};
			}
		}
	}
	const coarse = power;
	let h = step / 2;
	for (const corr of levels) {
		power = steeredPower(best, mics, pairs, corr);
		const stop = corr === levels[levels.length - 1] ? 0.002 : 0.02;
		while (h > stop) {
			let moved = false;
			for (const [dx, dy] of [[h, 0], [-h, 0], [0, h], [0, -h], [h, h], [-h, -h], [h, -h], [-h, h]]) {
				const p = {x: best.x + dx, y: best.y + dy};
				if (p.x < 0 || p.x > room.w || p.y < 0 || p.y > room.h)
					continue;
				const s = steeredPower(p, mics, pairs, corr);
				if (s > power + 1e-9) {
					power = s;
					best = p;
					moved = true;
				}
			}
			if (!moved)
				h /= 2;
		}
	}
	return {x: best.x, y: best.y, power: coarse};
}

// Notch out the lags explained by a place
function removePlace(p, mics, pairs, levels) {
	const width = 0.1 / SPEED_OF_SOUND * LAG_RATE;
	return levels.map(corr => corr.map((c, k) => {
		const lag = (dist(p, mics[pairs[k][0]]) - dist(p, mics[pairs[k][1]])) / SPEED_OF_SOUND * LAG_RATE + MAX_LAG;
		return c.map((v, i) => v * (1 - Math.exp(-(((i - lag) / width) ** 2))));
	}));
}

// Find `count` voices. First by the strongest maxima, then refine each one
// with the bins of its own fingerprint only.
function locate(white, frameList, room, mics, count) {
	const pairs = micPairs(mics.length);
	const corr = correlate(white, frameList, pairs);
	let levels = pyramid(corr);
	const total = levels[0];
	let places = [];
	for (let n = 0; n < count; n++) {
		const p = findMaximum(room, mics, pairs, levels);
		places.push(p);
		levels = removePlace(p, mics, pairs, levels);
	}
	let own = [total];
	for (let round = 0; round < 2 && count > 1; round++) {
		const owners = assignBins(white, frameList, mics, places);
		const all = places.map((_, v) => pyramid(correlate(white, frameList, pairs, owners, v)));
		places = all.map(l => findMaximum(room, mics, pairs, l));
		own = all.map(l => l[0]);
	}
	return {places, pairs, total, own};
}

// ---- Reconstruction ----

// Build one linear filter per voice from the estimated places.
// "sum": align and add. "separate": least squares, places nulls on the others.
function applySeparation(method, micSpectra, mics, places) {
	const M = mics.length, S = places.length;
	const out = micSpectra.map(() => places.map(() => newSpectrum(LOOP_BINS)));
	const gain = places.map(p => mics.map(m => attenuation(dist(p, m))));
	const w = places.map(p => mics.map(m => -2 * Math.PI * dist(p, m) / SPEED_OF_SOUND * SAMPLE_RATE / LOOP));
	const norm = gain.map(g => g.reduce((a, b) => a + b * b, 0));
	const ar = places.map(() => new Float64Array(M)), ai = places.map(() => new Float64Array(M));
	for (let k = 0; k < LOOP_BINS; k++) {
		for (let s = 0; s < S; s++) {
			for (let m = 0; m < M; m++) {
				ar[s][m] = gain[s][m] * Math.cos(w[s][m] * k);
				ai[s][m] = gain[s][m] * Math.sin(w[s][m] * k);
			}
		}
		// Overlap of the two steering vectors
		let cr = 0, ci = 0;
		const two = S === 2 && method !== "sum";
		if (two) {
			for (let m = 0; m < M; m++) {
				cr += ar[0][m] * ar[1][m] + ai[0][m] * ai[1][m];
				ci += ar[0][m] * ai[1][m] - ai[0][m] * ar[1][m];
			}
		}
		for (let n = 0; n < micSpectra.length; n++) {
			const X = micSpectra[n], br = [0, 0], bi = [0, 0];
			for (let s = 0; s < S; s++) {
				for (let m = 0; m < M; m++) {
					const xr = X[m].re[k], xi = X[m].im[k];
					br[s] += ar[s][m] * xr + ai[s][m] * xi;
					bi[s] += ar[s][m] * xi - ai[s][m] * xr;
				}
			}
			if (!two) {
				for (let s = 0; s < S; s++) {
					out[n][s].re[k] = br[s] / norm[s];
					out[n][s].im[k] = bi[s] / norm[s];
				}
				continue;
			}
			const load = 1.03, d0 = norm[0] * load, d1 = norm[1] * load;
			const det = d0 * d1 - cr * cr - ci * ci;
			out[n][0].re[k] = (d1 * br[0] - (cr * br[1] - ci * bi[1])) / det;
			out[n][0].im[k] = (d1 * bi[0] - (cr * bi[1] + ci * br[1])) / det;
			out[n][1].re[k] = (d0 * br[1] - (cr * br[0] + ci * bi[0])) / det;
			out[n][1].im[k] = (d0 * bi[1] - (cr * bi[0] - ci * br[0])) / det;
		}
	}
	return out;
}

// Weight each time-frequency bin by the share of the own voice.
// `guide` are the separated signals that define the weights, `inputs[n]`
// the signals to filter with them (same order of voices).
function applyMask(guide, inputs) {
	const g = stft(guide), specs = inputs.map(stft);
	const out = inputs.map(sig => sig.map(() => new Float64Array(LOOP)));
	const eps = 1e-9;
	for (let f = 0; f < FRAMES; f++) {
		const power = g[f].map(s => {
			// Smooth over neighboring bins against musical noise
			const p = new Float64Array(BINS);
			for (let k = 1; k < BINS - 1; k++)
				for (let i = -1; i <= 1; i++)
					p[k] += (s.re[k + i] ** 2 + s.im[k + i] ** 2) / 3;
			return p;
		});
		for (let n = 0; n < inputs.length; n++) {
			const row = specs[n][f];
			for (let k = 0; k < BINS; k++) {
				const sum = power[0][k] + power[1][k] + eps;
				for (let s = 0; s < 2; s++) {
					const weight = Math.max(0.05, power[s][k] / sum);
					row[s].re[k] *= weight;
					row[s].im[k] *= weight;
				}
			}
			const both = realIfftPair(row[0], row[1], WIN);
			for (let s = 0; s < 2; s++)
				for (let i = 0; i < WIN; i++)
					out[n][s][(f * HOP + i) % LOOP] += both[s][i];
		}
	}
	return out;
}

// ---- Synthetic voices ----

function randomSource(seed) {
	let s = seed;
	return () => (s = s * 16807 % 2147483647) / 2147483647;
}

const VOWELS = {
	a: [730, 1090, 2440], o: [500, 850, 2400], u: [320, 800, 2240],
	e: [480, 1900, 2550], i: [290, 2250, 3000],
};

// Notes: {t, len, f0, f1 (glide), vowel, hiss}
function sing(notes, seed, formantScale) {
	const x = new Float64Array(LOOP), rnd = randomSource(seed);
	for (const n of notes) {
		const start = Math.round(n.t * SAMPLE_RATE), len = Math.round(n.len * SAMPLE_RATE);
		const formants = (VOWELS[n.vowel] || VOWELS.a).map(f => f * formantScale);
		const parts = [];
		const f1 = n.f1 || n.f0;
		for (let h = 1; h * Math.max(n.f0, f1) < 7000; h++) {
			let a = 0;
			formants.forEach((f, i) => {
				a += [1, 0.6, 0.3][i] / (1 + ((h * n.f0 - f) / (70 + 40 * i)) ** 2);
			});
			parts.push([h, (a + 0.01) / Math.sqrt(h), 2 * Math.PI * rnd()]);
		}
		let phase = 0, low = 0;
		for (let i = 0; i < len; i++) {
			const u = i / len, t = i / SAMPLE_RATE;
			const env = Math.min(1, t / 0.03, (len - i) / SAMPLE_RATE / 0.05);
			const vib = n.still ? 1 : 1 + 0.008 * Math.sin(2 * Math.PI * 5.3 * t + seed);
			phase += 2 * Math.PI * (n.f0 + (f1 - n.f0) * u) * vib / SAMPLE_RATE;
			let v = 0;
			for (const [h, a, p] of parts)
				v += a * Math.sin(h * phase + p);
			const noise = rnd() * 2 - 1;
			const high = noise - low;
			low = noise;
			v += 0.01 * high;
			if (n.hiss && t < n.hiss)
				v = 0.35 * high;
			x[(start + i) % LOOP] += env * v;
		}
	}
	return x;
}

const SOUNDS = {
	low: {name: "Tiefe Stimme", make: seed => sing([
		{t: 0.05, len: 0.32, f0: 125, f1: 140, vowel: "a"}, {t: 0.42, len: 0.25, f0: 140, f1: 118, vowel: "o", hiss: 0.07},
		{t: 0.72, len: 0.4, f0: 118, f1: 108, vowel: "e", hiss: 0.09}, {t: 1.35, len: 0.22, f0: 130, f1: 150, vowel: "i"},
		{t: 1.6, len: 0.45, f0: 150, f1: 112, vowel: "a", hiss: 0.08}, {t: 2.3, len: 0.28, f0: 120, f1: 135, vowel: "u"},
		{t: 2.62, len: 0.3, f0: 138, f1: 125, vowel: "e", hiss: 0.1}, {t: 2.97, len: 0.55, f0: 125, f1: 98, vowel: "o"},
	], seed, 1)},
	high: {name: "Hohe Stimme", make: seed => sing([
		{t: 0.2, len: 0.28, f0: 230, f1: 265, vowel: "i"}, {t: 0.52, len: 0.36, f0: 262, f1: 215, vowel: "a", hiss: 0.08},
		{t: 1.0, len: 0.25, f0: 218, f1: 240, vowel: "o"}, {t: 1.28, len: 0.4, f0: 245, f1: 200, vowel: "e", hiss: 0.1},
		{t: 1.95, len: 0.3, f0: 225, f1: 280, vowel: "a"}, {t: 2.28, len: 0.26, f0: 270, f1: 235, vowel: "u", hiss: 0.07},
		{t: 2.6, len: 0.5, f0: 240, f1: 190, vowel: "a"}, {t: 3.3, len: 0.6, f0: 205, f1: 250, vowel: "e", hiss: 0.09},
	], seed, 1.17)},
	song: {name: "Gesang", make: seed => sing([
		{t: 0.0, len: 0.95, f0: 196, vowel: "a"}, {t: 1.0, len: 0.95, f0: 247, vowel: "o"},
		{t: 2.0, len: 0.95, f0: 294, vowel: "a"}, {t: 3.0, len: 1.0, f0: 220, vowel: "u"},
	], seed, 1.08)},
	tone: {name: "Gleicher Dauerton", make: () => sing([{t: 0, len: 4.05, f0: 220, vowel: "a", still: true}], 7, 1)},
	hiss: {name: "Zischen", make: seed => {
		const x = new Float64Array(LOOP), rnd = randomSource(seed);
		let low = 0;
		for (let i = 0; i < LOOP; i++) {
			const noise = rnd() * 2 - 1, t = i / SAMPLE_RATE + (seed % 7) / 10;
			x[i] = (noise - low) * Math.max(0, Math.sin(2 * Math.PI * t / 1.024)) ** 0.5;
			low = noise;
		}
		return x;
	}},
	clap: {name: "Klatschen", make: seed => {
		const x = new Float64Array(LOOP), rnd = randomSource(seed);
		for (let t = 0.2 + rnd() * 0.3; t < 3.9; t += 0.42 + rnd() * 0.25) {
			const start = Math.round(t * SAMPLE_RATE);
			for (let i = 0; i < 1200; i++)
				x[(start + i) % LOOP] += (rnd() * 2 - 1) * Math.exp(-i / 130);
		}
		return x;
	}},
};

function normalize(x, rms) {
	let p = 0;
	for (const v of x)
		p += v * v;
	const g = rms / Math.sqrt(p / x.length + 1e-20);
	return x.map(v => v * g);
}

if (typeof module !== "undefined")
	module.exports = {
		SAMPLE_RATE, LOOP, LOOP_BINS, FRAMES, SOUNDS, fft, realFftPair, realIfftPair, newSpectrum, dist, mirrorImages, propagate,
		stft, whiten, locate, applySeparation, applyMask, normalize, randomSource, steeredPower, micPairs,
	};
