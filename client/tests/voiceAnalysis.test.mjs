import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceAnalyzer, transcriptMetrics } from '../src/lib/voiceCoaching/analysis.ts';

// 100 ms at the same sampling rate as the streaming STT transport.
const tone = (frequency = 150, amplitude = 10000) =>
    Int16Array.from({ length: 1600 }, (_, i) =>
        amplitude * Math.sin(2 * Math.PI * frequency * i / 16000));
const silence = new Int16Array(1600);
const five = 'I worked on the project.';

test('counts explicit English fillers only, preserving contractions and punctuation', () => {
    const m = transcriptMetrics('Um, uhh… uhm! Erm, like, well, I’m demonstrating thumb examples.', 5000);
    assert.equal(m.words, 10);
    assert.equal(m.fillers, 4);
    assert.equal(m.wpm, 120);
    assert.equal(m.analyzedMs, 0);
    for (const key of ['speechMs', 'pauseCount', 'longestPauseMs', 'pitchRangeSt', 'energyRangeDb']) {
        assert.equal(m[key], null);
    }
});

test('rate is unavailable without a reliable duration or enough words', () => {
    for (const ms of [0, -100, 4999, Infinity, NaN, 7_200_001]) {
        assert.equal(transcriptMetrics(five, ms).wpm, null);
    }
    assert.equal(transcriptMetrics('short answer', 5000).wpm, null);
    assert.equal(transcriptMetrics('word '.repeat(40), 5000).wpm, null);
    assert.equal(transcriptMetrics('um '.repeat(3000), 60000).words, null);
    assert.equal(transcriptMetrics(' ', 5000).words, null);
    assert.equal(transcriptMetrics('...', 5000).fillers, null);
    assert.equal(transcriptMetrics(five, 5000).wpm, 60);
    assert.equal(transcriptMetrics(five, 5000).fillers, 0);
});

test('pause count excludes leading/trailing silence and gaps shorter than 400 ms', () => {
    const a = createVoiceAnalyzer();
    const pattern = '000011100011000011000000011000000000';
    [...pattern].forEach((flag, i) => a.push(flag === '1' ? tone() : silence, i * 1600, flag === '1'));
    const m = a.finish(five, pattern.length * 100);
    assert.equal(m.analyzedMs, pattern.length * 100);
    assert.equal(m.speechMs, 900);
    assert.equal(m.pauseCount, 2);
    assert.equal(m.longestPauseMs, 700);
    assert.equal(m.wpm, null);
});

test('unseen gaps do not create pauses or silence, nor do duplicates inflate coverage', () => {
    const a = createVoiceAnalyzer();
    for (let i = 0; i < 20; i++) {
        if (i === 9) continue;
        const isSpeech = i < 6 || i > 12;
        a.push(isSpeech ? tone() : silence, i * 1600, isSpeech);
        a.push(silence, i * 1600, false);
    }
    const m = a.finish(five, 2000);
    assert.equal(m.analyzedMs, 1900);
    assert.equal(m.speechMs, 1300);
    assert.equal(m.pauseCount, 0);
    assert.equal(m.longestPauseMs, 0);
});

test('manual mode or missing Silero frames never turn quiet audio into hesitation claims', () => {
    for (const mode of ['manual', 'missing']) {
        const a = createVoiceAnalyzer();
        for (let i = 0; i < 30; i++) {
            a.push(tone(), i * 1600, mode === 'manual' || i === 6 ? undefined : true);
        }
        const m = a.finish(five, 3000);
        assert.equal(m.speechMs, null);
        assert.equal(m.pauseCount, null);
        assert.equal(m.longestPauseMs, null);
        assert.equal(m.pitchRangeSt, 0);
        assert.equal(m.energyRangeDb, 0);
    }
});

test('poor acoustic coverage suppresses voice metrics but keeps transcript rate', () => {
    const a = createVoiceAnalyzer();
    for (let i = 0; i < 44; i++) a.push(tone(), i * 1600, true);
    const m = a.finish(five, 5000);
    assert.equal(m.analyzedMs, 4400);
    assert.equal(m.pitchRangeSt, null);
    assert.equal(m.energyRangeDb, null);
    assert.equal(m.pauseCount, null);
    assert.equal(m.speechMs, null);
    assert.equal(m.wpm, 60);
});

