import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';
import prisma from '../db';
import { endSessionWithoutReport } from '../controllers/interview.controller';
import { chatSchema, startSessionSchema } from '../schemas';
import {
    deleteVoiceCoaching, getVoiceCoaching, putVoiceCoaching, voiceBatchSchema,
} from '../controllers/voiceCoaching.controller';

vi.mock('../db', () => ({
    default: {
        session: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
        voiceCoaching: { updateMany: vi.fn(), deleteMany: vi.fn() },
        transcript: { updateMany: vi.fn() },
        $transaction: vi.fn(),
    },
}));

const sessionId = 'db5a6072-f682-4baa-aa1d-d71cdff6d7a1';
const turnId = '0a9db25a-0967-41f9-85ca-7ae9d9d63d1d';
const nextId = '66c3cc13-f61f-478c-a05f-6c1172bddeda';
const userId = 'owner';
const turn = {
    turnId, durationMs: 10000, analyzedMs: 9600, speechMs: 8200,
    pauseCount: 1, longestPauseMs: 650, words: 20, fillers: 1, wpm: 120,
    pitchRangeSt: 4.5, energyRangeDb: 7.3,
};
const batch = { version: 1, turns: [turn] };
const record = {
    voiceCoachingEnabled: true,
    voiceCoaching: { revision: 0, turns: [] },
    transcript: [{ id: 'first', voiceTurnId: turnId }, { id: 'second', voiceTurnId: nextId }],
};

function request(body: unknown = batch) {
    return { userId, params: { sessionId }, body } as unknown as Request;
}
function response() {
    return {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
        set: vi.fn().mockReturnThis(),
    } as unknown as Response;
}

describe('voice metric boundary', () => {
    it('keeps legacy start and chat clients, rejects malformed consent and IDs', () => {
        expect(startSessionSchema.safeParse({ resumeId: sessionId }).success).toBe(true);
        expect(startSessionSchema.safeParse({ resumeId: sessionId, voiceCoaching: 'yes' }).success).toBe(false);
        expect(chatSchema.safeParse({ sessionId, message: 'test' }).success).toBe(true);
        expect(chatSchema.safeParse({ sessionId, message: 'test', voiceTurnId: 'text' }).success).toBe(false);
    });

    it.each([
        { ...batch, audio: 'not a metric' },
        { ...batch, version: 2 },
        { version: 1, turns: [] },
        { version: 1, turns: [turn, turn] },
        { version: 1, turns: Array.from({ length: 257 }, () => ({ ...turn, turnId: crypto.randomUUID() })) },
        ...[
            { text: 'transcript' }, { audio: [1, 2] }, { emotion: 'nervous' }, { pitchRangeSt: Infinity },
            { durationMs: -1 }, { analyzedMs: 10001 }, { speechMs: 9601 },
            { analyzedMs: 0 }, { longestPauseMs: 9999 }, { pauseCount: 0.2 },
            { words: 0 }, { fillers: 21 }, { wpm: 401 }, { wpm: '120' }, { energyRangeDb: 100 },
            { turnId: 'not-a-uuid' }, { turnId: null },
        ].map(change => ({ version: 1, turns: [{ ...turn, ...change }] })),
    ])('rejects invalid or unapproved fields (%#)', body => {
        expect(voiceBatchSchema.safeParse(body).success).toBe(false);
    });

    it('accepts missing data without pretending an answer was silent', () => {
        expect(voiceBatchSchema.safeParse({ version: 1, turns: [{
            ...turn, durationMs: 0, analyzedMs: 0, speechMs: null, pauseCount: null,
            longestPauseMs: null, pitchRangeSt: null, energyRangeDb: null, wpm: null,
        }] }).success).toBe(true);
    });
});

