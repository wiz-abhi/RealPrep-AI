# Voice coaching in RealPrep AI

Voice coaching is an opt-in feature for English mock interviews. It measures how an answer was delivered, not what the candidate feels or whether they are suitable for a job. The interviewer does not receive voice-coaching metrics. It continues to use the existing interview prompts, timers, turn-taking, transcript, and scoring.

## Data path and privacy

- Use a spare copy of the audio frames from the existing Sarvam streaming microphone path; do not create a second microphone stream. The usual speech-to-text route is unchanged. The additional coaching work stays in the browser and does not upload recordings.
- Run analysis off the main thread. Bound work in flight and discard optional analysis work if it cannot keep up. Unobserved audio must not be counted as silence. Only trust metrics based on enough usable audio and show limited coverage rather than filling gaps.
- Associate measurements with an accepted spoken answer using its unique turn ID. Send authenticated, session-scoped numeric summaries to the report endpoint. Raw audio is not stored in the database, browser storage, logs, or files. The candidate can delete coaching feedback without deleting the interview report.
- The feature does not add a new model host, Hugging Face Space, paid API, or GPU dependency. Unsupported providers, a missing worker, or unavailable measurements must not prevent an interview or its normal report.

## Reading the report

Speaking rate uses transcript words and observed timing; it is not a universal fluency score. Filler counts include only fillers retained by the transcription provider. Mic gain and noise affect acoustic energy, so compare levels within an interview, not between people. Pitch variation is not a measure of confidence. The live indicator, when available, uses observable delivery only and is visible to the candidate, never the interviewer.

## Release checklist

1. Apply `server/prisma/add-voice-coaching.sql` in staging before deploying the server from this branch, then regenerate the Prisma client (`cd server && npx prisma generate`). Keep `VITE_VOICE_COACHING=off` until the new server is available. Set `VITE_VOICE_COACHING=on` when building the staging frontend, then exercise opt-out, opt-in, session close, deletion, and older sessions.
2. Run both client and server checks. Replay the same mock interviews with coaching off and on; compare time from end of speech to first audible reply, dropped audio, browser CPU, and memory. Include low-end devices, weak networks, and Indian English accents. Validate against actual speech-provider configurations before broad rollout.
3. Verify consent, user ownership, turn ownership, zero added recording uploads, revocation, and unavailable/partial coverage. Disable coaching if it measurably affects the live interview or those checks fail.

Recordings and emotion classification are intentionally out of scope. Do not use these metrics for hiring, psychological profiling, or automatic scoring.

## Verification commands

```sh
(cd server && npm ci && npx prisma generate && npm run typecheck && npm test && node --import tsx --test ../client/tests/voice*.test.mjs)
(cd client && npm ci && VITE_VOICE_COACHING=on npm run build)
python -m pip install 'playwright>=1.48'
python -m playwright install chromium
python qa/voice_smoke.py --dist client/dist
python qa/voice_report.py --dist client/dist
```

The Chromium tests intercept providers and use synthetic media. They validate the app flow and privacy boundaries, not real-provider latency or real-microphone accuracy. When closing an interview without a report, the server revokes coaching immediately and then removes metrics in the background. If that cleanup is interrupted, numeric rows can remain inaccessible until explicit deletion or history/account deletion. Raw audio is never saved by this feature.
