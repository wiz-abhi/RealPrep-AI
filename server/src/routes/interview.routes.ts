import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
    startSession,
    endSession,
    endSessionWithoutReport,
    generateImprovementPlan,
    chat,
    chatStream,
    pauseSession,
    resumeSession,
    evaluateCode,
    getUserSessions,
    getReport,
    clearHistory,
    getSession,
    updateSessionDuration,
    updateElapsedTime,
} from '../controllers/interview.controller';
import { getVoiceCoaching, putVoiceCoaching, deleteVoiceCoaching } from '../controllers/voiceCoaching.controller';
import { authenticateToken } from '../middleware/auth.middleware';
import { validateBody } from '../middleware/validate.middleware';
import { startSessionSchema, chatSchema } from '../schemas';

const router = Router();
// Own budget, separate from the interview's chat/speech limits. Revocation
// remains available even when optional reporting has exhausted this limit.
const coachingLimiter = rateLimit({
    windowMs: 60_000,
    max: 90,
    keyGenerator: req => req.userId || 'unauthenticated',
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many voice coaching requests' },
});

// All interview endpoints require authentication. Ownership of the session
// is checked inside each handler (a bearer token alone doesn't grant access
// to someone else's sessionId).
router.post('/start', authenticateToken, validateBody(startSessionSchema), startSession);
router.get('/session/:sessionId', authenticateToken, getSession);
router.put('/session/:sessionId/duration', authenticateToken, updateSessionDuration);
router.put('/session/:sessionId/elapsed', authenticateToken, updateElapsedTime);
router.get('/history', authenticateToken, getUserSessions);
router.delete('/clear-history', authenticateToken, clearHistory);
router.get('/report/:sessionId', authenticateToken, getReport);
router.route('/voice-coaching/:sessionId')
    .all(authenticateToken)
    .get(coachingLimiter, getVoiceCoaching)
    .put(coachingLimiter, putVoiceCoaching)
    .delete(deleteVoiceCoaching);
router.post('/chat', authenticateToken, validateBody(chatSchema), chat);
router.post('/chat-stream', authenticateToken, validateBody(chatSchema), chatStream);
router.post('/pause', authenticateToken, pauseSession);
router.post('/resume', authenticateToken, resumeSession);
router.post('/code', authenticateToken, evaluateCode);
router.post('/end', authenticateToken, endSession);
router.post('/end-quick', authenticateToken, endSessionWithoutReport);
router.post('/improvement-plan', authenticateToken, generateImprovementPlan);

export default router;
