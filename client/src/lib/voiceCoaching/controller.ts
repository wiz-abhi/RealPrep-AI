import type { observeCapture, CaptureEvent } from '../../hooks/sarvamSttStream';
import { transcriptMetrics, type VoiceMetrics } from './analysis';

export type VoiceTurn = {
    id: string;
    accepted: () => void;
    discard: () => void;
};

const MAX_IN_FLIGHT = 3; // Three 100 ms batches, not a recording backlog.
const MAX_WAIT_MS = 1000;
const SAMPLE_RATE = 16000;

type Capture = { id: string; samples: number; stopped: boolean };
type Pending = {
    timeout: number;
    accepted: boolean;
    metrics?: VoiceMetrics;
};

/** One instance per opted-in interview, independent of the chat pipeline. */
export function createCoach(endpoint: string, subscribe?: typeof observeCapture) {
    let disposed = false;
    let worker: Worker | undefined;
    let capture: Capture | undefined;
    let latestSpeech: { value: boolean; time: number } | undefined;
    let inFlight = 0;
    let lastAck = 0;
    let levelListener: ((db: number | null) => void) | undefined;
    let lastLevelAt = 0;
    const pending = new Map<string, Pending>();
    const uploads = new Set<AbortController>();

    function stopWorker() {
        worker?.terminate();
        worker = undefined;
        inFlight = 0;
        levelListener?.(null);
    }

    function post(data: unknown, transfer: Transferable[] = []) {
        try { worker?.postMessage(data, transfer); }
        catch { stopWorker(); }
    }

    // No raw samples, waveforms or transcript content enter this endpoint.
    async function save(id: string, metrics: VoiceMetrics) {
        if (disposed || uploads.size >= 3) return;
        const request = new AbortController();
        uploads.add(request);
        const timeout = window.setTimeout(() => request.abort(), 8000);
        try {
            const token = localStorage.getItem('token');
            if (!token) return;
            await fetch(endpoint, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({ version: 1, turns: [{ ...metrics, turnId: id }] }),
                keepalive: true, // Finish the tiny accepted summary across a report navigation.
                signal: request.signal,
            });
        } catch { /* Offline or overloaded: never retry audio, never fail the interview. */ }
        finally {
            window.clearTimeout(timeout);
            uploads.delete(request);
        }
    }

    function discard(id: string) {
        window.clearTimeout(pending.get(id)?.timeout);
        pending.delete(id);
    }

    function saveWhenReady(id: string) {
        const item = pending.get(id);
        if (!item?.accepted || !item.metrics || disposed) return;
        discard(id);
        void save(id, item.metrics);
    }

    function receive(id: string, metrics: VoiceMetrics) {
        const item = pending.get(id);
        if (!item || disposed || item.metrics) return;
        window.clearTimeout(item.timeout);
        item.metrics = metrics;
        saveWhenReady(id);
    }

    if (subscribe) {
        try {
            worker = new Worker(new URL('./analysis.worker.ts', import.meta.url), { type: 'module' });
            worker.onerror = worker.onmessageerror = stopWorker;
            worker.onmessage = ({ data }) => {
                if (disposed || !worker) return;
                if (data.type === 'result') receive(data.id, data.metrics);
                if (data.type !== 'ack') return;
                inFlight = Math.max(0, inFlight - 1);
                lastAck = performance.now();
                if (levelListener && capture?.id === data.id && !capture?.stopped
                    && Number.isFinite(data.levelDb) && lastAck - lastLevelAt >= 250) {
                    lastLevelAt = lastAck;
                    levelListener(data.levelDb);
                }
            };
        } catch { stopWorker(); } // Transcript-only if workers are blocked.
    }

    function cancel() {
        if (capture) post({ type: 'cancel', id: capture.id });
        capture = undefined;
        latestSpeech = undefined;
        levelListener?.(null);
    }

    function observe(event: CaptureEvent) {
        if (disposed) return;
        if (event === 'cancel') return cancel();
        if (event === 'begin') {
            cancel();
            capture = { id: crypto.randomUUID(), samples: 0, stopped: false };
            post({ type: 'start', id: capture.id });
            return;
        }
        if (!capture || capture.stopped) return;
        if (event === 'end') {
            capture.stopped = true;
            latestSpeech = undefined;
            levelListener?.(null);
            return;
        }

        const offsetSamples = capture.samples;
        capture.samples += event.length;
        if (!worker) return;
        const now = performance.now();
        if (inFlight >= MAX_IN_FLIGHT) {
            if (now - lastAck > MAX_WAIT_MS) stopWorker();
            return; // The sample offset still advances. Missing frames are not silence.
        }
        if (!inFlight) lastAck = now;
        const isSpeech = latestSpeech && now - latestSpeech.time < 120 ? latestSpeech.value : undefined;
        const pcm16 = event.slice();
        inFlight++;
        post({ type: 'frame', id: capture.id, pcm16, offsetSamples, isSpeech }, [pcm16.buffer]);
    }

    const unsubscribe = subscribe?.(observe);
    return {
        // Observe only already-running Silero callbacks, never start another mic.
        speech(probability: number) {
            if (!capture || capture.stopped || disposed || !Number.isFinite(probability)) return;
            latestSpeech = { value: probability >= 0.5, time: performance.now() };
        },
        listen(listener: (db: number | null) => void) {
            levelListener = listener;
            return () => { if (levelListener === listener) levelListener = undefined; };
        },
        cancel,
        prepare(text: string): VoiceTurn | undefined {
            if (disposed || pending.size >= 4 || !text.trim() || !globalThis.crypto?.randomUUID) return;
            const source = capture?.stopped ? capture : undefined;
            capture = undefined;
            const id = source?.id ?? crypto.randomUUID();
            const durationMs = source ? Math.round(source.samples * 1000 / SAMPLE_RATE) : 0;
            const useWorker = !!(source && worker && durationMs > 0);
            // Never wait for the worker. A stalled worker yields basic word counts.
            const timeout = window.setTimeout(() => {
                if (useWorker) stopWorker();
                receive(id, transcriptMetrics(text, durationMs));
            }, useWorker ? MAX_WAIT_MS : 0);
            pending.set(id, { timeout, accepted: false });
            if (useWorker) post({ type: 'finish', id, transcript: text, durationMs });
            return {
                id,
                accepted: () => {
                    const item = pending.get(id);
                    if (item) item.accepted = true;
                    saveWhenReady(id);
                },
                discard: () => discard(id),
            };
        },
        dispose(abortUploads = false) {
            disposed = true;
            unsubscribe?.();
            levelListener = undefined;
            capture = latestSpeech = undefined;
            stopWorker();
            for (const id of pending.keys()) discard(id);
            // Only explicit opt-out or close-without-report cancels accepted PUTs.
            if (abortUploads) for (const request of uploads) request.abort();
        },
    };
}

export type VoiceCoach = ReturnType<typeof createCoach>;
