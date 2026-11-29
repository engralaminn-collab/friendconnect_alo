// AI Gateway — multi-provider abstraction for chat, summarization, translation, moderation.
//
// Supports these FREE / open-source providers (in priority order):
//
// 1. Ollama (self-hosted, 100% free, open-source)
//    Set OLLAMA_URL=http://localhost:11434
//    Models: llama3.2, qwen2.5, mistral, phi3, gemma2, etc.
//    Install: curl -fsSL https://ollama.com/install.sh | sh
//    Pull model: ollama pull llama3.2
//
// 2. LiteLLM proxy (BerriAI — self-hosted AI gateway, cost tracking, guardrails,
//    load balancing across 100+ providers; OpenAI-compatible)
//    Set LITELLM_URL (e.g. http://localhost:4000) + optional LITELLM_API_KEY / LITELLM_MODEL
//    Run it yourself with an open-source model backend to keep data on-prem.
//
// 3. z-ai-web-dev-sdk (Z.ai — already in package.json)
//    Set ZAI_API_KEY (free tier available)
//
// 4. OpenRouter (free models available)
//    Set OPENROUTER_API_KEY
//    Free models: meta-llama/llama-3.2-3b-instruct:free, etc.
//
// 5. Hugging Face Inference API (free tier)
//    Set HUGGINGFACE_API_KEY
//    Models: mistralai/Mistral-7B-Instruct, etc.
//
// 6. OpenAI-compatible API (any provider)
//    Set OPENAI_API_KEY + OPENAI_BASE_URL + AI_MODEL
//
// 7. No provider configured → throws AIProviderError; API routes report an unavailable/configuration error

type ChatMessage = { role: 'user' | 'assistant'; content: string }

import { guardrailsEnabled, inspectAIInput } from './jara-guardrails'
import {
  availableProviders,
  fallbackChain,
  primaryProviderId,
  routeRequest,
  type DataClass,
  type RouteDecision,
} from './ai-gateway'

export interface AIChatOptions {
  dataClass?: DataClass
  allowedProviderIds?: string[]
  preferredModel?: string
  /**
   * Cross-provider fallback is disabled by default so private messages never
   * silently fail over to another provider. Set `true` only when the caller
   * explicitly passes a bounded `allowedProviderIds` policy.
   */
  allowFallback?: boolean
}

export interface AIChatResult {
  content: string
  provider: string
  model: string
  localFirst: boolean
}

export class AIProviderError extends Error {
  readonly code = 'AI_PROVIDER_UNAVAILABLE'
  constructor(message: string) {
    super(message)
    this.name = 'AIProviderError'
  }
}

export class AIInputRejectedError extends Error {
  readonly code = 'AI_INPUT_REJECTED'
  readonly findings: string[]
  constructor(message: string, findings: string[]) {
    super(message)
    this.name = 'AIInputRejectedError'
    this.findings = findings
  }
}

const PROVIDER_TIMEOUT_MS = 45_000
function providerSignal(): AbortSignal {
  return AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
}

// ---------- Provider detection ----------

export function isAIConfigured(): boolean {
  return availableProviders().length > 0
}

export function getAIProvider(): string {
  return primaryProviderId()
}

export function getAvailableModels(): string[] {
  const provider = getAIProvider()
  switch (provider) {
    case "ollama":
      return ["llama3.2", "qwen2.5", "mistral", "phi3", "gemma2", "deepseek-r1"]
    case "litellm":
      return [process.env.LITELLM_MODEL || "gpt-4o-mini"]
    case "zai":
      return ["glm-4.6", "glm-4-flash"]
    case "openrouter":
      return [
        "meta-llama/llama-3.2-3b-instruct:free",
        "google/gemma-2-9b-it:free",
        "qwen/qwen-2.5-7b-instruct:free",
        "mistralai/mistral-7b-instruct:free",
      ]
    case "huggingface":
      return ["mistralai/Mistral-7B-Instruct", "meta-llama/Llama-3.2-3B-Instruct"]
    case "openai-compatible":
      return [process.env.AI_MODEL || "gpt-4o-mini"]
    default:
      return []
  }
}

