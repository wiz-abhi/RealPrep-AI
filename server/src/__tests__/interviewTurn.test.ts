import { describe, expect, it } from 'vitest';
import { questionDiscipline, readInterviewTurn } from '../services/interviewTurn';

const question = 'How would you detect a cycle in an undirected graph?';

async function read(chunks: string[], currentQuestion = question, closing = false) {
    let action;
    let text = '';
    for await (const event of readInterviewTurn(chunks, currentQuestion, closing)) {
        if ('action' in event) action = event.action;
        else text += event.text;
    }
    return { action, text };
}

describe('Interview question progression', () => {
    it('repeats the original question and discards any off-topic reply', async () => {
        const first = await read(['[RED', 'IRECT]\r\nLet’s talk about Dehradun.']);
        const second = await read(['[REDIRECT]\nHere is a different coding problem.']);
        expect(first).toEqual({ action: 'HOLD', text: `Let’s stay with the current question. ${question}` });
        expect(second).toEqual(first);
    });

    it('keeps clarifications on the current turn and strips the control marker', async () => {
        expect(await read(['[HOLD]\n', 'Assume the graph is undirected.'])).toEqual({
            action: 'HOLD', text: 'Assume the graph is undirected.',
        });
    });

    it('streams the next question after an answer or skip', async () => {
        expect(await read(['[AD', 'VANCE]\nLet’s try', ' another question.'])).toEqual({
            action: 'ADVANCE', text: 'Let’s try another question.',
        });
        expect(questionDiscipline(question)).toContain('even an incorrect one');
        expect(questionDiscipline(question)).toContain('explicitly skipped it');
    });

    it('keeps the question when the model omits the marker and honors the closing timer', async () => {
        expect(await read(['Let’s talk about something else.'])).toMatchObject({ action: 'HOLD' });
        expect(await read(['[REDIRECT]\n'], question, true)).toEqual({
            action: 'ADVANCE', text: 'Thanks for taking the time to practice today.',
        });
    });
});
