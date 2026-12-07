import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateReportJson, llm, validateLlmConfig } from '../services/llm';
import { interviewReportSchema, improvementPlanSchema } from '../schemas';

const report = {
    score: 83,
    summary: 'Explained tradeoffs clearly.',
    strengths: ['Communication'],
    improvements: ['Test coverage'],
    technicalAccuracy: 81,
    communicationSkills: 89,
    problemSolving: 79,
};

function reportResponse(value: unknown) {
    return Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] });
}

function configureSarvam() {
    vi.stubEnv('LLM_PROVIDER', undefined);
    vi.stubEnv('SARVAM_API_KEY', 'sarvam-test-key');
    vi.stubEnv('SARVAM_CHAT_MODEL', undefined);
    vi.stubEnv('SARVAM_REPORT_MODEL', undefined);
    vi.stubEnv('SARVAM_MAX_TOKENS', undefined);
}

function configureAzure() {
    vi.stubEnv('LLM_PROVIDER', 'azure-openai');
    vi.stubEnv('SARVAM_API_KEY', undefined);
    vi.stubEnv('AZURE_OPENAI_ENDPOINT', 'https://realprep.example/');
    vi.stubEnv('AZURE_OPENAI_API_KEY', 'azure-test-key');
    vi.stubEnv('AZURE_OPENAI_CHAT_DEPLOYMENT', 'interviewer');
    vi.stubEnv('AZURE_OPENAI_REPORT_DEPLOYMENT', 'reviewer');
}

function streamResponse(...frames: string[]) {
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({
        start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(frame));
            controller.close();
        },
    }));
}

async function collectTurn(signal?: AbortSignal) {
    const history = [{ role: 'model', parts: 'Please introduce yourself.' }];
    const deltas = [];
    for await (const delta of llm.generateInterviewResponseStream('Interview the candidate', history, 'Hi', signal)) {
        deltas.push(delta);
    }
    return deltas;
}

afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe('LLM provider selection', () => {
    it('defaults to Sarvam and preserves its request parameters', async () => {
        configureSarvam();
        vi.stubEnv('SARVAM_REPORT_MODEL', 'sarvam-test-report');
        vi.stubEnv('SARVAM_MAX_TOKENS', '5000');
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(reportResponse(report));
        vi.stubGlobal('fetch', fetchMock);

        await expect(generateReportJson('Evaluate the interview', interviewReportSchema)).resolves.toMatchObject(report);
        const [url, request] = fetchMock.mock.calls[0]!;
        expect(url).toBe('https://api.sarvam.ai/v1/chat/completions');
        expect(new Headers(request?.headers).get('authorization')).toBe('Bearer sarvam-test-key');
        expect(JSON.parse(String(request?.body))).toMatchObject({
            model: 'sarvam-test-report', max_tokens: 4096, temperature: 0.3, reasoning_effort: null,
        });
    });

    it.each([undefined, 'sarvam-30b', 'sarvam-m'])('uses supported Sarvam models with configuration %s', async (model) => {
        configureSarvam();
        vi.stubEnv('SARVAM_CHAT_MODEL', model);
        vi.stubEnv('SARVAM_REPORT_MODEL', model);
        vi.stubEnv('SARVAM_MAX_TOKENS', '-1');
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'Welcome!' } }] }))
            .mockResolvedValueOnce(streamResponse(
                'data: {"choices":[{"delta":{"content":"Tell me more."}}]}\n\ndata: [DONE]\n\n'
            ))
            .mockResolvedValueOnce(reportResponse(report));
        vi.stubGlobal('fetch', fetchMock);

        await expect(llm.generateInterviewResponse('Interview the candidate', [], 'I’m doing well.')).resolves.toBe('Welcome!');
        await expect(collectTurn()).resolves.toEqual(['Tell me more.']);
        await expect(generateReportJson('Evaluate the interview', interviewReportSchema)).resolves.toMatchObject(report);
        const requests = fetchMock.mock.calls.map(([, request]) => JSON.parse(String(request?.body)));
        expect(requests.map(({ model }) => model)).toEqual([
            'sarvam-105b-conversations', 'sarvam-105b-conversations', 'sarvam-105b',
        ]);
        expect(requests.map(({ max_tokens }) => max_tokens)).toEqual([4000, 2048, 4000]);
    });

    it.each([429, 503, 200])('recovers from a Sarvam stream failure before any text (HTTP %s)', async (status) => {
        configureSarvam();
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response('data: [DONE]\n\n', { status }))
            .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'Tell me more.' } }] }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(collectTurn()).resolves.toEqual(['Tell me more.']);
        const [[, streamed], [, fallback]] = fetchMock.mock.calls;
        const streamedBody = JSON.parse(String(streamed?.body));
        expect(streamedBody.stream).toBe(true);
        expect(JSON.parse(String(fallback?.body))).toMatchObject({
            stream: false, model: streamedBody.model, messages: streamedBody.messages,
        });
        expect(fallback?.signal).toBe(streamed?.signal);
    });

    it('reports a rejected Sarvam request without resending it', async () => {
        configureSarvam();
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 400 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(collectTurn()).rejects.toThrow('Sarvam stream 400');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('uses Azure deployments for reports and streamed turns', async () => {
        configureAzure();
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(reportResponse(report))
            .mockResolvedValueOnce(streamResponse(
                'data: {"choices":[]}\r\n\r\n',
                'data: {"choices":[{"delta":{"content":',
                '"Hello"}}]}\r\n\r\n',
                'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\n',
                'data: [DONE]\r\n\r\n'
            ))
            .mockResolvedValueOnce(reportResponse(report));
        vi.stubGlobal('fetch', fetchMock);

        expect(() => validateLlmConfig()).not.toThrow();
        await expect(generateReportJson('Evaluate the interview', interviewReportSchema)).resolves.toMatchObject(report);
        await expect(collectTurn()).resolves.toEqual(['Hello']);

        vi.stubEnv('AZURE_OPENAI_REPORT_DEPLOYMENT', undefined);
        await expect(generateReportJson('Evaluate the interview', interviewReportSchema)).resolves.toMatchObject(report);
        const expectedModels = ['reviewer', 'interviewer', 'interviewer'];
        for (const [index, [url, request]] of fetchMock.mock.calls.entries()) {
            expect(url).toBe('https://realprep.example/openai/v1/chat/completions');
            const headers = new Headers(request?.headers);
            expect(headers.get('api-key')).toBe('azure-test-key');
            expect(headers.has('authorization')).toBe(false);
            expect(request?.redirect).toBe('error');
            const body = JSON.parse(String(request?.body));
            expect(body).toMatchObject({
                model: expectedModels[index],
                stream: index === 1,
                max_completion_tokens: index === 1 ? 2048 : 4000,
            });
            expect(body).not.toHaveProperty('reasoning_effort');
        }
        const turn = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
        expect(turn.messages).toEqual([
            { role: 'system', content: 'Interview the candidate' },
            { role: 'assistant', content: 'Please introduce yourself.' },
            { role: 'user', content: 'Hi' },
        ]);
    });

    it('rejects a misconfigured Azure endpoint before sending interview data', async () => {
        configureAzure();
        vi.stubEnv('AZURE_OPENAI_ENDPOINT', 'https://realprep.example/openai/v1/');
        const fetchMock = vi.fn<typeof fetch>();
        vi.stubGlobal('fetch', fetchMock);

        expect(() => validateLlmConfig()).toThrow('AZURE_OPENAI_ENDPOINT must be an HTTPS resource endpoint');
        await expect(collectTurn()).rejects.toThrow('AZURE_OPENAI_ENDPOINT');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        ['length', '{"partial": true}'],
        ['content_filter', null],
        ['stop', '   '],
    ])('rejects unusable Azure text (%s) without retrying it', async (finish_reason, content) => {
        configureAzure();
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
            Response.json({ choices: [{ message: { content }, finish_reason }] })
        );
        vi.stubGlobal('fetch', fetchMock);

        await expect(llm.generateText('Evaluate the interview')).rejects.toThrow('incomplete or empty');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('falls back to the chat deployment when the report would break the report page', async () => {
        configureAzure();
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(reportResponse({ ...report, strengths: 'Communication' }))
            .mockResolvedValueOnce(reportResponse({ ...report, score: 82.7 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(generateReportJson('Evaluate the interview', interviewReportSchema))
            .resolves.toEqual({ ...report, questionAnalysis: [] });
        expect(fetchMock.mock.calls.map(([, request]) => JSON.parse(String(request?.body)).model))
            .toEqual(['reviewer', 'interviewer']);
    });

    it('uses the existing unavailable-plan path when both models return invalid data', async () => {
        configureAzure();
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(reportResponse(null))
            .mockResolvedValueOnce(reportResponse({ actionItems: [null] }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(generateReportJson('Generate an improvement plan', improvementPlanSchema))
            .rejects.toThrow('Neither report nor chat model returned valid report data');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n', 'ended before completion'],
        ['data: {"choices":[{"finish_reason":"content_filter"}]}\n\n', 'incomplete completion'],
        ['data: {"error":{"message":"private candidate text"}}\n\n', 'stream returned an error'],
    ])('reports Azure stream failure instead of completing the turn (%s)', async (events, error) => {
        configureAzure();
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(streamResponse(events));
        vi.stubGlobal('fetch', fetchMock);
        await expect(collectTurn()).rejects.toThrow(error);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('cancels the Azure stream when the downstream caller disconnects', async () => {
        configureAzure();
        const controller = new AbortController();
        vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => {
            const signal = init?.signal;
            return new Response(new ReadableStream({
                start(reader) {
                    signal?.addEventListener('abort', () => reader.error(signal.reason), { once: true });
                    controller.abort();
                },
            }));
        }));

        await expect(collectTurn(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });
});
