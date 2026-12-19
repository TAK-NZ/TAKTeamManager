/**
 * What a CloudTAK login session was made with: the Android app, the iOS app, a web browser
 * or a script. Pure functions of the fields CloudTAK already returns for a session
 * (`user_agent`, and the `browser`, `os` and `device_type` it parsed from it), so it needs no
 * change in CloudTAK and relabels old sessions too.
 *
 * Ported from CloudTAK's `app/src/utils/session-client.ts`; keep the two in step.
 *
 * This is a heuristic. A link opened inside another app's WebView shows as an app, and an
 * iPad that sends a desktop-style user agent shows as a browser. The desktop app cannot be
 * told apart from a browser. If that ever matters, the app should report its platform at
 * login and this should read that instead.
 *
 * No React import and no DOM, so a test can reach it directly.
 */

export const SESSION_CLIENT_KINDS = Object.freeze({
  ANDROID_APP: 'android-app',
  IOS_APP: 'ios-app',
  BROWSER: 'browser',
  SCRIPT: 'script'
})

// Checked first, so a script that sends a mobile user agent is still a script
const SCRIPT = /^(curl|wget|python|node|undici|axios|go-http-client|postmanruntime|java|okhttp)\b|HeadlessChrome/i
// The Android WebView marker: "Android 16; SM-X115 Build/...; wv)"
const ANDROID_WEBVIEW = /;\s*wv\)/
const IOS_DEVICE = /\b(iPhone|iPad|iPod)\b/
// Safari and the browsers on iOS carry one of these. The app's WKWebView sends none.
const IOS_BROWSER = /\b(Safari|CriOS|FxiOS|EdgiOS|OPiOS)\//

/** CloudTAK reports "Unknown" for what it could not parse. Treat that as empty. */
function present(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text === 'Unknown' ? '' : text
}

/** macOS and Chrome OS report a frozen version (macOS 10.15, Chrome OS 14541.0.0): drop it. */
function platform(os) {
  return present(os).replace(/^(macOS|Chrome OS)\b.*$/, '$1')
}

/** 'Mobile Chrome 157.0.8103.37' becomes 'Chrome 157': name and major version only. */
function browserName(browser) {
  const text = present(browser).replace(/^Mobile\s+/, '')
  const match = text.match(/^(.*?)\s+(\d+)(?:\.[\d.]*)?$/)
  return match ? `${match[1]} ${match[2]}` : text
}

function join(parts) {
  return parts.filter(Boolean).join(' · ')
}

/** Only "tablet" is worth saying: the platform already says mobile or desktop. */
function device(type) {
  return typeof type === 'string' && type.toLowerCase() === 'tablet' ? 'tablet' : ''
}

/**
 * @param {{ user_agent?: string|null, browser?: string|null, os?: string|null, device_type?: string|null }} session
 * @returns {{ kind: 'android-app'|'ios-app'|'browser'|'script', label: string, detail: string }}
 */
export function sessionClient(session) {
  const input = session && typeof session === 'object' ? session : {}
  const ua = typeof input.user_agent === 'string' ? input.user_agent : ''

  if (SCRIPT.test(ua)) {
    const tool = ua.split(/\s+/)[0] || 'Unknown'
    return {
      kind: SESSION_CLIENT_KINDS.SCRIPT,
      label: 'Script',
      detail: /HeadlessChrome/.test(ua) ? (browserName(input.browser) || 'Headless Chrome') : tool.slice(0, 40)
    }
  }

  if (ANDROID_WEBVIEW.test(ua)) {
    return {
      kind: SESSION_CLIENT_KINDS.ANDROID_APP,
      label: 'Android app',
      detail: join([platform(input.os), device(input.device_type)])
    }
  }

  if (IOS_DEVICE.test(ua) && !IOS_BROWSER.test(ua)) {
    return {
      kind: SESSION_CLIENT_KINDS.IOS_APP,
      label: 'iOS app',
      detail: join([platform(input.os), device(input.device_type)])
    }
  }

  return {
    kind: SESSION_CLIENT_KINDS.BROWSER,
    label: 'Web browser',
    detail: join([browserName(input.browser), platform(input.os), device(input.device_type)])
  }
}

/**
 * The client address of a session. CloudTAK stores the whole x-forwarded-for chain
 * ("client, load-balancer private address"), of which only the first is the client.
 *
 * @param {string|null|undefined} ip
 * @returns {string}
 */
export function sessionAddress(ip) {
  return (typeof ip === 'string' ? ip : '').split(',')[0].trim()
}
