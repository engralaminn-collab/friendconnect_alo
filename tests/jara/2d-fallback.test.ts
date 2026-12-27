import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Jara2DFallback } from '../../src/components/jara/Jara2DFallback'

test('Jara fallback is original local SVG, explicitly labeled as AI and 2D, without external image requests', () => {
  const html = renderToStaticMarkup(createElement(Jara2DFallback, { mood: 'speaking', speakingLevel: 0.9, size: { w: 180, h: 180 } }))
  assert.match(html, /Jara · AI Assistant/)
  assert.match(html, /Animated 2D fallback/)
  assert.match(html, /data-renderer-status="fallback"/)
  assert.match(html, /not a real person or transmitted video/)
  assert.match(html, /<svg/)
  assert.doesNotMatch(html, /<img|https?:\/\//)
})
