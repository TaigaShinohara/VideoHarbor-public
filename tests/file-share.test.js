import test from 'node:test';
import assert from 'node:assert/strict';
import {shareFile, shareFormatHint, shareInProgress} from '../extension/file-share.js';

const deferred = () => { let resolve,reject; const promise = new Promise((yes,no) => {resolve=yes;reject=no;}); return {promise,resolve,reject}; };

function withShare(t, impl) {
  const originalShare = Object.getOwnPropertyDescriptor(navigator, 'share');
  const originalCanShare = Object.getOwnPropertyDescriptor(navigator, 'canShare');
  Object.defineProperty(navigator, 'share', {configurable: true, value: impl.share});
  Object.defineProperty(navigator, 'canShare', {configurable: true, value: impl.canShare || (() => true)});
  t.after(() => {
    if (originalShare) Object.defineProperty(navigator, 'share', originalShare);
    else delete navigator.share;
    if (originalCanShare) Object.defineProperty(navigator, 'canShare', originalCanShare);
    else delete navigator.canShare;
  });
}

test('WebM share guidance prefers Files and does not claim Photos playback', () => {
  assert.match(shareFormatHint('clip.webm', 'video/webm'), /ファイルに保存/);
  assert.match(shareFormatHint('clip.webm', 'video/webm'), /写真アプリで再生できない/);
  assert.match(shareFormatHint('clip.mp4', 'video/mp4'), /ファイルに保存/);
  assert.doesNotMatch(shareFormatHint('clip.mp4', 'video/mp4'), /WebM/);
});

test('a second share waits until the first share settles', async t => {
  const first = deferred();
  let calls = 0;
  let payload;
  withShare(t, {share: data => { calls++; payload = data; return first.promise; }});
  const blob = new Blob(['webm'], {type: 'video/webm'});
  const pending = shareFile(blob, 'clip.webm');
  assert.equal(shareInProgress(), true);
  const blocked = await shareFile(blob, 'clip.webm');
  assert.equal(calls, 1);
  assert.equal(blocked.status, 'ready');
  assert.match(blocked.message, /前の共有がまだ終わっていません/);
  first.resolve();
  const done = await pending;
  assert.equal(done.status, 'shared');
  assert.equal(payload.files.length, 1);
  assert.equal(payload.title, undefined);
  assert.equal(payload.text, undefined);
  assert.equal(shareInProgress(), false);
});

test('InvalidStateError keeps the file and asks to wait for the previous share', async t => {
  withShare(t, {share: async () => { throw Object.assign(new Error('busy'), {name: 'InvalidStateError'}); }});
  const outcome = await shareFile(new Blob(['mp4'], {type: 'video/mp4'}), 'clip.mp4');
  assert.equal(outcome.status, 'ready');
  assert.match(outcome.message, /前の共有がまだ終わっていません/);
});