// ---------- Ollama (self-hosted, free, open-source) ----------

async function ollamaChat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
  const url = process.env.OLLAMA_URL || "http://localhost:11434"
  const model = process.env.OLLAMA_MODEL || "llama3.2"
  const fullMessages = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages

  const res = await fetch(`${url}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: providerSignal(),
    body: JSON.stringify({ model, messages: fullMessages, stream: false }),
  })
  if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`)
  const data = await res.json()
  return data.message?.content || ""
}

// ---------- z-ai-web-dev-sdk ----------

let _zai: any = null
async function getZAI() {
  if (_zai) return _zai
  try {
    const ZAI = (await import("z-ai-web-dev-sdk")).default
    _zai = await ZAI.create()
    return _zai
  } catch {
    return null
  }
}

async function zaiChat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
  const zai = await getZAI()
  if (!zai) throw new Error("z-ai-web-dev-sdk not available")
  const fullMessages = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages
  const completion = await zai.chat.completions.create({
    messages: fullMessages as any,
    temperature: 0.7,
    max_tokens: 1000,
  })
  return completion.choices[0]?.message?.content || ""
}

// ---------- LiteLLM proxy (BerriAI — OpenAI-compatible self-hosted gateway) ----------

async function litellmChat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
  const baseUrl = (process.env.LITELLM_URL || "").trim().replace(/\/+$/, "")
  if (!baseUrl) throw new Error("LITELLM_URL is not set")
  const apiKey = (process.env.LITELLM_API_KEY || "").trim()
  const model = process.env.LITELLM_MODEL || "gpt-4o-mini"
  const fullMessages = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages

  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    signal: providerSignal(),
    body: JSON.stringify({ model, messages: fullMessages, max_tokens: 1000 }),
  })
  if (!res.ok) throw new Error(`LiteLLM HTTP ${res.status}`)
  const data = await res.json()
  return data.choices?.[0]?.message?.content || ""
}

// ---------- OpenRouter (free models) ----------

async function openRouterChat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY
  const model = process.env.OPENROUTER_MODEL || "meta-llama/llama-3.2-3b-instruct:free"
  const fullMessages = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
      "X-Title": "FriendConnect",
    },
    signal: providerSignal(),
    body: JSON.stringify({ model, messages: fullMessages, max_tokens: 1000 }),
  })
  if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`)
  const data = await res.json()
  return data.choices?.[0]?.message?.content || ""
}

// ---------- Hugging Face Inference API ----------

async function huggingfaceChat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
  const apiKey = process.env.HUGGINGFACE_API_KEY
  const model = process.env.HF_MODEL || "mistralai/Mistral-7B-Instruct"
  const prompt = (systemPrompt ? systemPrompt + "\n\n" : "") +
    messages.map(m => `${m.role}: ${m.content}`).join("\n") + "\nassistant:"

  const res = await fetch(`https://api-inference.huggingface.co/models/${model}`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    signal: providerSignal(),
    body: JSON.stringify({ inputs: prompt, parameters: { max_new_tokens: 500, temperature: 0.7 } }),
  })
  if (!res.ok) throw new Error(`HuggingFace HTTP ${res.status}`)
  const data = await res.json()
  if (Array.isArray(data) && data[0]?.generated_text) {
    return data[0].generated_text.split("assistant:").pop()?.trim() || ""
  }
  return data.generated_text || ""
}

// ---------- OpenAI-compatible HTTP adapter ----------

