import { EventEmitter } from 'node:events';
import type { Server } from 'socket.io';
import type WebSocket from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { registerTtsStream } from '../services/ttsStream';

const { upstreamSockets } = vi.hoisted(() => ({ upstreamSockets: [] as WebSocket[] }));

vi.mock('ws', async (importOriginal) => {
    const { default: RealWebSocket } = await importOriginal<typeof import('ws')>();
    const { Socket } = await import('node:net');

    return {
        default: class extends RealWebSocket {
            constructor(url: string, options: WebSocket.ClientOptions) {
                // Hold the connection in CONNECTING without making a network request.
                super(url, {
                    ...options,
                    createConnection: () => {
                        const socket = new Socket();
                        socket.connecting = true;
                        return socket;
                    },
                });
                upstreamSockets.push(this);
            }
        },
    };
});

function createRelay() {
    vi.stubEnv('SARVAM_API_KEY', 'sarvam-test-key');
    const io = Object.assign(new EventEmitter(), { use: vi.fn() });
    const socket = new EventEmitter();
    registerTtsStream(io as unknown as Server);
    io.emit('connection', socket);
    return socket;
}

function waitForClose(ws: WebSocket) {
    // events.once would add an error handler and mask the teardown regression.
    return new Promise<void>((resolve) => ws.once('close', () => resolve()));
}

afterEach(() => {
    upstreamSockets.length = 0;
    vi.unstubAllEnvs();
});

it('can cancel a connecting TTS socket and warm up its replacement', async () => {
    const socket = createRelay();
    const reportError = vi.fn();
    socket.on('tts:error', reportError);
    socket.emit('tts:open');
    const closed = waitForClose(upstreamSockets[0]!);

    socket.emit('tts:cancel');
    await closed;

    expect(upstreamSockets).toHaveLength(2);
    expect(reportError).not.toHaveBeenCalled();

    const replacementClosed = waitForClose(upstreamSockets[1]!);
    socket.emit('disconnect');
    await replacementClosed;
    expect(reportError).not.toHaveBeenCalled();
});

it('can stop a connecting STT socket and notify the client once', async () => {
    const socket = createRelay();
    const reportError = vi.fn();
    const reportClosed = vi.fn();
    socket.on('stt:error', reportError);
    socket.on('stt:closed', reportClosed);
    socket.emit('stt:start');
    const closed = waitForClose(upstreamSockets[0]!);

    socket.emit('stt:stop');
    await closed;

    expect(reportClosed).toHaveBeenCalledTimes(1);
    expect(reportError).not.toHaveBeenCalled();
});
