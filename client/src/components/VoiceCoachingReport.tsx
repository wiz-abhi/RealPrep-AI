import { useEffect, useState } from 'react';
import { AudioLines } from 'lucide-react';
import { API_BASE_URL } from '../config/api';
import type { VoiceMetrics } from '../lib/voiceCoaching/analysis';
import { GlassCard } from './ui/GlassCard';

type Turn = VoiceMetrics & { turnId: string; transcriptId: string };
type TranscriptEntry = { id: string; sender: string; timestamp: string; text: string; voiceTurnId?: string | null };
type VoiceData = { version: 1; enabled: boolean; eligibleTurns: number; turns: Turn[] };

const seconds = (ms: number) => (ms / 1000).toFixed(1) + ' s';
const percent = (part: number, total: number) => Math.round(100 * part / total) + '%';
const action = 'min-h-11 px-2 rounded text-xs underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-cyan-300';

// A failed or malformed optional response must not take down the rest of the report.
function isValidTurn(t: Turn) {
    return typeof t?.turnId === 'string' && typeof t.transcriptId === 'string' &&
        (t.wpm === null || t.wpm > 0) && Number.isFinite(t.durationMs) && t.durationMs >= 0 &&
        Number.isFinite(t.analyzedMs) && t.analyzedMs >= 0 && t.analyzedMs <= t.durationMs &&
        [t.wpm, t.words, t.fillers, t.speechMs, t.pauseCount, t.longestPauseMs, t.pitchRangeSt, t.energyRangeDb]
            .every(n => n === null || (Number.isFinite(n) && n >= 0));
}

function Summary({ turns }: { turns: Turn[] }) {
    const paced = turns.filter((t): t is Turn & { wpm: number; words: number } =>
        t.wpm !== null && t.words !== null && t.durationMs > 0);
    const duration = paced.reduce((n, t) => n + t.durationMs, 0);
    const words = paced.reduce((n, t) => n + t.words, 0);
    const fillers = turns.filter(t => t.fillers !== null);
    const count = fillers.reduce((n, t) => n + (t.fillers ?? 0), 0);
    const vad = turns.filter(t => t.speechMs !== null && t.analyzedMs > 0);
    const analyzed = vad.reduce((n, t) => n + t.analyzedMs, 0);
    const voiced = vad.reduce((n, t) => n + (t.speechMs ?? 0), 0);
    const stats = [
        ['Average pace', duration ? Math.round(words * 60000 / duration) + ' wpm' : null, paced.length],
        ['Fillers in transcript', fillers.length ? count : null, fillers.length],
        ['Time speaking', analyzed ? percent(voiced, analyzed) : null, vad.length],
    ] as const;
    const rates = paced.map(t => t.wpm);
    const fastest = Math.max(...rates);
    const slowest = Math.min(...rates);
    return (
        <>
            <dl className="grid gap-2 sm:grid-cols-3">
                {stats.map(([label, value, samples]) => (
                    <div key={label} className="rounded-lg border border-white/10 bg-white/[.025] p-3">
                        <dt className="text-xs text-white/65">{label}</dt>
                        <dd className="mt-1 text-lg tabular-nums">{value ?? 'Not measured'}</dd>
                        {samples > 0 && <dd className="text-xs text-white/60">{samples} {samples === 1 ? 'answer' : 'answers'}</dd>}
                    </div>
                ))}
            </dl>
            {count > 0 ? (
                <p>Try replacing one “um” or “uh” with a short pause before your next point.</p>
            ) : rates.length > 1 && fastest !== slowest ? (
                <p>Your pace ranged from {slowest} to {fastest} wpm. Try repeating your fastest answer with a pause before the key result.</p>
            ) : (
                <p>For practice, try stating your main point first, then pausing before the example.</p>
            )}
        </>
    );
}

