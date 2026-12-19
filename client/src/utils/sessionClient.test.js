import { describe, it, expect } from 'vitest'
import { sessionClient, sessionAddress, SESSION_CLIENT_KINDS } from './sessionClient.js'

// Real user agents observed on CloudTAK sessions, with the browser/os/device_type CloudTAK
// parsed from them (ua-parser-js).
const ANDROID_APP_PHONE = {
  user_agent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9 Build/BP1A.250305.019; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.38 Mobile Safari/537.36',
  browser: 'Chrome WebView 157.0.8103.38', os: 'Android 16', device_type: 'mobile'
}
const ANDROID_APP_TABLET = {
  user_agent: 'Mozilla/5.0 (Linux; Android 16; SM-X115 Build/BP2A.250605.031.A3; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.38 Safari/537.36',
  browser: 'Chrome WebView 157.0.8103.38', os: 'Android 16', device_type: 'tablet'
}
const ANDROID_CHROME = {
  user_agent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36',
  browser: 'Mobile Chrome 157.0.0.0', os: 'Android 10', device_type: 'mobile'
}
const IOS_APP = {
  user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  browser: 'WebKit 605.1.15', os: 'iOS 18.7', device_type: 'mobile'
}
const IOS_SAFARI = {
  user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1',
  browser: 'Mobile Safari 27.2', os: 'iOS 18.7', device_type: 'mobile'
}
const IOS_CHROME = {
  user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/157.0.7632.45 Mobile/15E148 Safari/604.1',
  browser: 'Mobile Chrome 157.0.7632.45', os: 'iOS 18.7', device_type: 'mobile'
}
const WINDOWS_CHROME = {
  user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
  browser: 'Chrome 158.0.0.0', os: 'Windows 10', device_type: ''
}
const MAC_FIREFOX = {
  user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0',
  browser: 'Firefox 150.0', os: 'macOS 10.15', device_type: ''
}
const CHROME_OS = {
  user_agent: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
  browser: 'Chrome 157.0.0.0', os: 'Chrome OS 14541.0.0', device_type: ''
}

describe('sessionClient', () => {
  it.each([
    ['the Android app on a phone', ANDROID_APP_PHONE, 'android-app', 'Android app', 'Android 16'],
    ['the Android app on a tablet', ANDROID_APP_TABLET, 'android-app', 'Android app', 'Android 16 · tablet'],
    ['Chrome on Android', ANDROID_CHROME, 'browser', 'Web browser', 'Chrome 157 · Android 10'],
    ['the iOS app', IOS_APP, 'ios-app', 'iOS app', 'iOS 18.7'],
    ['Safari on iOS', IOS_SAFARI, 'browser', 'Web browser', 'Safari 27 · iOS 18.7'],
    ['Chrome on iOS', IOS_CHROME, 'browser', 'Web browser', 'Chrome 157 · iOS 18.7'],
    ['Chrome on Windows', WINDOWS_CHROME, 'browser', 'Web browser', 'Chrome 158 · Windows 10'],
    ['Firefox on macOS (frozen version dropped)', MAC_FIREFOX, 'browser', 'Web browser', 'Firefox 150 · macOS'],
    ['Chrome OS (frozen version dropped)', CHROME_OS, 'browser', 'Web browser', 'Chrome 157 · Chrome OS']
  ])('classifies %s', (_name, session, kind, label, detail) => {
    expect(sessionClient(session)).toEqual({ kind, label, detail })
  })

  it.each([
    ['curl', { user_agent: 'curl/8.5.0', browser: 'curl 8.5.0', os: 'Unknown', device_type: '' }, 'curl/8.5.0'],
    ['Python urllib', { user_agent: 'Python-urllib/3.12', browser: 'Unknown', os: 'Unknown', device_type: '' }, 'Python-urllib/3.12'],
    ['wget', { user_agent: 'Wget/1.21.4', browser: '', os: '', device_type: '' }, 'Wget/1.21.4'],
    ['node-fetch style undici', { user_agent: 'undici', browser: '', os: '', device_type: '' }, 'undici'],
    ['headless Chrome (named by its parsed browser)', {
      user_agent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/157.0.0.0 Safari/537.36',
      browser: 'Chrome 157.0.0.0', os: 'Linux', device_type: ''
    }, 'Chrome 157']
  ])('classifies %s as a script', (_name, session, detail) => {
    expect(sessionClient(session)).toEqual({ kind: 'script', label: 'Script', detail })
  })

  it('names headless Chrome "Headless Chrome" when the browser did not parse', () => {
    const result = sessionClient({ user_agent: 'HeadlessChrome/157', browser: 'Unknown' })
    expect(result.detail).toBe('Headless Chrome')
  })

  it('checks for a script first, so a script with a mobile-looking user agent is still a script', () => {
    expect(sessionClient({ user_agent: 'okhttp/4.12.0 (Linux; Android 16; wv)' }).kind).toBe('script')
  })

  it('truncates a very long tool name', () => {
    const detail = sessionClient({ user_agent: `curl/${'9'.repeat(100)}` }).detail
    expect(detail.length).toBeLessThanOrEqual(40)
  })

  it('falls back to a browser, with no detail, for an empty user agent', () => {
    expect(sessionClient({ user_agent: '' })).toEqual({ kind: 'browser', label: 'Web browser', detail: '' })
  })

  it.each([undefined, null, 'text', 42, {}, { user_agent: null }, { user_agent: 7 }])(
    'never throws, and answers a browser, for %p',
    (input) => {
      expect(sessionClient(input).kind).toBe('browser')
    }
  )

  it('treats "Unknown" as empty and says only "tablet" of the device type', () => {
    expect(sessionClient({ user_agent: 'x', browser: 'Unknown', os: 'Unknown', device_type: 'mobile' }).detail).toBe('')
    expect(sessionClient({ user_agent: 'x', browser: 'Unknown', os: 'Unknown', device_type: 'Tablet' }).detail).toBe('tablet')
    expect(sessionClient({ user_agent: 'x', browser: 'Unknown', os: 'Unknown', device_type: 'desktop' }).detail).toBe('')
  })

  it('exposes the four kinds', () => {
    expect(Object.values(SESSION_CLIENT_KINDS).sort()).toEqual(['android-app', 'browser', 'ios-app', 'script'])
  })
})

describe('sessionAddress', () => {
  it.each([
    ['an IPv4 address', '203.0.113.16', '203.0.113.16'],
    ['an IPv6 address', '2001:db8:85a3::8a2e:370:7334', '2001:db8:85a3::8a2e:370:7334'],
    ['a forwarded chain, keeping the client only', '203.0.113.16, 10.0.1.32', '203.0.113.16'],
    ['a chain with an IPv6 client', '2001:db8::1, 10.0.1.32, 10.0.2.9', '2001:db8::1'],
    ['an empty string', '', ''],
    ['undefined', undefined, ''],
    ['null', null, ''],
    ['a number', 42, '']
  ])('returns the first address of %s', (_name, input, expected) => {
    expect(sessionAddress(input)).toBe(expected)
  })
})