async function openaiCompatibleChat(messages: ChatMessage[], systemPrompt?: string): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY || process.env.AI_API_KEY
  const baseUrl = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1"
  const model = process.env.AI_MODEL || "gpt-4o-mini"
  const fullMessages = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
    signal: providerSignal(),
    body: JSON.stringify({ model, messages: fullMessages, max_tokens: 1000 }),
  })
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`)
  const data = await res.json()
  return data.choices?.[0]?.message?.content || ""
}

// ---------- Main chat function: routed through governed ai-gateway ----------

async function dispatchToProvider(
  providerId: string,
  messages: ChatMessage[],
  systemPrompt?: string,
): Promise<string> {
  switch (providerId) {
    case 'ollama':
      return ollamaChat(messages, systemPrompt)
    case 'litellm':
      return litellmChat(messages, systemPrompt)
    case 'zai':
      return zaiChat(messages, systemPrompt)
    case 'openrouter':
      return openRouterChat(messages, systemPrompt)
    case 'huggingface':
      return huggingfaceChat(messages, systemPrompt)
    case 'openai-compatible':
      return openaiCompatibleChat(messages, systemPrompt)
    default:
      throw new AIProviderError('No compatible AI provider is configured.')
  }
}

export async function aiChatWithMetadata(
  messages: ChatMessage[],
  systemPrompt?: string,
  options: AIChatOptions = {},
): Promise<AIChatResult> {
  const configuredIds = availableProviders().map((p) => p.id)
  if (configuredIds.length === 0) {
    throw new AIProviderError('No AI provider is configured.')
  }

  // LiteLLM-style input guardrails: secrets must never reach a provider.
  if (guardrailsEnabled()) {
    const transcript = [
      ...(systemPrompt ? [systemPrompt] : []),
      ...messages.map((m) => m.content),
    ].join('\n')
    const verdict = inspectAIInput(transcript)
    if (!verdict.allowed) {
      const blocked = verdict.findings.filter((f) => f.blocking).map((f) => f.detail)
      throw new AIInputRejectedError(
        'Your message appears to contain a credential or secret. It was not sent to any AI provider. Remove the secret and try again.',
        blocked,
      )
    }
  }

  const allowedProviderIds = options.allowedProviderIds ?? configuredIds
  const dataClass: DataClass = options.dataClass ?? 'private'
  const routeReq = {
    capability: 'text' as const,
    allowedProviderIds,
    dataClass,
    preferredModel: options.preferredModel,
  }
  const primary = routeRequest(routeReq)
  if (!primary) {
    throw new AIProviderError(
      'No authorized AI provider is available for this content class (private content requires a local endpoint or explicit AI_ALLOW_EXTERNAL_PRIVATE_CONTENT=true).',
    )
  }

  const attempts: RouteDecision[] = options.allowFallback
    ? [primary, ...fallbackChain(routeReq, primary.provider.id)]
    : [primary]

  for (const decision of attempts) {
    try {
      const result = await dispatchToProvider(decision.provider.id, messages, systemPrompt)
      if (!result.trim()) throw new Error('empty_completion')
      return {
        content: result,
        provider: decision.provider.id,
        model: decision.model,
        localFirst: decision.localFirst,
      }
    } catch {
      console.warn(
        `[AI] ${decision.provider.id} completion failed (localFirst=${decision.localFirst}, allowFallback=${Boolean(options.allowFallback)})`,
      )
    }
  }

  throw new AIProviderError('The configured AI provider did not complete the request.')
}

export async function aiChat(
  messages: ChatMessage[],
  systemPrompt?: string,
  options?: AIChatOptions,
): Promise<string> {
  const result = await aiChatWithMetadata(messages, systemPrompt, options)
  return result.content
}

// ---------- Multimodal Vision (consented live camera frame analysis) ----------

const MAX_VISION_BYTES = 2 * 1024 * 1024 // 2 MB
const VISION_DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/

export function validateVisionImageDataUrl(input: unknown): {
  ok: true
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp'
  base64: string
  dataUrl: string
  bytes: number
} | { ok: false; error: string } {
  if (typeof input !== 'string' || !input.trim()) {
    return { ok: false, error: 'Missing image data URL' }
  }
  const trimmed = input.trim()
  const match = trimmed.match(VISION_DATA_URL_RE)
  if (!match) {
    return { ok: false, error: 'Only inline JPEG, PNG, or WEBP data URLs are allowed' }
  }
  const mimeType = match[1] as 'image/jpeg' | 'image/png' | 'image/webp'
  const base64 = match[2].replace(/\s+/g, '')
  const bytes = Math.floor((base64.length * 3) / 4)
  if (bytes <= 0 || bytes > MAX_VISION_BYTES) {
    return { ok: false, error: `Image exceeds max size of ${MAX_VISION_BYTES} bytes` }
  }
  return { ok: true, mimeType, base64, dataUrl: `data:${mimeType};base64,${base64}`, bytes }
}

export function getVisionCapability(): { configured: boolean; provider: string | null; model: string | null } {
  if (process.env.OLLAMA_URL && process.env.OLLAMA_VISION_MODEL) {
    return { configured: true, provider: 'ollama', model: process.env.OLLAMA_VISION_MODEL }
  }
  if (process.env.LITELLM_URL) {
    return {
      configured: true,
      provider: 'litellm',
      model: process.env.LITELLM_VISION_MODEL || process.env.LITELLM_MODEL || 'gpt-4o-mini',
    }
  }
  if (process.env.OPENAI_API_KEY || process.env.AI_API_KEY) {
    return {
      configured: true,
      provider: 'openai-compatible',
      model: process.env.AI_VISION_MODEL || process.env.AI_MODEL || 'gpt-4o-mini',
    }
  }
  if (process.env.OPENROUTER_API_KEY) {
    return {
      configured: true,
      provider: 'openrouter',
      model: process.env.OPENROUTER_VISION_MODEL || 'meta-llama/llama-3.2-11b-vision-instruct:free',
    }
  }
  return { configured: false, provider: null, model: null }
}

export async function aiVisionChat(
  messages: ChatMessage[],
  imageDataUrl: string,
  systemPrompt?: string,
): Promise<{ content: string; provider: string; model: string; usedVision: boolean }> {
  const validated = validateVisionImageDataUrl(imageDataUrl)
  if (!validated.ok) {
    throw new AIProviderError(validated.error)
  }

  if (guardrailsEnabled()) {
    const transcript = [
      ...(systemPrompt ? [systemPrompt] : []),
      ...messages.map((m) => m.content),
    ].join('\n')
    const verdict = inspectAIInput(transcript)
    if (!verdict.allowed) {
      const blocked = verdict.findings.filter((f) => f.blocking).map((f) => f.detail)
      throw new AIInputRejectedError(
        'Your message appears to contain a credential or secret. It was not sent to any AI provider.',
        blocked,
      )
    }
  }

  const cap = getVisionCapability()
  if (!cap.configured || !cap.provider || !cap.model) {
    throw new AIProviderError('No vision-capable model is configured.')
  }

  const allowExternalPrivate = process.env.AI_ALLOW_EXTERNAL_PRIVATE_CONTENT === 'true'
  if (cap.provider !== 'ollama' && cap.provider !== 'litellm' && !allowExternalPrivate) {
    throw new AIProviderError(
      'External camera frame analysis requires AI_ALLOW_EXTERNAL_PRIVATE_CONTENT=true or a local OLLAMA_VISION_MODEL.',
    )
  }

  const lastIdx = messages.length - 1

  if (cap.provider === 'ollama') {
    const url = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/+$/, '')
    const fullMessages = [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      ...messages.map((m, i) =>
        i === lastIdx && m.role === 'user'
          ? { role: m.role, content: m.content, images: [validated.base64] }
          : { role: m.role, content: m.content },
      ),
    ]
    const res = await fetch(`${url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: providerSignal(),
      body: JSON.stringify({ model: cap.model, messages: fullMessages, stream: false }),
    })
    if (!res.ok) throw new AIProviderError(`Ollama vision HTTP ${res.status}`)
    const data = await res.json()
    const content = String(data.message?.content || '').trim()
    if (!content) throw new AIProviderError('Empty vision completion')
    return { content, provider: 'ollama', model: cap.model, usedVision: true }
  }

  // OpenAI-compatible / LiteLLM / OpenRouter multimodal chat completions
  let endpoint = ''
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (cap.provider === 'litellm') {
    endpoint = `${(process.env.LITELLM_URL || '').replace(/\/+$/, '')}/v1/chat/completions`
    if (process.env.LITELLM_API_KEY) headers.Authorization = `Bearer ${process.env.LITELLM_API_KEY}`
  } else if (cap.provider === 'openrouter') {
    endpoint = 'https://openrouter.ai/api/v1/chat/completions'
    headers.Authorization = `Bearer ${process.env.OPENROUTER_API_KEY}`
  } else {
    const base = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '')
    endpoint = `${base}/chat/completions`
    headers.Authorization = `Bearer ${process.env.OPENAI_API_KEY || process.env.AI_API_KEY}`
  }

  const fullMessages = [
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    ...messages.map((m, i) =>
      i === lastIdx && m.role === 'user'
        ? {
            role: 'user',
            content: [
              { type: 'text', text: m.content },
              { type: 'image_url', image_url: { url: validated.dataUrl } },
            ],
          }
        : { role: m.role, content: m.content },
    ),
  ]

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal: providerSignal(),
    body: JSON.stringify({ model: cap.model, messages: fullMessages, max_tokens: 500 }),
  })
  if (!res.ok) throw new AIProviderError(`${cap.provider} vision HTTP ${res.status}`)
  const data = await res.json()
  const content = String(data.choices?.[0]?.message?.content || '').trim()
  if (!content) throw new AIProviderError('Empty vision completion')
  return { content, provider: cap.provider, model: cap.model, usedVision: true }
}

