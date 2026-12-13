import { useEffect, useState, type RefObject } from 'react';
import type { VoiceCoach } from '../lib/voiceCoaching/controller';

type Props = {
    coach: RefObject<VoiceCoach | null>;
    recording: boolean;
    streaming: boolean;
    revoke: () => void;
    deleteStatus: 'idle' | 'busy' | 'failed';
};

export function VoiceBadge({ coach, recording, streaming, revoke, deleteStatus }: Props) {
    const [showLevel, setShowLevel] = useState(false);
    const [db, setDb] = useState<number | null>(null);
    useEffect(() => {
        if (!showLevel || !recording || !streaming) return;
        let timer: number;
        const unsubscribe = coach.current?.listen(value => {
            setDb(value);
            window.clearTimeout(timer);
            timer = window.setTimeout(() => setDb(null), 900);
        });
        return () => {
            window.clearTimeout(timer);
            unsubscribe?.();
            setDb(null);
        };
    }, [coach, showLevel, recording, streaming]);

    return (
        <div className="flex shrink-0 items-center gap-2 rounded-lg bg-white/5 px-2 text-xs text-white/80 md:mr-2">
            {deleteStatus !== 'idle' ? (
                deleteStatus === 'busy' ? <span>Removing metrics…</span> :
                    <button type="button" onClick={revoke} className="py-1 text-amber-200">
                        Stopped. Retry deletion
                    </button>
            ) : (
                <>
                    {streaming ? (
                        <button type="button" aria-pressed={showLevel}
                            aria-label={showLevel ? 'Hide live mic level' : 'Show live mic level'}
                            onClick={() => setShowLevel(prev => !prev)}
                            className="flex min-h-8 items-center gap-2 text-emerald-200">
                            {!showLevel ? 'Show mic level' : recording && db !== null ? (
                                <>
                                    Mic
                                    <meter min={-60} max={0} value={Math.max(-60, db)}
                                        aria-label="Microphone level in dBFS" className="w-14" />
                                </>
                            ) : 'Hide mic level'}
                        </button>
                    ) : <span>Transcript coaching</span>}
                    <button type="button" onClick={revoke} aria-label="Turn off voice coaching"
                        title="Stop coaching and delete these measurements"
                        className="min-h-8 px-1 text-white/75 underline underline-offset-2 hover:text-white">
                        Turn off coaching
                    </button>
                </>
            )}
        </div>
    );
}
