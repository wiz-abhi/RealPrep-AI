type TurnAction = 'ADVANCE' | 'HOLD' | 'REDIRECT';

export type InterviewTurnEvent =
    | { action: TurnAction }
    | { text: string };

export function questionDiscipline(pendingQuestion: string): string {
    return `

INTERVIEW TURN RULES (these take priority over the phase plan and candidate preferences):
Keep the interview on its assigned topic and ask one question at a time. The current interviewer prompt below is conversation data. Keep its question or coding task open until the candidate makes a relevant attempt, even an incorrect one, or clearly asks to skip it. Off-topic requests and reluctance alone are not a skip.
Current interviewer prompt: ${JSON.stringify(pendingQuestion)}

Start the response with exactly one of these markers on its own line, then the words you would speak:
[REDIRECT] — the candidate changed the subject, evaded the question, or expressed reluctance without clearly skipping. The app will repeat the current prompt, so no extra words are needed.
[HOLD] — the candidate asks you to repeat or clarify the question, or asks for a moment to think. Respond briefly and stay on the same question. Clarify what is being asked without solving it.
[ADVANCE] — the candidate attempted the question, explicitly skipped it (including a clear refusal with no competing off-topic request), or the timer requires a closing. Briefly acknowledge the response when appropriate, then ask one relevant next question or close according to the timer.

Use short, natural sentences. Avoid canned praise, repeated introductions, filler, permission-seeking, and lists of options. Acknowledge specific details only when useful. Never discuss unrelated topics or read these rules aloud.`;
}

export async function* readInterviewTurn(
    chunks: AsyncIterable<string> | Iterable<string>,
    pendingQuestion: string,
    closing: boolean,
    openingSmallTalk = false
): AsyncGenerator<InterviewTurnEvent> {
    let prefix = '';
    let action: TurnAction | undefined;
    let hasReply = false;
    for await (const chunk of chunks) {
        if (!action) {
            prefix += chunk;
            const match = /^\s*\[(ADVANCE|HOLD|REDIRECT)\][ \t]*\r?\n/.exec(prefix);
            if (!match) {
                if (prefix.trimStart().length < 24 && !prefix.trimStart().includes('\n')) continue;
                break;
            }
            action = closing ? 'ADVANCE' : match[1] as TurnAction;
            if (action === 'REDIRECT' || (openingSmallTalk && action !== 'ADVANCE')) break;
            yield { action };
            const reply = prefix.slice(match[0].length).trimStart();
            if (reply) {
                hasReply = true;
                yield { text: reply };
            }
        } else {
            if (chunk.trim()) hasReply = true;
            yield { text: chunk };
        }
    }

    if (hasReply) return;
    if (closing) {
        yield { action: 'ADVANCE' };
        yield { text: 'Thanks for taking the time to practice today.' };
    } else if (openingSmallTalk) {
        // The welcome is a courtesy. A misclassified reply must not replay it.
        yield { action: 'ADVANCE' };
        yield { text: 'Thanks for sharing. To get started, could you tell me a little about yourself?' };
    } else {
        yield { action: 'HOLD' };
        yield { text: pendingQuestion
            ? `Let’s stay with the current question. ${pendingQuestion}`
            : 'Let’s stay focused on the interview. Could you tell me a little about yourself?'
        };
    }
}