// ---------- High-level AI functions ----------

export async function aiSummarize(messages: { sender: string; content: string }[]): Promise<string> {
  const conversationText = messages.map(m => `${m.sender}: ${m.content}`).join("\n")
  return aiChat(
    [{ role: "user", content: `Summarize this conversation in 2-3 sentences:\n\n${conversationText}` }],
    "You are a helpful assistant that summarizes chat conversations concisely."
  )
}

export async function aiTranslate(text: string, targetLang: string): Promise<string> {
  return aiChat(
    [{ role: "user", content: `Translate to ${targetLang}: "${text}"` }],
    "You are a translator. Return only the translated text, no explanation."
  )
}

export async function aiModerate(text: string): Promise<{ flagged: boolean; reason?: string; parseError?: boolean }> {
  const result = await aiChat(
    [{ role: "user", content: `Analyze this message for spam, abuse, harassment, or inappropriate content. Reply JSON: {"flagged": true/false, "reason": "short reason or null"}\n\nMessage: "${text}"` }],
    "You are a content moderation AI. Respond only with valid JSON."
  )
  try {
    const parsed = JSON.parse(result.trim().replace(/^```json?\n?/, "").replace(/```$/, ""))
    if (typeof parsed?.flagged !== "boolean") {
      return { flagged: false, parseError: true, reason: "Moderation model returned unexpected JSON structure" }
    }
    return { flagged: parsed.flagged, reason: parsed.reason || undefined }
  } catch {
    return { flagged: false, parseError: true, reason: "Moderation model returned non-JSON output" }
  }
}

