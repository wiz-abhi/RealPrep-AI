/**
 * Candidate-only coaching measurements. One analyzer per answer, fed from
 * Sarvam's existing mono 16 kHz PCM stream. No recordings or frame history.
 */
export type VoiceMetrics = {
    durationMs: number;
    analyzedMs: number;
    speechMs: number | null;
    pauseCount: number | null;
    longestPauseMs: number | null;
    words: number | null;
    fillers: number | null;
    wpm: number | null;
    pitchRangeSt: number | null;
    energyRangeDb: number | null;
};

const SAMPLES_PER_MS = 16;
const MAX_DURATION_MS = 120 * 60_000;
const MIN_PAUSE_SAMPLES = 400 * SAMPLES_PER_MS;
const safeDuration = (ms: number) =>
    Number.isFinite(ms) && ms > 0 && ms <= MAX_DURATION_MS ? Math.round(ms) : 0;

/** English transcript only. Absent disfluencies may have been removed by STT. */
export function transcriptMetrics(transcript: string, durationMs: number): VoiceMetrics {
    const duration = safeDuration(durationMs);
    // Do not report a rate from a truncated transcript or an unmeasured turn.
    const tokens = transcript.length <= 8000
        ? transcript.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)
        : null;
    const words = tokens?.length ?? null;
    // Keep ambiguous words ("like", "well") out of the count.
    const fillers = tokens?.filter(t => /^(?:u+m+|u+h+m*|e+rm+)$/i.test(t)).length ?? null;
    const rate = duration >= 5000 && words !== null && words >= 5
        ? Math.round(words * 60_000 / duration)
        : 0;
    return {
        durationMs: duration, analyzedMs: 0,
        speechMs: null, pauseCount: null, longestPauseMs: null,
        words, fillers, wpm: rate > 0 && rate <= 400 ? rate : null,
        pitchRangeSt: null, energyRangeDb: null,
    };
}

// Fixed-memory percentiles, not the most extreme samples of a noisy signal.
function histogram(max: number) {
    const bins = new Uint32Array(max * 10 + 1);
    let total = 0;
    function percentile(q: number) {
        let left = Math.ceil(q * total);
        for (let i = 0; i < bins.length; i++) {
            left -= bins[i];
            if (left <= 0) return i;
        }
        return bins.length - 1;
    }
    return {
        add(value: number) {
            bins[Math.max(0, Math.min(bins.length - 1, Math.round(value * 10)))]++;
            total++;
        },
        spread() {
            // At 10 observations per second require ~2s of usable signal.
            return total >= 20 ? (percentile(0.9) - percentile(0.1)) / 10 : null;
        },
    };
}

/**
 * Periodicity, NOT emotion, on one 60 ms window per 100 ms packet. Average
 * groups of four samples then compare the signal at 4 kHz to shifted copies
 * using the normalized square difference function. A peak must be strong
 * and close to the strongest peak; prefer the first to avoid octave errors.
 * Values outside the measurement range are omitted rather than clamped.
 */
function pitchEstimator() {
    const hz = 4000;
    const samples = new Float32Array(240);
    const correlation = new Float32Array(60);
    return (pcm: Int16Array) => {
        const start = Math.floor((pcm.length - samples.length * 4) / 2);
        let mean = 0;
        for (let i = 0; i < samples.length; i++) {
            const k = start + i * 4;
            samples[i] = (pcm[k] + pcm[k + 1] + pcm[k + 2] + pcm[k + 3]) / 4;
            mean += samples[i];
        }
        mean /= samples.length;
        for (let i = 0; i < samples.length; i++) samples[i] -= mean;
        let best = 0;
        for (let lag = 1; lag < correlation.length; lag++) {
            let product = 0;
            let energy = 0;
            for (let i = lag; i < samples.length; i++) {
                const a = samples[i];
                const b = samples[i - lag];
                product += a * b;
                energy += a * a + b * b;
            }
            const r = energy > 0 ? 2 * product / energy : 0;
            correlation[lag] = r;
            if (lag >= 4 && r > best) best = r;
        }
        // Never hold even the scratch copy of a voice window between packets.
        samples.fill(0);
        const threshold = Math.max(0.75, best * 0.9);
        for (let i = 4; i < correlation.length - 1; i++) {
            const left = correlation[i - 1], mid = correlation[i], right = correlation[i + 1];
            if (mid < threshold || mid <= left || mid < right) continue;
            const lag = i + (left - right) / (2 * (left - 2 * mid + right));
            const frequency = hz / lag;
            return frequency >= 75 && frequency <= 420 ? frequency : null;
        }
        return null;
    };
}

