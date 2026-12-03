// Which browser Lighthouse drives. Under WSL, chrome-launcher finds only the Windows Chrome, which listens
// on the Windows side (ECONNREFUSED from Linux), outlives the run and keeps `node --test` alive.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWsl, pickChrome } from '../../skills/siteproof/scripts/measure.mjs';

const playwright = () => '/home/u/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';
const windowsChrome = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';

test('WSL: the Windows Chrome is skipped for Playwright\'s Chromium', () => {
  assert.equal(pickChrome({ env: {}, wsl: true, installations: [windowsChrome], fallback: playwright }), playwright());
  assert.equal(pickChrome({ env: {}, wsl: true, installations: [windowsChrome, '/usr/bin/google-chrome'], fallback: playwright }), '/usr/bin/google-chrome');
});

test('elsewhere: the installed Chrome first, then Playwright\'s Chromium', () => {
  assert.equal(pickChrome({ env: {}, wsl: false, installations: ['/usr/bin/google-chrome'], fallback: playwright }), '/usr/bin/google-chrome');
  assert.equal(pickChrome({ env: {}, wsl: false, installations: [], fallback: playwright }), playwright());
  const win = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  assert.equal(pickChrome({ env: {}, wsl: false, installations: [win], fallback: playwright }), win, 'native Windows keeps its Chrome');
});

test('SITEPROOF_CHROME overrides the choice', () => {
  assert.equal(pickChrome({ env: { SITEPROOF_CHROME: '/opt/chrome/chrome' }, wsl: true, installations: [windowsChrome], fallback: playwright }), '/opt/chrome/chrome');
});

test('WSL detection', () => {
  assert.equal(isWsl({ WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', '6.1.0'), true);
  assert.equal(isWsl({}, 'linux', '5.15.167.4-microsoft-standard-WSL2'), true);
  assert.equal(isWsl({}, 'linux', '6.8.0-49-generic'), false);
  assert.equal(isWsl({ WSL_DISTRO_NAME: 'Ubuntu' }, 'win32', '10.0.22631'), false);
});