// ---------- AI provider status (for /api/ai/status) ----------

export function getAIStatus() {
  return {
    configured: isAIConfigured(),
    provider: getAIProvider(),
    models: getAvailableModels(),
    providers: {
      ollama: {
        available: !!process.env.OLLAMA_URL,
        url: process.env.OLLAMA_URL || null,
        model: process.env.OLLAMA_MODEL || "llama3.2",
        free: true,
        openSource: true,
        selfHosted: true,
      },
      litellm: {
        available: !!process.env.LITELLM_URL,
        url: process.env.LITELLM_URL || null,
        model: process.env.LITELLM_MODEL || null,
        gateway: true,
        openSource: true,
        selfHosted: true,
      },
      zai: {
        available: !!process.env.ZAI_API_KEY,
        free: true,
        openSource: false,
      },
      openrouter: {
        available: !!process.env.OPENROUTER_API_KEY,
        free: true,
        freeModels: [
          "meta-llama/llama-3.2-3b-instruct:free",
          "google/gemma-2-9b-it:free",
          "qwen/qwen-2.5-7b-instruct:free",
        ],
      },
      huggingface: {
        available: !!process.env.HUGGINGFACE_API_KEY,
        free: true,
        freeTier: "1000 requests/day",
      },
      openai: {
        available: !!process.env.OPENAI_API_KEY || !!process.env.AI_API_KEY,
        free: false,
      },
    },
    guardrails: { enabled: guardrailsEnabled(), blocksSecretFindings: true },
  }
}
