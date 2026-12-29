// Detect browser capture APIs without assuming Chrome. Safari lacks tabCapture
// and HTMLMediaElement.captureStream; some environments also lack getDisplayMedia.
export function recordingCapabilities(env = globalThis) {
  const video = typeof env.HTMLVideoElement !== 'undefined'
    && typeof env.HTMLVideoElement.prototype?.captureStream === 'function';
  const tab = typeof env.chrome?.tabCapture?.getMediaStreamId === 'function';
  const display = typeof env.navigator?.mediaDevices?.getDisplayMedia === 'function';
  return {video, tab, display, any: video || tab || display};
}

export function preferredRecordMode(caps, current) {
  if (current === 'video' && caps.video) return 'video';
  if (current === 'tab' && caps.tab) return 'tab';
  if (current === 'display' && caps.display) return 'display';
  if (caps.video) return 'video';
  if (caps.display) return 'display';
  if (caps.tab) return 'tab';
  return current || 'video';
}

export function displayCaptureConstraints(audio, mediaDevices = globalThis.navigator?.mediaDevices) {
  // Chrome accepts these extra keys. Safari rejects unknown constraints, so only
  // send keys the current browser actually lists.
  const supported = typeof mediaDevices?.getSupportedConstraints === 'function'
    ? mediaDevices.getSupportedConstraints()
    : {selfBrowserSurface: true, systemAudio: true};
  const constraints = {video: true, audio: Boolean(audio)};
  if (supported.selfBrowserSurface) constraints.selfBrowserSurface = 'exclude';
  if (supported.systemAudio) constraints.systemAudio = audio ? 'include' : 'exclude';
  return constraints;
}

export function unavailableRecordMessage(mode, caps = recordingCapabilities()) {
  if (mode === 'video' && !caps.video) {
    return caps.display
      ? 'このブラウザでは、選んだ動画だけの録画ができません。画面・ウィンドウの録画か、「動画を保存」をお試しください。'
      : 'このブラウザでは、選んだ動画だけの録画ができません。端末の画面収録か、「動画を保存」をお試しください。';
  }
  if (mode === 'tab' && !caps.tab) {
    return caps.display
      ? 'このブラウザでは、元のタブ全体の録画ができません。「画面・ウィンドウ」で対象を選んでください。'
      : 'このブラウザでは、元のタブ全体の録画ができません。端末の画面収録か、「動画を保存」をお試しください。';
  }
  if (mode === 'display' && !caps.display) {
    return 'この環境では画面・ウィンドウの録画ができません。端末の画面収録か、「動画を保存」をお試しください。';
  }
  if (!caps.any) {
    return 'この環境ではブラウザ内録画が制限されています。端末の画面収録か、「動画を保存」をお試しください。';
  }
  return '';
}
