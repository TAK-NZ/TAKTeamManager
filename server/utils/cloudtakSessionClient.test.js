'use strict';

const { CLOUDTAK_SUBFAMILIES, classifyCloudTakSessionFamily } = require('./cloudtakSessionClient');

// Real user agents observed on CloudTAK sessions (mirrors the fixtures in
// client/src/utils/sessionClient.test.js -- the two classifiers must agree on these).
const ANDROID_APP = {
  user_agent: 'Mozilla/5.0 (Linux; Android 16; Pixel 9 Build/BP1A.250305.019; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/157.0.8103.38 Mobile Safari/537.36'
};
const IOS_APP = {
  user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
};
const DESKTOP_BROWSER = {
  user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
};
const SCRIPT_LIKE = {
  user_agent: 'curl/8.5.0'
};
// Real Safari on an iPad carries the IOS_BROWSER marker: a browser, not the app -- desktop/web here, not iOS.
const IPAD_SAFARI = {
  user_agent: 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1'
};

describe('classifyCloudTakSessionFamily', () => {
  it('classifies the Android app from the WebView marker', () => {
    expect(classifyCloudTakSessionFamily(ANDROID_APP)).toBe(CLOUDTAK_SUBFAMILIES.ANDROID);
  });

  it('classifies the iOS app (an iOS device UA with no browser marker)', () => {
    expect(classifyCloudTakSessionFamily(IOS_APP)).toBe(CLOUDTAK_SUBFAMILIES.IOS);
  });

  it('classifies a plain desktop browser as desktop/web', () => {
    expect(classifyCloudTakSessionFamily(DESKTOP_BROWSER)).toBe(CLOUDTAK_SUBFAMILIES.DESKTOP_WEB);
  });

  it('classifies a script-like user agent as desktop/web (no fourth bucket here)', () => {
    expect(classifyCloudTakSessionFamily(SCRIPT_LIKE)).toBe(CLOUDTAK_SUBFAMILIES.DESKTOP_WEB);
  });

  it('classifies an iPad running real Safari as desktop/web, not iOS', () => {
    expect(classifyCloudTakSessionFamily(IPAD_SAFARI)).toBe(CLOUDTAK_SUBFAMILIES.DESKTOP_WEB);
  });

  it('defaults to desktop/web for missing or empty fields', () => {
    expect(classifyCloudTakSessionFamily({ user_agent: '' })).toBe(CLOUDTAK_SUBFAMILIES.DESKTOP_WEB);
    expect(classifyCloudTakSessionFamily({})).toBe(CLOUDTAK_SUBFAMILIES.DESKTOP_WEB);
  });

  it.each([undefined, null, 'text', 42, { user_agent: null }, { user_agent: 7 }])(
    'never throws, and answers desktop/web, for %p',
    (input) => {
      expect(classifyCloudTakSessionFamily(input)).toBe(CLOUDTAK_SUBFAMILIES.DESKTOP_WEB);
    }
  );

  it('exposes the three sub-families', () => {
    expect(Object.values(CLOUDTAK_SUBFAMILIES).sort()).toEqual(['cloudtak_android', 'cloudtak_desktop_web', 'cloudtak_ios']);
  });
});
