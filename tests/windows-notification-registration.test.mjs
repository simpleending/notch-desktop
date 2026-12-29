import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { patchWindowsNotificationRegistration } from '../src/bundle-patch.mjs';

const upstream = 'function zTt(t,e,r){if(t!=="win32")return;const i=$Tt(e);return r.setToastActivatorCLSID(i),i}function NFt(t){return{platform:process.platform,isSupported:()=>gEe.isSupported()}}';
const stableId = 'com.freesyntax.notch.desktop';

function register(source, profile, platform = 'win32') {
  const operations = [];
  const app = { setToastActivatorCLSID: id => operations.push(['activator', id]) };
  const context = {
    __notchProfileOverride: profile, platform, app, stableId,
    $Tt: id => `${id} activator`,
    repairShortcut: id => operations.push(['shortcut', id]),
  };
  // The same return value gates shortcut repair in the workbench startup path.
  runInNewContext(`${source};const activator=zTt(platform,stableId,app);if(activator)repairShortcut(stableId);`, context);
  return operations;
}

test('an explicit test profile does not claim the installed Windows toast registration', () => {
  const source = patchWindowsNotificationRegistration(upstream);
  assert.deepEqual(register(source, { directory: 'separate-profile', existed: false }), []);
});

test('an ordinary installed launch keeps its existing toast identity and shortcut', () => {
  const source = patchWindowsNotificationRegistration(upstream);
  assert.deepEqual(register(source, null), [['activator', `${stableId} activator`], ['shortcut', stableId]]);
  assert.deepEqual(register(source, null, 'darwin'), []);
  assert.equal(patchWindowsNotificationRegistration(source), source);
});

test('an explicit Windows profile does not initialize the native presenter through a support probe', () => {
  const source = patchWindowsNotificationRegistration(upstream);
  for (const [platform, profile, expected] of [
    ['win32', { directory: 'separate-profile' }, false],
    ['win32', null, true],
    ['darwin', { directory: 'separate-profile' }, true],
  ]) {
    let calls = 0;
    const supported = runInNewContext(`${source};NFt().isSupported();`, {
      process: { platform }, __notchProfileOverride: profile,
      gEe: { isSupported: () => { calls++; return true; } },
    });
    assert.equal(supported, expected);
    assert.equal(calls, Number(expected));
  }
});

test('packaging stops if the inherited registration changes shape', () => {
  assert.throws(() => patchWindowsNotificationRegistration(upstream.replace('r.setToastActivatorCLSID(i)', 'r.registerToast(i)')), /differs from the inspected baseline/);
});
