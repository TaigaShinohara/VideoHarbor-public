import test from 'node:test';
import assert from 'node:assert/strict';
import {ensureConsent, CONSENT_KEY, CONSENT_VERSION} from '../extension/consent.js';

function fixture(stored) {
  const data = stored === undefined ? {} : {[CONSENT_KEY]: stored};
  const button = () => { const t = new EventTarget(); return t; };
  const env = {closed: 0, close() { this.closed++; }, chrome: {storage: {local: {
    get: async key => ({[key]: data[key]}), set: async value => Object.assign(data, value),
  }}}};
  return {data, env, dialog: {hidden: true}, heading: {focus() {}}, accept: button(), decline: button(), background: {inert: false}};
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('waits for an explicit agreement and stores only the version', async () => {
  const f = fixture();
  let done = false;
  const waiting = ensureConsent(f).then(() => { done = true; });
  await tick();
  assert.equal(done, false);
  assert.equal(f.dialog.hidden, false);
  assert.equal(f.background.inert, true);
  f.accept.dispatchEvent(new Event('click'));
  await waiting;
  assert.deepEqual(f.data, {[CONSENT_KEY]: CONSENT_VERSION});
  assert.equal(f.dialog.hidden, true);
  assert.equal(f.background.inert, false);
});

test('declining closes the workspace without storing anything', async () => {
  const f = fixture();
  let done = false;
  ensureConsent(f).then(() => { done = true; });
  await tick();
  f.decline.dispatchEvent(new Event('click'));
  await tick();
  assert.equal(f.env.closed, 1);
  assert.equal(done, false);
  assert.deepEqual(f.data, {});
});

test('does not ask again for the agreed version, and asks for an older one', async () => {
  const current = fixture(CONSENT_VERSION);
  await ensureConsent(current);
  assert.equal(current.dialog.hidden, true);
  const old = fixture(CONSENT_VERSION - 1);
  ensureConsent(old);
  await tick();
  assert.equal(old.dialog.hidden, false);
});
