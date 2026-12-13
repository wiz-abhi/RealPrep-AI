import { createVoiceAnalyzer } from './analysis.ts';

type Request =
    | { type: 'start' | 'cancel'; id: string }
    | { type: 'frame'; id: string; pcm16: Int16Array; offsetSamples: number; isSpeech?: boolean }
    | { type: 'finish'; id: string; transcript: string; durationMs: number };

// Dedicated module worker. The producer caps in-flight frames; we acknowledge
// even stale frames so a cancelled turn cannot stall the next answer.
let current: { id: string; analysis: ReturnType<typeof createVoiceAnalyzer> } | undefined;
self.onmessage = ({ data }: MessageEvent<Request>) => {
    const { id } = data;
    switch (data.type) {
        case 'start':
            current = { id, analysis: createVoiceAnalyzer() };
            break;
        case 'cancel':
            if (current?.id === id) current = undefined;
            break;
        case 'frame': {
            let levelDb: number | undefined;
            try {
                if (current?.id === id) levelDb = current.analysis.push(data.pcm16, data.offsetSamples, data.isSpeech);
            } finally {
                data.pcm16.fill(0);
                self.postMessage({ type: 'ack', id, levelDb });
            }
            break;
        }
        case 'finish':
            if (current?.id === id) {
                const metrics = current.analysis.finish(data.transcript, data.durationMs);
                current = undefined;
                self.postMessage({ type: 'result', id, metrics });
            }
            break;
    }
};
