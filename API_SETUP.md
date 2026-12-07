# API Configuration Guide

RealPrep AI (v2.0) defaults to **Sarvam AI** for the LLM and speech.
**Azure OpenAI** and **Azure Speech** are independently configurable. Payments (optional) use
**Razorpay**, and password-reset emails use
any SMTP server.

---

## 1. LLM providers

### Sarvam AI (default)

The Sarvam API key is required when either the LLM or speech provider uses Sarvam.

**Setup**
1. Get a key from the [Sarvam dashboard](https://dashboard.sarvam.ai).
2. Add to `server/.env`:
   ```
   SARVAM_API_KEY=sk_your_key_here
   # optional overrides:
   SARVAM_CHAT_MODEL=sarvam-105b-conversations
   SARVAM_REPORT_MODEL=sarvam-105b
   SARVAM_MAX_TOKENS=4000           # starter tier caps at 4096
   ```

> The Sarvam key stays **server-side only** — the client never sees it. With the
> default `sarvam` speech provider, no client-side speech key is needed.

Existing `sarvam-30b` or `sarvam-m` settings use the supported defaults shown above.
See the [Sarvam V1 chat reference](https://docs.sarvam.ai/api-reference/chat/chat-completions-v1).

### Azure OpenAI

In `server/.env`, set:

```env
LLM_PROVIDER=azure-openai
AZURE_OPENAI_ENDPOINT=https://your-resource.openai.azure.com
AZURE_OPENAI_API_KEY=your_resource_key
AZURE_OPENAI_CHAT_DEPLOYMENT=your_chat_deployment
# AZURE_OPENAI_REPORT_DEPLOYMENT=your_report_deployment
```

Use the resource's base HTTPS endpoint and the deployment name shown in Azure.
Use a deployment that supports system messages and streaming in the Azure
OpenAI v1 Chat Completions API. A low-latency chat model is a good fit for live
interviews. You can use a separate deployment for reports and improvement
plans, which otherwise use the chat deployment. Azure OpenAI requests have a
60-second deadline.
Restart the server after editing the configuration. Set `LLM_PROVIDER=sarvam`
to switch back. The LLM setting is independent of the speech setting.

---

## 2. Azure Speech  (optional — alternative voice provider)

Only needed if you switch the speech provider to `azure` (Settings → Speech
Provider, or `VITE_DEFAULT_SPEECH_PROVIDER=azure`). Otherwise Sarvam handles STT/TTS.

```
# client/.env
VITE_AZURE_SPEECH_KEY=your_azure_key
VITE_AZURE_SPEECH_REGION=eastus
```

---

## 3. Razorpay  (optional — payments)

Only needed if you want the credit-purchase flow.

```
# server/.env
RAZORPAY_KEY_ID=your_key_id
RAZORPAY_KEY_SECRET=your_key_secret
```

---

## 4. SMTP  (optional — password-reset emails)

If unset, reset links are printed to the **server console** so the flow is still
testable in development.

```
# server/.env
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=your_user
SMTP_PASS=your_pass
SMTP_FROM="RealPrep AI <no-reply@realprep.ai>"
```

---

## Minimal `.env` to get running

**`server/.env`**
```env
DATABASE_URL="postgresql://user:pass@host:5432/db?sslmode=require"
JWT_SECRET="a-long-random-string"
SARVAM_API_KEY="sk_your_key_here"
PORT=3000
```

**`client/.env`**
```env
VITE_DEFAULT_SPEECH_PROVIDER="sarvam"
```

That's enough for a full voice interview.

---

## Troubleshooting

- **`max_tokens exceeds ... 4096`** — lower `SARVAM_MAX_TOKENS` (starter tier caps at 4096).
- **`Sarvam API 400`** — check that the chat and report models use the V1 model IDs shown above.
- **VAD / streaming voice won't load** — clear a stale service worker (DevTools → Application → Service Workers) and hard-refresh.
- **Neon `P1001` / can't reach DB** — add `?pgbouncer=true&connect_timeout=15` to `DATABASE_URL` (serverless cold starts).