export function createVoiceAnalyzer() {
    const pitch = pitchEstimator();
    const pitchSt = histogram(30);
    const energyDb = histogram(60);
    let next = 0;
    let observed = 0;
    let classified = 0;
    let speech = 0;
    let pauseCount = 0;
    let longestPause = 0;
    let lastSpeechEnd: number | undefined;

    /** Offsets include any dropped frames. Never bridge an unobserved gap. */
    function push(pcm16: Int16Array, offsetSamples: number, isSpeech?: boolean) {
        const n = pcm16.length;
        if (n === 0 || n > 1600 || !Number.isSafeInteger(offsetSamples) ||
            offsetSamples < next || offsetSamples + n > MAX_DURATION_MS * SAMPLES_PER_MS) return;
        let sum = 0, squares = 0, clipped = 0;
        for (let i = 0; i < n; i++) {
            const x = pcm16[i];
            sum += x;
            squares += x * x;
            if (Math.abs(x) >= 32760) clipped++;
        }
        const variance = squares / n - (sum / n) ** 2;
        const db = variance > 0 ? Math.max(-96, 10 * Math.log10(variance / 32768 ** 2)) : -96;
        if (offsetSamples !== next || typeof isSpeech !== 'boolean') lastSpeechEnd = undefined;
        next = offsetSamples + n;
        observed += n;
        if (typeof isSpeech === 'boolean') {
            classified += n;
            if (!isSpeech) return db;
            if (lastSpeechEnd !== undefined) {
                const gap = offsetSamples - lastSpeechEnd;
                if (gap >= MIN_PAUSE_SAMPLES) {
                    pauseCount++;
                    longestPause = Math.max(longestPause, gap);
                }
            }
            speech += n;
            lastSpeechEnd = next;
        }
        // Ignore short trailing packets and clipped or near-silent windows.
        if (n < 960 || clipped > n / 100 || db < -55) return db;
        const hz = pitch(pcm16);
        if (hz !== null) pitchSt.add(12 * Math.log2(hz / 75));
        // In manual mode there is no Silero stream. Use only periodic packets
        // for level variation then, so ambient noise does not become a voice.
        if (isSpeech === true || hz !== null) energyDb.add(db + 60);
        return db;
    }

    function finish(transcript: string, durationMs: number): VoiceMetrics {
        const result = transcriptMetrics(transcript, durationMs);
        const expected = result.durationMs * SAMPLES_PER_MS;
        if (!expected || !observed || next > expected + SAMPLES_PER_MS / 2) return result;
        result.analyzedMs = Math.round(observed / SAMPLES_PER_MS);
        // Dropouts are not silence. With poor coverage, don't generalize to
        // the full answer. WPM still uses the original capture duration.
        if (observed < expected * 0.9) return result;
        if (classified === observed && classified >= 1000 * SAMPLES_PER_MS) {
            result.speechMs = Math.round(speech / SAMPLES_PER_MS);
            result.pauseCount = pauseCount;
            result.longestPauseMs = Math.round(longestPause / SAMPLES_PER_MS);
        }
        result.pitchRangeSt = pitchSt.spread();
        result.energyRangeDb = energyDb.spread();
        return result;
    }
    return { push, finish };
}
