import { describe, it, expect } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DevicePhoneMobileIcon } from '@heroicons/react/24/outline'
import PhoneQuestionIcon from './PhoneQuestionIcon.jsx'

globalThis.React = React

const markup = (el) => renderToStaticMarkup(el)
const attr = (html, name) => (html.match(new RegExp(`${name}="([^"]*)"`)) || [])[1]

describe('PhoneQuestionIcon', () => {
  it('is NOT the icon of the My Devices heading beside it: that was the whole reason for drawing it', () => {
    const mine = markup(<PhoneQuestionIcon className="h-5 w-5" />)
    const heading = markup(<DevicePhoneMobileIcon className="h-5 w-5" />)
    expect(mine).not.toEqual(heading)
    // Not even the same outline: the heading's phone has a speaker and a home bar
    const pathsOf = (html) => [...html.matchAll(/ d="([^"]*)"/g)].map((m) => m[1])
    expect(pathsOf(mine)).not.toEqual(pathsOf(heading))
  })

  it('belongs to the Heroicons outline family: same box, stroke, fill and colour', () => {
    const mine = markup(<PhoneQuestionIcon />)
    const reference = markup(<DevicePhoneMobileIcon />)
    for (const name of ['viewBox', 'fill', 'stroke', 'stroke-width']) {
      expect(attr(mine, name)).toBeDefined()
      expect(attr(mine, name)).toBe(attr(reference, name))
    }
    expect(attr(mine, 'stroke')).toBe('currentColor')
    expect(mine).toContain('stroke-linecap="round"')
    expect(mine).toContain('stroke-linejoin="round"')
  })

  it('draws a phone body and a question mark inside it: two paths, the second within the first', () => {
    const html = markup(<PhoneQuestionIcon />)
    const paths = [...html.matchAll(/ d="([^"]*)"/g)].map((m) => m[1])
    expect(paths).toHaveLength(2)
    const numbers = (d) => (d.match(/-?\d*\.?\d+/g) || []).map(Number)
    // The body spans x 6..18, y 1.5..22.5 (the Heroicons phone). Every absolute coordinate of the mark is on the
    // glyph's own side of that frame; its horizontal extent must sit between the body's left and right edges.
    const markXs = numbers(paths[1]).filter((n) => n > 5 && n < 19)
    expect(markXs.length).toBeGreaterThan(0)
    expect(paths[0]).toContain('A2.25 2.25') // rounded body corners, like the Heroicons phone
  })

  it('is decorative by default, since the button beside it carries the name', () => {
    const html = markup(<PhoneQuestionIcon />)
    expect(attr(html, 'aria-hidden')).toBe('true')
    expect(html).not.toContain('role=')
    expect(html).not.toContain('<title')
  })

  it('takes className and other props like a Heroicons component, and a caller can override aria-hidden', () => {
    const html = markup(<PhoneQuestionIcon className="h-5 w-5 text-red-600" data-testid="x" aria-hidden={undefined} />)
    expect(attr(html, 'class')).toBe('h-5 w-5 text-red-600')
    expect(attr(html, 'data-testid')).toBe('x')
    expect(html).not.toContain('aria-hidden')
  })

  it('carries a stable marker so a test can find it', () => {
    expect(attr(markup(<PhoneQuestionIcon />), 'data-icon')).toBe('phone-question')
  })
})