test('an octave and a twofold amplitude change produce ~12 semitones and ~6 dB', () => {
    const a = createVoiceAnalyzer();
    for (let i = 0; i < 30; i++) {
        a.push(i % 2 ? tone(150, 10000) : tone(300, 5000), i * 1600);
    }
    const m = a.finish(five, 3000);
    assert.ok(Math.abs(m.pitchRangeSt - 12) < 0.2);
    assert.ok(Math.abs(m.energyRangeDb - 6.02) < 0.2);
});

test('a single loud tone outlier cannot dominate the percentile spread', () => {
    const a = createVoiceAnalyzer();
    for (let i = 0; i < 30; i++) a.push(i === 20 ? tone(400, 30000) : tone(), i * 1600, true);
    const m = a.finish('', 3000);
    assert.equal(m.pitchRangeSt, 0);
    assert.equal(m.energyRangeDb, 0);
});

test('do not fabricate pitch or level variation on silent, DC, clipped or unvoiced packets', () => {
    let seed = 205;
    const noise = Int16Array.from({ length: 1600 }, () => {
        seed = Math.imul(seed, 1664525) + 1013904223 | 0;
        return seed >> 18;
    });
    const clipped = Int16Array.from({ length: 1600 }, (_, i) => i % 2 ? 32767 : -32768);
    for (const packet of [silence, new Int16Array(1600).fill(2000), clipped, noise, tone(500)]) {
        const a = createVoiceAnalyzer();
        for (let i = 0; i < 30; i++) {
            const db = a.push(packet, i * 1600);
            assert.ok(Number.isFinite(db) && db >= -96 && db <= 0);
        }
        const m = a.finish('', 3000);
        assert.equal(m.pitchRangeSt, null);
        assert.equal(m.energyRangeDb, null);
    }
});

test('short, invalid, and out-of-order buffers cannot add spurious coverage', () => {
    const a = createVoiceAnalyzer();
    a.push(new Int16Array(0), 0);
    a.push(new Int16Array(1601), 0);
    for (const offset of [-1, 2.5, NaN, Infinity, 7_200_000 * 16]) a.push(tone(), offset);
    assert.equal(a.push(silence, 0, false), -96);
    a.push(tone(), 100, true);
    a.push(new Int16Array(432), 1600, false);
    const m = a.finish('', 127);
    assert.equal(m.analyzedMs, 127);
    assert.equal(m.speechMs, null);
    assert.equal(m.pitchRangeSt, null);
    assert.equal(m.energyRangeDb, null);
    assert.equal(a.finish('', 25).analyzedMs, 0);
});

test('worker clears audio, acknowledges stale packets, cancels and isolates turns', async () => {
    const messages = [];
    const previousSelf = globalThis.self;
    globalThis.self = { postMessage: message => messages.push(message) };
    try {
        await import('../src/lib/voiceCoaching/analysis.worker.ts');
        const send = data => globalThis.self.onmessage({ data });
        const pcm16 = tone();
        send({ type: 'start', id: 'first' });
        send({ type: 'frame', id: 'first', pcm16, offsetSamples: 0, isSpeech: true });
        assert.ok(pcm16.every(sample => sample === 0));
        assert.equal(messages[0].type, 'ack');
        assert.ok(messages[0].levelDb < 0);
        send({ type: 'cancel', id: 'first' });
        send({ type: 'finish', id: 'first', transcript: five, durationMs: 100 });
        send({ type: 'start', id: 'second' });
        const stale = tone();
        send({ type: 'frame', id: 'first', pcm16: stale, offsetSamples: 0, isSpeech: true });
        assert.ok(stale.every(sample => sample === 0));
        send({ type: 'cancel', id: 'first' });
        send({ type: 'finish', id: 'second', transcript: five, durationMs: 5000 });
        send({ type: 'finish', id: 'second', transcript: five, durationMs: 5000 });
        assert.deepEqual(messages.map(m => [m.type, m.id]), [
            ['ack', 'first'], ['ack', 'first'], ['result', 'second'],
        ]);
        assert.deepEqual(messages[2].metrics, transcriptMetrics(five, 5000));
        assert.ok(!JSON.stringify(messages).includes('project'));
    } finally {
        if (previousSelf === undefined) delete globalThis.self;
        else globalThis.self = previousSelf;
    }
});
