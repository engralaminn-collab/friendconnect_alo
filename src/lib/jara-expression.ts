/**
 * Deterministic emotion inference + gaze drift for the JARA digital human.
 *
 * Keyword-based, bilingual (Bangla + English), intensity-scaled, and honest
 * about what it is: a transparent heuristic that produces *plausible* facial
 * expression offsets, not a claim of understanding feelings. No network, no
 * model weights, no fabricated "emotion detection" claims.
 */

export type JaraEmotion = 'neutral' | 'happy' | 'sad' | 'angry' | 'surprised' | 'concerned' | 'thinking'

export interface EmotionInference {
  emotion: JaraEmotion
  /** 0..1 — scaled by strong words / exclamation emphasis. */
  intensity: number
}

interface EmotionLexiconEntry {
  emotion: JaraEmotion
  patterns: RegExp[]
  weight: number
}

const LEXICON: EmotionLexiconEntry[] = [
  { emotion: 'happy', weight: 1.0, patterns: [/\b(great|awesome|excellent|wonderful|love it|amazing|congrat|good job|nice|perfect|happy|glad|fantastic|superb)\b/i, /ভালো|চমৎকার|দারুণ|অসাধারণ|শুভ|অভিনন্দন|খুশি|ধন্যবাদ|সুন্দর/u] },
  { emotion: 'sad', weight: 1.0, patterns: [/\b(sorry|sad|unfortunate|unfortunately|miss|regret|grief|apologi[sz]e|condolence)\b/i, /দুঃখিত|দুঃখ|দুঃখিতকর|শোক|ক্ষমা চাই|আফসোস/u] },
  { emotion: 'angry', weight: 1.1, patterns: [/\b(angry|furious|outrageous|unacceptable|ridiculous|damn|terrible|awful|hate|annoyed|frustrated)\b/i, /রাগ|ক্ষিপ্ত|অসহ্য|জঘন্য|বিরক্ত|খারাপ হয়েছে/u] },
  { emotion: 'surprised', weight: 1.0, patterns: [/\b(wow|whoa|amazing|surprising|unexpected|really\?|no way|unbelievable|incredible|oh!)\b/i, /আশ্চর্য|সত্যি\?|তাই নাকি|বাহ|সত্যি বলতে/u] },
  { emotion: 'concerned', weight: 1.0, patterns: [/\b(careful|warning|risk|danger|concern|worry|worried|problem|issue|failing|error|broken|security|vulnerab)\b/i, /সাবধান|ঝুঁকি|বিপদ|সমস্যা|ত্রুটি|চিন্তা|নিরাপদ|ঝুঁকিপূর্ণ/u] },
  { emotion: 'thinking', weight: 0.8, patterns: [/\b(hmm|let me think|consider|perhaps|maybe|analyze|thinking|calculate|determine|evaluate)\b/i, /ভাবছি|বিবেচনা|বিশ্লেষণ|সম্ভবত|হিসাব/u] },
]

/** Infer an emotion from a short assistant text (reply) or user utterance. Deterministic. */
export function inferEmotion(text: string): EmotionInference {
  const t = String(text || '').trim()
  if (!t) return { emotion: 'neutral', intensity: 0 }
  let best: EmotionInference = { emotion: 'neutral', intensity: 0 }
  let bestScore = 0
  for (const entry of LEXICON) {
    let score = 0
    for (const re of entry.patterns) {
      const matches = t.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'))
      if (matches) score += matches.length * entry.weight
    }
    if (score > bestScore) {
      bestScore = score
      best = { emotion: entry.emotion, intensity: Math.min(1, 0.45 + 0.2 * bestScore) }
    }
  }
  // Exclamation/question emphasis bumps intensity a little.
  const emphasis = (t.match(/[!?।]{1,}/g) || []).reduce((acc, m) => acc + m.length, 0)
  if (best.emotion !== 'neutral') {
    best.intensity = Math.min(1, best.intensity + Math.min(0.25, emphasis * 0.06))
  }
  return best
}

export interface ExpressionWeights {
  browInnerUp: number
  browDown_L: number
  browDown_R: number
  eyeSquint_L: number
  eyeSquint_R: number
  mouthSmileBoost_L: number
  mouthSmileBoost_R: number
  mouthFrown_L: number
  mouthFrown_R: number
  mouthPress_L: number
  mouthPress_R: number
  cheekSquint_L: number
  cheekSquint_R: number
}

export const NEUTRAL_EXPRESSION: ExpressionWeights = {
  browInnerUp: 0, browDown_L: 0, browDown_R: 0,
  eyeSquint_L: 0, eyeSquint_R: 0,
  mouthSmileBoost_L: 0, mouthSmileBoost_R: 0,
  mouthFrown_L: 0, mouthFrown_R: 0,
  mouthPress_L: 0, mouthPress_R: 0,
  cheekSquint_L: 0, cheekSquint_R: 0,
}

export function expressionWeights(emotion: JaraEmotion, intensity: number): ExpressionWeights {
  const k = Math.max(0, Math.min(1, Number.isFinite(intensity) ? intensity : 0))
  const w = NEUTRAL_EXPRESSION
  switch (emotion) {
    case 'happy':
      return { ...w, mouthSmileBoost_L: 0.35 * k, mouthSmileBoost_R: 0.35 * k, cheekSquint_L: 0.3 * k, cheekSquint_R: 0.3 * k, browInnerUp: 0.1 * k }
    case 'sad':
      return { ...w, browInnerUp: 0.42 * k, mouthFrown_L: 0.32 * k, mouthFrown_R: 0.32 * k }
    case 'angry':
      return { ...w, browDown_L: 0.45 * k, browDown_R: 0.45 * k, eyeSquint_L: 0.3 * k, eyeSquint_R: 0.3 * k, mouthPress_L: 0.28 * k, mouthPress_R: 0.28 * k }
    case 'surprised':
      return { ...w, browInnerUp: 0.55 * k, eyeSquint_L: 0.05 * k, eyeSquint_R: 0.05 * k }
    case 'concerned':
      return { ...w, browInnerUp: 0.3 * k, browDown_L: 0.12 * k, browDown_R: 0.12 * k }
    case 'thinking':
      return { ...w, browDown_L: 0.28 * k, browDown_R: 0.28 * k, eyeSquint_L: 0.18 * k, eyeSquint_R: 0.18 * k }
    case 'neutral':
    default:
      return { ...w }
  }
}

/** Slow, bounded gaze drift so eyes are never statue-still. Deterministic. */
export function gazeTarget(tSeconds: number): { x: number; y: number } {
  const t = Number.isFinite(tSeconds) ? tSeconds : 0
  return {
    x: Math.sin(t * 0.42 + 1.1) * 0.22 + Math.sin(t * 1.1) * 0.04,
    y: Math.sin(t * 0.33 + 0.4) * 0.12,
  }
}