function Answer({ turn, entry, index, maxPace }: { turn: Turn; entry?: TranscriptEntry; index: number; maxPace: number }) {
    const time = entry && new Date(entry.timestamp);
    const coverage = turn.durationMs > 0 && turn.analyzedMs > 0
        ? percent(turn.analyzedMs, turn.durationMs) + ' audio coverage'
        : turn.durationMs ? 'Transcript and timing only' : 'Transcript only';
    const metrics = [
        ['Duration', turn.durationMs ? seconds(turn.durationMs) : null],
        ['Words', turn.words],
        ['Fillers', turn.fillers],
        ['Time speaking', turn.speechMs !== null && turn.analyzedMs ? percent(turn.speechMs, turn.analyzedMs) : null],
        ['Pauses', turn.pauseCount],
        ['Longest pause', turn.longestPauseMs ? seconds(turn.longestPauseMs) : null],
        ['Pitch range', turn.pitchRangeSt !== null ? turn.pitchRangeSt + ' semitones' : null],
        ['Energy range', turn.energyRangeDb !== null ? turn.energyRangeDb + ' dB' : null],
    ] as const;

    return (
        <details className="border-t border-white/10 py-1">
            <summary className="min-h-11 cursor-pointer py-3 text-white/90">
                <span className="inline-flex w-[calc(100%-1.5rem)] items-center justify-between gap-3 align-middle">
                    <span>Answer {index + 1}</span>
                    <span aria-hidden="true" className="h-1.5 flex-1 rounded bg-white/10">
                        {turn.wpm !== null && <span className="block h-full rounded bg-cyan-400" style={{ width: percent(turn.wpm, maxPace) }} />}
                    </span>
                    <span className="text-xs tabular-nums">{turn.wpm === null ? 'No pace estimate' : turn.wpm + ' wpm'}</span>
                </span>
            </summary>
            <div className="space-y-2 pb-4 text-xs leading-relaxed">
                <p className="text-white/65">
                    {time && Number.isFinite(time.getTime()) && <>Submitted at <time dateTime={time.toISOString()}>{time.toLocaleTimeString()}</time> · </>}
                    {coverage}
                </p>
                {entry?.text && <p className="line-clamp-2 wrap-anywhere">{entry.text}</p>}
                <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {metrics.map(([label, value]) => value !== null && (
                        <div key={label}>
                            <dt className="text-white/60">{label}</dt><dd className="text-white/90">{value}</dd>
                        </div>
                    ))}
                </dl>
            </div>
        </details>
    );
}

