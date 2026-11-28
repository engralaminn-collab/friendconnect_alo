# AI Gateway

## Endpoints
- `POST /api/ai/chat` — AI chat assistant (rate limited: 20/min/user)
- `POST /api/ai/summarize` — Summarize last 50 messages in a conversation
- `POST /api/ai/translate` — Translate text to any language
- `POST /api/ai/moderate` — Content moderation (spam/abuse detection)

## Configuration
Set ONE of these in .env:
- `ZAI_API_KEY` — uses z-ai-web-dev-sdk (already installed)
- `OPENAI_API_KEY` — uses OpenAI-compatible API
- `AI_API_KEY` + `AI_MODEL` + `OPENAI_BASE_URL` — custom provider

## Components
- `src/components/jara/JaraChat.tsx` — active Jara AI conversation view (legacy unmounted `src/components/fc/ai/AIPanel.tsx` removed in PR #27 `5220d57`)

## Security & Locality Policy
- All endpoints require authentication and per-user rate limiting
- `src/lib/ai.ts` routes through `src/lib/ai-gateway.ts` with local-first preference and destination-validated private-data locality (external cloud endpoints refuse private content unless `AI_ALLOW_EXTERNAL_PRIVATE_CONTENT=true`)
- Cross-provider fallback is opt-in only (`allowFallback: true`) across explicitly allowed providers
- AI outputs treated as untrusted; no automatic action without user approval