describe('owner-only voice coaching', () => {
    const read = vi.mocked(prisma.session.findFirst);
    const write = vi.mocked(prisma.voiceCoaching.updateMany);
    beforeEach(() => {
        vi.resetAllMocks();
        read.mockResolvedValue(record as any);
        write.mockResolvedValue({ count: 1 });
    });

    it.each([getVoiceCoaching, putVoiceCoaching, deleteVoiceCoaching])('rejects requests without a user', async handle => {
        const res = response();
        const req = request();
        req.userId = undefined;
        await handle(req, res);
        expect(res.status).toHaveBeenCalledWith(401);
        expect(read).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each([getVoiceCoaching, putVoiceCoaching])('scopes lookups by owner and session without disclosing a foreign session', async handle => {
        read.mockResolvedValue(null);
        const res = response();
        await handle(request(), res);
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ where: { id: sessionId, userId } }));
        expect(res.status).toHaveBeenCalledWith(404);
        expect(write).not.toHaveBeenCalled();
    });

    it('rejects audio and invalid batches before database access', async () => {
        const res = response();
        await putVoiceCoaching(request({ ...batch, wav: 'data' }), res);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(read).not.toHaveBeenCalled();
    });

    it('reports only matched turns in accepted order and skips stale or ambiguous IDs', async () => {
        const transcript = [...record.transcript, { voiceTurnId: nextId, id: 'duplicate' }];
        read.mockResolvedValue({ ...record, transcript, voiceCoaching: {
            revision: 2, turns: [{ ...turn, turnId: nextId }, turn],
        } } as any);
        const res = response();
        await getVoiceCoaching(request(), res);
        expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
        expect(res.json).toHaveBeenCalledWith({
            success: true, data: { enabled: true, version: 1, eligibleTurns: 1, turns: [{ ...turn, transcriptId: 'first' }] },
        });
    });

    it('never saves an unknown or ambiguous turn', async () => {
        for (const transcript of [[], [record.transcript[0], record.transcript[0]]]) {
            read.mockResolvedValue({ ...record, transcript } as any);
            const res = response();
            await putVoiceCoaching(request(), res);
            expect(res.status).toHaveBeenCalledWith(409);
        }
        expect(write).not.toHaveBeenCalled();
    });

    it('merges concurrent answers after a revision race and is replay-safe', async () => {
        const other = { ...turn, turnId: nextId };
        write.mockResolvedValueOnce({ count: 0 });
        read.mockResolvedValueOnce(record as any)
            .mockResolvedValueOnce({ ...record, voiceCoaching: { revision: 1, turns: [other] } } as any)
            .mockResolvedValueOnce({ ...record, voiceCoaching: { revision: 2, turns: [other, turn] } } as any);
        const res = response();
        await putVoiceCoaching(request(), res);
        expect(write).toHaveBeenLastCalledWith({
            where: { sessionId, revision: 1, session: { userId, voiceCoachingEnabled: true } },
            data: { turns: [other, turn], revision: { increment: 1 } },
        });
        await putVoiceCoaching(request(), res);
        expect(write).toHaveBeenCalledTimes(2);
        expect(res.json).toHaveBeenCalledWith({ success: true });
    });

    it('does not resurrect deleted metrics after a late write', async () => {
        write.mockResolvedValueOnce({ count: 0 });
        read.mockResolvedValueOnce(record as any)
            .mockResolvedValue({ ...record, voiceCoachingEnabled: false, voiceCoaching: null } as any);
        const res = response();
        await putVoiceCoaching(request(), res);
        expect(write).toHaveBeenCalledTimes(1);
        expect(res.status).toHaveBeenCalledWith(403);
        await getVoiceCoaching(request(), res);
        expect(res.json).toHaveBeenCalledWith({
            success: true, data: { version: 1, enabled: false, turns: [], eligibleTurns: 0 },
        });
    });

    it('revokes and deletes summaries and correlation IDs together, scoped to the owner', async () => {
        vi.mocked(prisma.$transaction).mockResolvedValue([{ count: 1 }] as any);
        const res = response();
        await deleteVoiceCoaching(request(), res);
        expect(prisma.session.updateMany).toHaveBeenCalledWith({
            where: { id: sessionId, userId }, data: { voiceCoachingEnabled: false },
        });
        expect(prisma.voiceCoaching.deleteMany).toHaveBeenCalledWith({ where: { sessionId, session: { userId } } });
        expect(prisma.transcript.updateMany).toHaveBeenCalledWith({
            where: { sessionId, session: { userId }, voiceTurnId: { not: null } }, data: { voiceTurnId: null },
        });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(res.json).toHaveBeenCalledWith({ success: true });
    });

    it('does not echo database failures or data', async () => {
        read.mockRejectedValue(new Error('private'));
        const res = response();
        await getVoiceCoaching(request(), res);
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.json).toHaveBeenCalledWith({ error: 'Voice coaching unavailable' });
    });
});

describe('end without a report', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.mocked(prisma.session.updateMany).mockResolvedValue({ count: 1 });
    });

    it('closes a regular session without touching the coaching service', async () => {
        vi.mocked(prisma.session.findUnique).mockResolvedValue({
            id: sessionId, userId, voiceCoachingEnabled: false,
        } as any);
        const res = response();
        await endSessionWithoutReport(request({ sessionId }), res);
        expect(prisma.session.update).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: sessionId }, data: expect.objectContaining({ status: 'completed' }),
        }));
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.voiceCoaching.deleteMany).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('disables uploads before replying, even when cleanup fails', async () => {
        vi.useFakeTimers();
        try {
            vi.mocked(prisma.session.findUnique).mockResolvedValue({
                id: sessionId, userId, voiceCoachingEnabled: true,
            } as any);
            vi.mocked(prisma.$transaction)
                .mockRejectedValueOnce(new Error('transient outage'))
                .mockResolvedValueOnce([{}]);
            const res = response();
            await endSessionWithoutReport(request({ sessionId }), res);
            expect(prisma.session.update).toHaveBeenCalledWith(expect.objectContaining({
                data: expect.objectContaining({ status: 'completed', voiceCoachingEnabled: false }),
            }));
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
            expect(prisma.$transaction).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1000);
            expect(prisma.$transaction).toHaveBeenCalledTimes(2);
            expect(prisma.session.update).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
