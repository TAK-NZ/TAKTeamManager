import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import BreakableAddress from './BreakableAddress.jsx'

describe('BreakableAddress', () => {
  it('offers a line break after the @ and nowhere else', () => {
    expect(renderToStaticMarkup(<BreakableAddress value="a.responder@example.com" />)).toBe('a.responder@<wbr/>example.com')
  })

  it('leaves a value without an @ as it is', () => {
    expect(renderToStaticMarkup(<BreakableAddress value="u7k2m9q" />)).toBe('u7k2m9q')
    expect(renderToStaticMarkup(<BreakableAddress value={null} />)).toBe('')
  })
})
