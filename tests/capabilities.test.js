import test from 'node:test';
import assert from 'node:assert/strict';
import {displayCaptureConstraints, preferredRecordMode, recordingCapabilities, unavailableRecordMessage} from '../extension/capabilities.js';

test('Safari-like environments keep display capture and drop video and tab capture', () => {
  const caps = recordingCapabilities({
    HTMLVideoElement: class HTMLVideoElement {},
    chrome: {},
    navigator: {mediaDevices: {getDisplayMedia() {}}},
  });
  assert.deepEqual(caps, {video: false, tab: false, display: true, any: true});
  assert.equal(preferredRecordMode(caps, 'video'), 'display');
  assert.match(unavailableRecordMessage('video', caps), /選んだ動画だけ/);
  assert.match(unavailableRecordMessage('tab', caps), /画面・ウィンドウ/);
  assert.equal(unavailableRecordMessage('display', caps), '');
});

test('Chrome-like environments keep every recording mode', () => {
  class HTMLVideoElement { captureStream() {} }
  const caps = recordingCapabilities({
    HTMLVideoElement,
    chrome: {tabCapture: {getMediaStreamId() {}}},
    navigator: {mediaDevices: {getDisplayMedia() {}}},
  });
  assert.deepEqual(caps, {video: true, tab: true, display: true, any: true});
  assert.equal(preferredRecordMode(caps, 'tab'), 'tab');
  assert.equal(unavailableRecordMessage('video', caps), '');
});

test('environments without any capture API explain the device recorder fallback', () => {
  const caps = recordingCapabilities({chrome: {}, navigator: {}});
  assert.equal(caps.any, false);
  assert.match(unavailableRecordMessage('video', caps), /端末の画面収録/);
  assert.match(unavailableRecordMessage('display', caps), /端末の画面収録/);
});

test('display capture sends Chrome-only keys only when the browser lists them', () => {
  assert.deepEqual(displayCaptureConstraints(true, {
    getSupportedConstraints: () => ({selfBrowserSurface: true, systemAudio: true}),
  }), {video: true, audio: true, selfBrowserSurface: 'exclude', systemAudio: 'include'});
  assert.deepEqual(displayCaptureConstraints(false, {
    getSupportedConstraints: () => ({width: true, height: true}),
  }), {video: true, audio: false});
  assert.deepEqual(displayCaptureConstraints(true, {}), {
    video: true, audio: true, selfBrowserSurface: 'exclude', systemAudio: 'include',
  });
});
