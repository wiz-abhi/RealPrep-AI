import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createCoach } from '../src/lib/voiceCoaching/controller.ts';
import { transcriptMetrics } from '../src/lib/voiceCoaching/analysis.ts';

const transcript = 'Um I created a compact data structure.';
const endpoint = 'https://example.invalid/voice-coaching/qa';

function fixture(t, streaming = true) {
    const packets = [], writes = [];
    let worker, feed, stopped = false;
    const globals = {
        window: globalThis,
        Worker: class {
            constructor() { worker = this; }
            postMessage(message, transfer) {
                packets.push(structuredClone(message, { transfer }));
            }
            terminate() { stopped = true; }
        },
        localStorage: { getItem: () => 'test' },
        fetch: (url, options) => {
            writes.push({ url, ...options });
            return Promise.resolve({ ok: true });
        },
    };
    for (const [key, value] of Object.entries(globals)) {
        const old = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => {
            if (old) Object.defineProperty(globalThis, key, old);
            else delete globalThis[key];
        });
    }
    const coach = createCoach(endpoint, streaming ? callback => {
        feed = callback;
        return () => { feed = undefined; };
    } : undefined);
    t.after(() => coach.dispose(true));
    return {
        coach, packets, writes,
        send: event => feed?.(event),
        ack: data => worker.onmessage({ data }),
        stopped: () => stopped,
    };
}

test('backpressure drops only analysis, and never mutates the STT source', t => {
    const { coach, send, packets, ack } = fixture(t);
    const frame = new Int16Array(1600).fill(111);
    send('begin');
    coach.speech(0.8);
    for (let i = 0; i < 10; i++) send(frame);
    assert.equal(packets.length, 4); // start + 3 outstanding
    assert.equal(packets[1].isSpeech, true);
    assert.equal(frame[0], 111);
    ack({ type: 'ack', id: packets[0].id });
    send(frame);
    assert.equal(packets.at(-1).offsetSamples, 16000);
    send('end');
    coach.prepare(transcript).discard();
    assert.equal(packets.at(-1).durationMs, 1100);
});

test('waits for an accepted matching turn before saving only numeric metrics', t => {
    const { coach, send, writes, ack } = fixture(t);
    send('begin');
    send(new Int16Array(1600));
    send('end');
    const turn = coach.prepare(transcript);
    const metrics = transcriptMetrics(transcript, 100);
    ack({ type: 'result', id: 'previous-turn', metrics });
    ack({ type: 'result', id: turn.id, metrics });
    assert.equal(writes.length, 0);
    turn.accepted();
    turn.accepted();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].url, endpoint);
    assert.deepEqual(JSON.parse(writes[0].body), { version: 1, turns: [{ ...metrics, turnId: turn.id }] });
    assert.ok(!writes[0].body.includes(transcript));
    coach.dispose();
    assert.equal(writes[0].signal.aborted, false);
    assert.equal(writes[0].keepalive, true);
});

test('revocation kills worker, aborts uploads, and ignores late callbacks', t => {
    const { coach, writes, stopped, ack } = fixture(t);
    const turn = coach.prepare(transcript);
    turn.accepted();
    const result = { type: 'result', id: turn.id, metrics: transcriptMetrics(transcript, 0) };
    ack(result);
    coach.dispose(true);
    assert.ok(stopped());
    assert.ok(writes[0].signal.aborted);
    ack(result);
    assert.equal(writes.length, 1);
    assert.equal(coach.prepare(transcript), undefined);
});

test('a failed chat never sends voice metrics, even after the worker finishes', t => {
    const { coach, writes, ack } = fixture(t);
    const turn = coach.prepare(transcript);
    turn.discard();
    ack({ type: 'result', id: turn.id, metrics: transcriptMetrics(transcript, 0) });
    turn.accepted();
    assert.equal(writes.length, 0);
});

test('non-streaming fallback records only word counts, without opening a worker', async t => {
    const { coach, writes, packets } = fixture(t, false);
    const turn = coach.prepare(transcript);
    turn.accepted();
    await delay(10);
    assert.equal(packets.length, 0);
    const row = JSON.parse(writes[0].body).turns[0];
    assert.equal(row.turnId, turn.id);
    assert.equal(row.fillers, 1);
    assert.equal(row.analyzedMs, 0);
    assert.equal(row.speechMs, null);
    assert.equal(row.wpm, null);
});
