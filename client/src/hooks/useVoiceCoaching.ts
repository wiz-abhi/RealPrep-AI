import { useCallback, useEffect, useRef, useState } from 'react';
import { createCoach, type VoiceCoach } from '../lib/voiceCoaching/controller';
import { API_BASE_URL } from '../config/api';
import { observeCapture } from './sarvamSttStream';

const coachingUrl = (sessionId: string) =>
    API_BASE_URL + '/api/interview/voice-coaching/' + encodeURIComponent(sessionId);

export function useVoiceCoaching(sessionId: string | undefined, streaming: boolean, listening: boolean) {
    const [consentId, setConsentId] = useState<string>();
    const [revokedId, setRevokedId] = useState<string>();
    const [deleteStatus, setDeleteStatus] = useState<'idle' | 'busy' | 'failed'>('idle');
    const optedIn = !!sessionId && consentId === sessionId && import.meta.env.VITE_VOICE_COACHING === 'on';
    const active = optedIn && sessionId !== revokedId;
    const coach = useRef<VoiceCoach | null>(null);

    useEffect(() => {
        if (!active || !sessionId || !listening) return;
        const instance = createCoach(coachingUrl(sessionId), streaming ? observeCapture : undefined);
        coach.current = instance;
        return () => {
            instance.dispose();
            coach.current = null;
        };
    }, [active, sessionId, streaming, listening]);

    const revoke = useCallback(async () => {
        if (!sessionId) return;
        coach.current?.dispose(true);
        coach.current = null;
        setRevokedId(sessionId);
        setDeleteStatus('busy');
        try {
            const res = await fetch(coachingUrl(sessionId), {
                method: 'DELETE',
                headers: { Authorization: 'Bearer ' + localStorage.getItem('token') },
                signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) throw new Error('Not deleted');
            setDeleteStatus('idle');
        } catch {
            setDeleteStatus('failed');
        }
    }, [sessionId]);

    const prepare = useCallback((text: string) => {
        try { return coach.current?.prepare(text); }
        catch { return undefined; } // e.g. restrictive browser privacy settings
    }, []);
    return { active, optedIn, coach, setConsentId, prepare, revoke, deleteStatus };
}
