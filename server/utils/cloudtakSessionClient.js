'use strict';
/**
 * The CloudTAK sub-family of a CloudTAK login session: the Android app, the iOS app, or desktop/web (lumped, see
 * below), for the Statistics page's CloudTAK split.
 *
 * Ported from `client/src/utils/sessionClient.js` (itself ported from CloudTAK's own
 * `app/src/utils/session-client.ts`) -- the SAME three regex rules, on the SAME `user_agent` field CloudTAK's session
 * API already returns. Keep the two files in step: a rule added to one belongs in the other too.
 *
 * Deliberately only three buckets, not the client file's four: `browser` and `script` there both land in
 * `DESKTOP_WEB` here. CloudTAK's Tauri desktop build ships the OS's native webview with no custom user-agent
 * override anywhere in its Rust source, so a desktop session's user agent is indistinguishable from an ordinary
 * browser's -- splitting them would require CloudTAK to report its own platform at login, which is out of scope here
 * (see the task's design-notes.md, point 1). A script-like session (CloudTAK's own ETL/service ingest, or a bot) is
 * not a device a person is using, and this classifier has no fourth bucket to put it in on its own, so it falls to
 * the same desktop/web bucket as an ordinary browser rather than inventing one.
 *
 * Total and never throwing: any input gives one of `CLOUDTAK_SUBFAMILIES`'s values.
 */
const CLOUDTAK_SUBFAMILIES = Object.freeze({
  ANDROID: 'cloudtak_android',
  IOS: 'cloudtak_ios',
  DESKTOP_WEB: 'cloudtak_desktop_web'
});

// The Android WebView marker: "Android 16; SM-X115 Build/...; wv)"
const ANDROID_WEBVIEW = /;\s*wv\)/;
const IOS_DEVICE = /\b(iPhone|iPad|iPod)\b/;
// Safari and the browsers on iOS carry one of these. The app's WKWebView sends none.
const IOS_BROWSER = /\b(Safari|CriOS|FxiOS|EdgiOS|OPiOS)\//;

/**
 * @param {{ user_agent?: unknown }} [session]
 * @returns {string} one of `CLOUDTAK_SUBFAMILIES`'s values
 */
function classifyCloudTakSessionFamily(session) {
  const input = session && typeof session === 'object' ? session : {};
  const ua = typeof input.user_agent === 'string' ? input.user_agent : '';

  if (ANDROID_WEBVIEW.test(ua)) return CLOUDTAK_SUBFAMILIES.ANDROID;
  if (IOS_DEVICE.test(ua) && !IOS_BROWSER.test(ua)) return CLOUDTAK_SUBFAMILIES.IOS;
  return CLOUDTAK_SUBFAMILIES.DESKTOP_WEB;
}

module.exports = { CLOUDTAK_SUBFAMILIES, classifyCloudTakSessionFamily };
