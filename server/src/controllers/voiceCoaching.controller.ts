import { Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../db';

// These are client-reported practice observations, not trusted inputs to the
// interviewer, scoring, billing or hiring decisions. No strings except UUIDs.
const MAX_TURNS = 256;
const milliseconds = z.number().int().min(0).max(7_200_000);
const wordCount = z.number().int().min(0).max(8_000);
const turnSchema = z.strictObject({
    turnId: z.string().uuid(),
    durationMs: milliseconds,
    analyzedMs: milliseconds,
    speechMs: milliseconds.nullable(),
    pauseCount: z.number().int().min(0).max(18_000).nullable(),
    longestPauseMs: milliseconds.nullable(),
    words: wordCount.nullable(),
    fillers: wordCount.nullable(),
    wpm: z.number().int().min(1).max(400).nullable(),
    pitchRangeSt: z.number().min(0).max(30).nullable(),
    energyRangeDb: z.number().min(0).max(60).nullable(),
}).refine(t => {
    if (t.analyzedMs > t.durationMs || (t.speechMs ?? 0) > t.analyzedMs) return false;
    if ((t.longestPauseMs ?? 0) > t.analyzedMs) return false;
    if (!t.analyzedMs && [t.speechMs, t.longestPauseMs, t.pauseCount, t.pitchRangeSt, t.energyRangeDb]
        .some(value => value !== null)) return false;
    if (t.fillers !== null && (t.words === null || t.fillers > t.words)) return false;
    if (t.wpm !== null && (t.durationMs < 5000 || (t.words ?? 0) < 5)) return false;
    return true;
});

const turnList = z.array(turnSchema).max(MAX_TURNS)
    .refine(turns => new Set(turns.map(turn => turn.turnId)).size === turns.length);
export const voiceBatchSchema = z.strictObject({
    version: z.literal(1),
    turns: turnList.min(1),
});
type Turn = z.infer<typeof turnSchema>;

function owner(req: Request, res: Response) {
    res.set('Cache-Control', 'private, no-store');
    if (!req.userId) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
    }
    const id = z.string().uuid().safeParse(req.params.sessionId);
    if (!id.success) {
        res.status(400).json({ error: 'Invalid session' });
        return;
    }
    return { id: id.data, userId: req.userId };
}

async function readCoaching(where: { id: string; userId: string }) {
    const data = await prisma.session.findFirst({
        where,
        select: {
            voiceCoachingEnabled: true,
            voiceCoaching: { select: { revision: true, turns: true } },
            transcript: {
                where: { sender: 'user', voiceTurnId: { not: null } },
                select: { id: true, voiceTurnId: true },
                orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
                take: MAX_TURNS,
            },
        },
    });
    if (!data) return null;
    if (!data.voiceCoachingEnabled || !data.voiceCoaching) return { enabled: false as const };
    // Never guess which answer a duplicate/replayed ID represents.
    const ids = new Map<string, string | null>();
    for (const { id, voiceTurnId } of data.transcript) {
        if (voiceTurnId) ids.set(voiceTurnId, ids.has(voiceTurnId) ? null : id);
    }
    const saved = turnList.parse(data.voiceCoaching.turns);
    const byId = new Map(saved.map(turn => [turn.turnId, turn]));
    const turns: (Turn & { transcriptId: string })[] = [];
    for (const [turnId, transcriptId] of ids) {
        const savedTurn = byId.get(turnId);
        if (transcriptId && savedTurn) turns.push({ ...savedTurn, transcriptId });
    }
    return {
        enabled: true as const, ids, turns, saved, revision: data.voiceCoaching.revision,
        eligibleTurns: [...ids.values()].filter(Boolean).length,
    };
}

const unavailable = (res: Response) =>
    res.status(503).json({ error: 'Voice coaching unavailable' });

export async function getVoiceCoaching(req: Request, res: Response) {
    const where = owner(req, res);
    if (!where) return;
    try {
        const data = await readCoaching(where);
        if (!data) return res.status(404).json({ error: 'Session not found' });
        return res.json({
            success: true,
            data: {
                version: 1, enabled: data.enabled,
                eligibleTurns: data.enabled ? data.eligibleTurns : 0,
                turns: data.enabled ? data.turns : [],
            },
        });
    } catch { return unavailable(res); }
}

export async function putVoiceCoaching(req: Request, res: Response) {
    const where = owner(req, res);
    if (!where) return;
    // Bound count before Zod allocates an issue for every invalid array element.
    if (!Array.isArray(req.body?.turns) || req.body.turns.length > MAX_TURNS) {
        return res.status(400).json({ error: 'Invalid voice metrics' });
    }
    const parsed = voiceBatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid voice metrics' });
    try {
        // Updates may arrive out of order (including after /end). Never create
        // consent here; a revoked record cannot be recreated by a late upload.
        for (let attempt = 0; attempt < 3; attempt++) {
            const data = await readCoaching(where);
            if (!data) return res.status(404).json({ error: 'Session not found' });
            if (!data.enabled) return res.status(403).json({ error: 'Voice coaching disabled' });
            const merged = new Map(data.saved.map(turn => [turn.turnId, turn]));
            for (const turn of parsed.data.turns) {
                if (!data.ids.get(turn.turnId)) {
                    return res.status(409).json({ error: 'No matching voice answer' });
                }
                // Final observations only: retries cannot overwrite accepted measurements.
                if (!merged.has(turn.turnId)) merged.set(turn.turnId, turn);
            }
            if (merged.size === data.saved.length) return res.json({ success: true });
            if (merged.size > MAX_TURNS) return res.status(409).json({ error: 'Voice report full' });
            const result = await prisma.voiceCoaching.updateMany({
                where: {
                    sessionId: where.id, revision: data.revision,
                    session: { userId: where.userId, voiceCoachingEnabled: true },
                },
                data: { turns: [...merged.values()], revision: { increment: 1 } },
            });
            if (result.count === 1) return res.json({ success: true });
        }
        return res.status(409).json({ error: 'Voice metrics changed, retry later' });
    } catch { return unavailable(res); }
}

// Shared by explicit revocation and end-without-report. Session deletion (clear
// history or account removal) also removes the coaching row via the foreign key.
function eraseVoiceCoaching(id: string, userId: string) {
    return [
        prisma.voiceCoaching.deleteMany({ where: { sessionId: id, session: { userId } } }),
        prisma.transcript.updateMany({
            where: { sessionId: id, session: { userId }, voiceTurnId: { not: null } },
            data: { voiceTurnId: null },
        }),
    ] as const;
}

// /end-quick disables coaching atomically with close. Do not delay a refund or
// fail an interview if cleanup is temporarily unavailable. A crash can leave
// inaccessible numeric summaries until explicit deletion or cascading cleanup.
export async function cleanClosedCoaching(id: string, userId: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await prisma.$transaction([...eraseVoiceCoaching(id, userId)]);
            return;
        } catch {
            if (!attempt) await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }
    console.warn('Coaching cleanup deferred; access remains disabled.');
}

export async function deleteVoiceCoaching(req: Request, res: Response) {
    const where = owner(req, res);
    if (!where) return;
    try {
        const [result] = await prisma.$transaction([
            prisma.session.updateMany({ where, data: { voiceCoachingEnabled: false } }),
            ...eraseVoiceCoaching(where.id, where.userId),
        ]);
        if (!result.count) return res.status(404).json({ error: 'Session not found' });
        return res.json({ success: true });
    } catch { return unavailable(res); }
}
