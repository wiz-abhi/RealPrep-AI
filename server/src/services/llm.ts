import dotenv from 'dotenv';
import { setTimeout as delayFor } from 'node:timers/promises';
import type { ZodType } from 'zod';
dotenv.config();

type Role = 'system' | 'user' | 'assistant';
type Message = { role: Role; content: string };

export type HistoryEntry = { role: string; parts: string };

type ModelPurpose = 'chat' | 'report';
type CompletionMessage = { content?: unknown };
type CompletionChoice = { message?: CompletionMessage; finish_reason?: string };
const REQUEST_TIMEOUT_MS = 60_000;
const SARVAM_CHAT_MODEL = 'sarvam-105b-conversations';
const SARVAM_REPORT_MODEL = 'sarvam-105b';

class ChatHttpError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}

class RecoverableStreamError extends Error {}

function isTransientStatus(status: number): boolean {
    return [408, 429, 500, 502, 503, 504].includes(status);
}

function sarvamModel(configured: string | undefined, defaultModel: string): string {
    const model = configured?.trim();
    // Older installations may still have these values set on the server.
    return !model || model === 'sarvam-30b' || model === 'sarvam-m' ? defaultModel : model;
}

function requiredEnv(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

function getProviderConfig(): {
    name: 'Azure OpenAI' | 'Sarvam';
    url: string;
    headers: Record<string, string>;
    chatModel: string;
    reportModel: string;
} {
    const provider = process.env.LLM_PROVIDER?.trim() || 'sarvam';

    if (provider === 'azure-openai') {
        const endpointValue = requiredEnv('AZURE_OPENAI_ENDPOINT');
        const endpoint = URL.canParse(endpointValue) ? new URL(endpointValue) : undefined;
        if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
            endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
            throw new Error('AZURE_OPENAI_ENDPOINT must be an HTTPS resource endpoint');
        }
        const chatModel = requiredEnv('AZURE_OPENAI_CHAT_DEPLOYMENT');
        return {
            name: 'Azure OpenAI',
            url: new URL('/openai/v1/chat/completions', endpoint).href,
            headers: { 'Content-Type': 'application/json', 'api-key': requiredEnv('AZURE_OPENAI_API_KEY') },
            chatModel,
            reportModel: process.env.AZURE_OPENAI_REPORT_DEPLOYMENT?.trim() || chatModel,
        };
    }

    if (provider !== 'sarvam') {
        throw new Error('LLM_PROVIDER must be sarvam or azure-openai');
    }

    return {
        name: 'Sarvam',
        url: 'https://api.sarvam.ai/v1/chat/completions',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${requiredEnv('SARVAM_API_KEY')}` },
        chatModel: sarvamModel(process.env.SARVAM_CHAT_MODEL, SARVAM_CHAT_MODEL),
        reportModel: sarvamModel(process.env.SARVAM_REPORT_MODEL, SARVAM_REPORT_MODEL),
    };
}

export function validateLlmConfig(): void {
    getProviderConfig();
}

function chatRequest(purpose: ModelPurpose, messages: Message[], stream: boolean, temperature: number) {
    const { name, url, headers, chatModel, reportModel } = getProviderConfig();
    const body = { model: purpose === 'report' ? reportModel : chatModel, messages, stream };

    if (name === 'Azure OpenAI') {
        return {
            name, url, headers,
            body: JSON.stringify({ ...body, max_completion_tokens: stream ? 2048 : 4000 }),
        };
    }

    const configuredMaxTokens = Number(process.env.SARVAM_MAX_TOKENS);
    const maxTokens = Number.isInteger(configuredMaxTokens) && configuredMaxTokens > 0
        ? Math.min(configuredMaxTokens, 4096)
        : 4000;
    return {
        name, url, headers,
        body: JSON.stringify({
            ...body,
            temperature,
            max_tokens: stream ? Math.min(2048, maxTokens) : maxTokens,
            reasoning_effort: null,
        }),
    };
}

async function callChat(
    purpose: ModelPurpose,
    messages: Message[],
    { temperature = 0.7, signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS), maxRetries = 3 } = {}
): Promise<string> {
    const { name, url, headers, body } = chatRequest(purpose, messages, false, temperature);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        let res: Response;
        let choice: CompletionChoice | undefined;
        const delay = 2000 * 2 ** attempt;
        try {
            res = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal });
            if (res.ok) {
                const data = await res.json() as { choices?: CompletionChoice[] };
                choice = data?.choices?.[0];
            }
        } catch (error) {
            if (signal.aborted || attempt === maxRetries) {
                if (error instanceof SyntaxError) throw new Error(`${name} returned invalid response JSON`);
                throw error;
            }
            await delayFor(delay, undefined, { signal });
            continue;
        }

        if (res.ok) {
            const content = choice?.message?.content;
            if (typeof content !== 'string' || !content.trim() ||
                (name === 'Azure OpenAI' && choice?.finish_reason !== 'stop')) {
                throw new Error(`${name} returned an incomplete or empty completion`);
            }
            return content;
        }

        // Upstream error bodies can contain parts of the interview prompt.
        await res.body?.cancel().catch(() => {});
        if (attempt === maxRetries || !isTransientStatus(res.status)) {
            throw new ChatHttpError(`${name} API ${res.status}`, res.status);
        }
        console.warn(`${name} ${res.status}. Retrying in ${delay}ms... (${maxRetries - attempt} left)`);
        await delayFor(delay, undefined, { signal });
    }
    throw new Error(`${name} request failed`);
}

/**
 * Yield text deltas from an OpenAI-compatible chat completion stream.
 */
async function* streamChat(
    purpose: ModelPurpose,
    messages: Message[],
    signal: AbortSignal
): AsyncGenerator<string> {
    const { name, url, headers, body } = chatRequest(purpose, messages, true, 0.7);
    const res = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal });

    if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new ChatHttpError(`${name} stream ${res.status}`, res.status);
    }
    if (!res.body) {
        throw new RecoverableStreamError(`${name} stream: response has no body`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let stopped = false;
    let hasText = false;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            // OpenAI-style SSE: `data: {...}\n\n` chunks, plus final `data: [DONE]`.
            let idx: number;
            while ((idx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, idx).trim();
                buffer = buffer.slice(idx + 1);
                if (!line.startsWith('data:')) continue;
                const data = line.slice(5).trim();
                if (!data) continue;
                if (data === '[DONE]') {
                    if (!hasText) throw new RecoverableStreamError(`${name} stream returned no text`);
                    if (name === 'Azure OpenAI' && !stopped) throw new Error('Azure OpenAI stream ended before completion');
                    return;
                }
                let event;
                try {
                    event = JSON.parse(data);
                } catch {
                    continue;
                }
                if (event?.error) throw new Error(`${name} stream returned an error`);
                const choice = event?.choices?.[0];
                if (name === 'Azure OpenAI' && choice?.finish_reason) {
                    if (choice.finish_reason !== 'stop') throw new Error('Azure OpenAI stream returned an incomplete completion');
                    stopped = true;
                }
                const delta: unknown = choice?.delta?.content;
                if (typeof delta === 'string' && delta.length > 0 && (hasText || delta.trim())) {
                    hasText = true;
                    yield delta;
                }
            }
        }
        if (!hasText) throw new RecoverableStreamError(`${name} stream returned no text`);
        if (name === 'Azure OpenAI' && !stopped) throw new Error('Azure OpenAI stream ended before completion');
    } finally {
        try {
            await reader.cancel();
        } catch {
            /* noop */
        }
    }
}

function historyToMessages(history: HistoryEntry[]): Message[] {
    return history.map(h => ({
        role: h.role === 'model' ? 'assistant' : 'user',
        content: h.parts,
    }));
}

class LlmService {
    constructor(private readonly purpose: ModelPurpose) {}

    async generateInterviewResponse(
        systemInstruction: string,
        history: HistoryEntry[],
        input: string
    ): Promise<string> {
        const messages: Message[] = [
            { role: 'system', content: systemInstruction },
            ...historyToMessages(history),
            { role: 'user', content: input },
        ];
        return callChat(this.purpose, messages);
    }

    /**
     * Streaming variant of generateInterviewResponse. Yields incremental text
     * chunks so the caller can update the UI (and TTS) in real time.
     */
    async *generateInterviewResponseStream(
        systemInstruction: string,
        history: HistoryEntry[],
        input: string,
        signal?: AbortSignal
    ): AsyncGenerator<string> {
        const messages: Message[] = [
            { role: 'system', content: systemInstruction },
            ...historyToMessages(history),
            { role: 'user', content: input },
        ];
        const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
        let sentText = false;
        try {
            for await (const delta of streamChat(this.purpose, messages, requestSignal)) {
                sentText = true;
                yield delta;
            }
        } catch (error) {
            const recoverable = error instanceof RecoverableStreamError || error instanceof TypeError ||
                (error instanceof ChatHttpError && isTransientStatus(error.status));
            if (sentText || requestSignal.aborted || !recoverable) throw error;

            // The controller has already saved the user's answer. Recover inside
            // this turn so the client doesn't send and save it a second time.
            console.warn('Interview stream failed before the first reply. Trying a non-streaming completion.',
                error instanceof Error ? error.message : undefined);
            yield await callChat(this.purpose, messages, { signal: requestSignal, maxRetries: 0 });
        }
    }

    async generateInitialGreeting(systemInstruction: string, context: string): Promise<string> {
        const prompt = `Based on this candidate context, generate your opening greeting:

${context}

IMPORTANT INSTRUCTIONS:
1. Greet the candidate by their name (from context above)
2. Introduce yourself as the interviewer (use your persona name from system instructions)
3. Ask the candidate to introduce themselves, their areas of expertise, and anything they want you to know about them
4. Keep it warm, professional, and conversational
5. Do NOT use any markdown formatting - this will be spoken aloud

Example structure (adapt to your persona):
"Hi [Name]! I'm [Your Name], and I'll be your interviewer today. Before we dive in, I'd love to hear a bit about you. Could you introduce yourself and tell me about your areas of expertise and anything you think would be helpful for me to know?"`;

        const messages: Message[] = [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: prompt },
        ];
        return callChat(this.purpose, messages);
    }

    async generateText(prompt: string): Promise<string> {
        const messages: Message[] = [
            { role: 'user', content: prompt },
        ];
        const text = await callChat(this.purpose, messages, { temperature: 0.3 });
        return text.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();
    }
}

/**
 * Best-effort extraction of a JSON object from LLM output: strips <think>
 * reasoning blocks and returns the substring between the first '{' and the
 * last '}'. Sarvam models sometimes wrap JSON in prose or reasoning.
 */
export const extractJsonObject = (text: string): string => {
    const cleaned = String(text || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) return cleaned.slice(start, end + 1);
    return cleaned;
};

// Shared instances — cheap and reused across requests.
export const llm = new LlmService('chat');
const llmReport = new LlmService('report');

export async function generateReportJson<T>(prompt: string, schema: ZodType<T>): Promise<T> {
    for (const model of [llmReport, llm]) {
        const modelLabel = model === llmReport ? 'Report model' : 'Chat model';
        let text: string;
        try {
            text = await model.generateText(prompt);
        } catch (error) {
            console.warn(`${modelLabel} request failed.`, error instanceof Error ? error.message : 'Unknown error');
            continue;
        }
        try {
            return schema.parse(JSON.parse(extractJsonObject(text)));
        } catch {
            // Avoid logging parse errors that can include interview text.
            console.warn(`${modelLabel} returned invalid report data.`);
        }
    }
    throw new Error('Neither report nor chat model returned valid report data');
}
