import { z } from 'zod';

// ── Auth ──
export const registerSchema = z.object({
    email: z.string().email().max(254),
    password: z.string().min(6).max(128),
    name: z.string().min(1).max(100).optional(),
});

export const loginSchema = z.object({
    email: z.string().email().max(254),
    password: z.string().min(1).max(128),
});

export const forgotPasswordSchema = z.object({
    email: z.string().email().max(254),
});

export const resetPasswordSchema = z.object({
    email: z.string().email().max(254),
    token: z.string().min(16).max(256),
    newPassword: z.string().min(6).max(128),
});

// ── Payment ──
export const createOrderSchema = z.object({
    amount: z.number().int().min(1).max(100000), // INR
});

export const verifyPaymentSchema = z.object({
    razorpay_order_id: z.string().min(1).max(128),
    razorpay_payment_id: z.string().min(1).max(128),
    razorpay_signature: z.string().min(1).max(256),
});

// ── Interview ──
export const startSessionSchema = z.object({
    resumeId: z.string().uuid(),
    voiceCoaching: z.boolean().optional(),
    instructionPrompt: z.string().max(500).optional().nullable(),
    interviewType: z.enum(['technical', 'behavioral', 'systemDesign']).optional(),
    durationMinutes: z.number().int().min(1).max(120).optional(),
    // legacy field some clients still send; ignored server-side
    userId: z.string().optional(),
}).passthrough();

export const chatSchema = z.object({
    sessionId: z.string().uuid(),
    message: z.string().min(1).max(8000),
    voiceTurnId: z.string().uuid().optional(),
}).passthrough();

// Validate newly generated output before handing it to Prisma and the report UI.
const interviewScore = z.number().min(0).max(100);

export const interviewReportSchema = z.object({
    score: interviewScore.transform(Math.round),
    summary: z.string(),
    strengths: z.array(z.string()),
    improvements: z.array(z.string()),
    technicalAccuracy: interviewScore,
    communicationSkills: interviewScore,
    problemSolving: interviewScore,
    questionAnalysis: z.array(z.object({
        question: z.string(),
        answer: z.string(),
        score: interviewScore,
        feedback: z.string(),
    })).default([]),
});

export const improvementPlanSchema = z.object({
    technicalPlan: z.object({
        gaps: z.array(z.string()),
        resources: z.array(z.string()),
        practiceExercises: z.array(z.string()),
        timeline: z.string(),
    }),
    communicationPlan: z.object({
        currentLevel: z.string(),
        improvements: z.array(z.string()),
        techniques: z.array(z.string()),
    }),
    emotionalReadiness: z.object({
        stressManagement: z.array(z.string()),
        confidenceBuilding: z.array(z.string()),
        interviewAnxiety: z.array(z.string()),
    }),
    actionItems: z.array(z.object({
        task: z.string(),
        priority: z.enum(['high', 'medium', 'low']),
        deadline: z.string(),
    })),
    overallAdvice: z.string(),
});