// This panel is mounted only for opted-in reports. It never gates the report,
// modifies grades, or passes measurements to the interview or plan generator.
export function VoiceCoachingReport({ sessionId, transcript }: { sessionId: string; transcript: TranscriptEntry[] }) {
    const url = API_BASE_URL + '/api/interview/voice-coaching/' + encodeURIComponent(sessionId);
    const [data, setData] = useState<VoiceData | null>(null);
    const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
    const [refresh, setRefresh] = useState(0);
    const [removal, setRemoval] = useState<'idle' | 'confirm' | 'deleting' | 'deleted' | 'failed'>('idle');
    const stop = removal === 'deleting' || removal === 'deleted' || removal === 'failed';

    useEffect(() => {
        if (stop) return;
        let cancelled = false;
        let retry: number | undefined;
        let request: AbortController;
        async function load(attempt: number) {
            request = new AbortController();
            const timeout = window.setTimeout(() => request.abort(), 5000);
            try {
                const res = await fetch(url, {
                    headers: { Authorization: 'Bearer ' + localStorage.getItem('token') },
                    signal: request.signal, cache: 'no-store',
                });
                if (!res.ok) throw new Error();
                const json = await res.json();
                if (cancelled) return;
                const next: VoiceData = json.data;
                if (!json.success || next?.version !== 1 || typeof next.enabled !== 'boolean' ||
                    !Number.isInteger(next.eligibleTurns) || !Array.isArray(next.turns) ||
                    next.turns.length > next.eligibleTurns || next.eligibleTurns > 256 ||
                    !next.turns.every(isValidTurn)) throw new Error();
                setData(next);
                // An accepted answer can arrive before its metrics. Missing
                // metrics are not silence and may never arrive after a dropout.
                if (next.enabled && next.turns.length < next.eligibleTurns && attempt < 2) {
                    retry = window.setTimeout(() => void load(attempt + 1), 1500 * (attempt + 1));
                } else {
                    setStatus('ready');
                }
            } catch {
                if (!cancelled) setStatus('error');
            } finally {
                clearTimeout(timeout);
            }
        }
        void load(0);
        return () => {
            cancelled = true;
            window.clearTimeout(retry);
            request.abort();
        };
    }, [url, refresh, stop]);

    async function remove() {
        setRemoval('deleting');
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 8000);
        try {
            const res = await fetch(url, {
                method: 'DELETE', signal: controller.signal,
                headers: { Authorization: 'Bearer ' + localStorage.getItem('token') },
            });
            if (!res.ok || !(await res.json()).success) throw new Error();
            setData(null);
            setRemoval('deleted');
        } catch {
            setRemoval('failed');
        } finally {
            clearTimeout(timeout);
        }
    }

    if (removal === 'deleted') return <p role="status" className="text-sm text-white/70 print:hidden">Voice measurements deleted. Your interview report is unchanged.</p>;
    if (data && !data.enabled) return null;
    const turns = data?.turns ?? [];
    const measuredIds = new Set(turns.map(t => t.transcriptId));
    // Preserve spoken-answer numbering if a preceding summary never arrived.
    const entries = new Map(transcript
        .filter(t => t.sender === 'user' && (t.voiceTurnId || measuredIds.has(t.id)))
        .map((entry, index) => [entry.id, { entry, index }]));
    const maxPace = Math.max(0, ...turns.map(t => t.wpm ?? 0));
    return (
        <GlassCard role="region" aria-labelledby="voice-heading" className="space-y-4 p-5 text-sm text-white/80 print:hidden">
            <header className="space-y-1">
                <h2 id="voice-heading" className="flex items-center gap-2 text-sm font-medium uppercase tracking-wider">
                    <AudioLines size={16} aria-hidden="true" className="text-cyan-400" /> Voice coaching
                </h2>
                <p className="text-xs leading-relaxed text-white/65">For your practice only. These measurements don’t affect your score. No recordings are saved by voice coaching.</p>
            </header>
            {data && turns.length > 0 && (
                <>
                    <Summary turns={turns} />
                    <div>
                        <h3 className="mb-2 text-xs font-medium uppercase tracking-wider text-white/70">Measured answers</h3>
                        <p className="mb-3 text-xs text-white/65">
                            {turns.length} of {data.eligibleTurns} spoken {data.eligibleTurns === 1 ? 'answer' : 'answers'}.
                            {maxPace > 0 && ' Bars compare pace with your fastest measured answer.'}
                        </p>
                        <div className="max-h-80 overflow-y-auto">
                            {turns.map((turn, index) => {
                                const match = entries.get(turn.transcriptId);
                                return <Answer key={turn.turnId} turn={turn} entry={match?.entry} index={match?.index ?? index} maxPace={maxPace} />;
                            })}
                        </div>
                    </div>
                    <details className="text-xs leading-relaxed text-white/70">
                        <summary className="cursor-pointer py-2">How to read these measurements</summary>
                        <p>Pace uses transcribed words per minute of answer time, including pauses. Very short answers may not have a rate. The transcript can miss fillers such as “um” and “uh”.</p>
                        <p className="mt-2">Speech time is the share of analyzed audio with detected speech. Pauses are gaps of at least 0.4 seconds between detected speech within an answer, not time between answers.</p>
                        <p className="mt-2">Pitch and energy show the spread between the 10th and 90th percentiles of usable samples. Microphone settings and noise can change these estimates. Missing measurements are omitted, not counted as zero.</p>
                    </details>
                </>
            )}
            <div role="status" className="text-xs text-white/70">
                {status === 'loading' && 'Checking for voice measurements…'}
                {status === 'error' && 'Couldn’t refresh voice measurements. Your interview report is still available.'}
                {status === 'ready' && !turns.length && 'No measurements were available for this interview.'}
                {status === 'ready' && data && turns.length > 0 && turns.length < data.eligibleTurns && 'Some answers have no measurements and are excluded from the totals.'}
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-white/10 pt-1">
                {status === 'error' && !stop && (
                    <button type="button" className={action} onClick={() => { setStatus('loading'); setRefresh(n => n + 1); }}>Try again</button>
                )}
                {removal === 'idle' ? (
                    <button type="button" className={action} onClick={() => setRemoval('confirm')}>Delete voice measurements</button>
                ) : (
                    <>
                        {removal === 'failed' && <p role="alert" className="w-full text-amber-300">Deletion couldn’t be confirmed. Try again or refresh this report.</p>}
                        <p className="w-full text-xs">Permanently delete voice measurements for this interview? Your transcript and report will stay.</p>
                        <button type="button" className={action + ' text-red-300'} onClick={remove} disabled={removal === 'deleting'}>
                            {removal === 'deleting' ? 'Deleting…' : 'Yes, delete measurements'}
                        </button>
                        <button type="button" className={action} onClick={() => setRemoval('idle')} disabled={removal === 'deleting'}>Cancel</button>
                    </>
                )}
            </div>
        </GlassCard>
    );
}
