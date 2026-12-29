import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const stable = 'com.freesyntax.notch.desktop';
const appData = 'C:\\NotchFixture\\AppData';
const bootstrap = readFileSync(new URL('../src/app-bootstrap.mjs', import.meta.url), 'utf8');
const start = bootstrap.indexOf("app.setName('notch');");
const end = bootstrap.indexOf('const automationBackground', start);
assert(start >= 0 && end > start, 'Bootstrap profile setup must precede the automation host');
const profileSetup = bootstrap.slice(start, end);

function startProfile(channel, { override = '', dataDirectoryName, platform = 'win32' } = {}) {
  const appId = channel === 'preview' ? `${stable}.preview` : stable;
  const result = {};
  let userData;
  const env = {
    path, process: { platform, resourcesPath: 'C:\\NotchFixture\\resources' },
    app: {
      commandLine: { getSwitchValue: () => override },
      setName() {},
      setAppUserModelId: value => { result.appId = value; },
      setPath(name, value) { assert.equal(name, 'userData'); userData = value; },
      getPath: name => name === 'appData' ? appData : userData,
    },
    readFileSync: () => {
      assert.equal(platform, 'win32');
      return JSON.stringify({ channel, appId, dataDirectoryName: dataDirectoryName ?? appId });
    },
    existsSync: filename => { result.profileCheck = filename; return false; },
    createStartupDiscovery: () => ({}),
    createHost: directory => { result.hostDirectory = directory; return {}; },
  };
  runInNewContext(profileSetup, env);
  return result;
}

test('stable and preview launch their Notch hosts in separate default profile directories', () => {
  assert.deepEqual(startProfile('stable'), { appId: stable, hostDirectory: path.join(appData, stable) });
  assert.deepEqual(startProfile('preview'), { appId: `${stable}.preview`, hostDirectory: path.join(appData, `${stable}.preview`) });
});

test('an explicit user data directory wins for either Windows channel', () => {
  const override = 'C:\\NotchFixture\\Explicit';
  for (const channel of ['stable', 'preview']) {
    assert.equal(startProfile(channel, { override }).hostDirectory, override);
    assert.equal(startProfile(channel, { override }).profileCheck, path.join(override, 'main.sqlite'));
  }
});

test('invalid preview metadata cannot silently open the stable profile', () => {
  assert.throws(() => startProfile('preview', { dataDirectoryName: stable }), /invalid packaged Windows profile/i);
});

test('non-Windows startup retains its previous data directory', () => {
  assert.deepEqual(startProfile('stable', { platform: 'darwin' }), { hostDirectory: path.join(appData, stable) });
});
