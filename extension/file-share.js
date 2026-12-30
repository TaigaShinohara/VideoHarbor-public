// Call from the click handler without awaiting storage, permissions or wake locks.
// A successful handoff does not confirm that the receiving app saved the file.
let pendingShare = null;

export function shareInProgress() {
  return Boolean(pendingShare);
}

export function shareFormatHint(name, type = '') {
  const webm = /\.webm$/i.test(String(name || '')) || /webm/i.test(String(type || ''));
  return webm
    ? 'WebMは写真アプリで再生できないことがあります。「ファイルに保存」を選び、保存後にこの画面の再生で確認してください。'
    : '写真へ保存できない場合は「ファイルに保存」を選んでください。';
}

export async function shareFile(blob, name) {
  if (pendingShare) {
    return {status: 'ready', message: '前の共有がまだ終わっていません。共有シートを閉じるか、終わるまで待ってから再試行してください。データは保持しています。'};
  }
  const work = shareNow(blob, name);
  pendingShare = work;
  try {
    return await work;
  } finally {
    if (pendingShare === work) pendingShare = null;
  }
}

async function shareNow(blob, name) {
  try {
    if (typeof navigator?.share !== 'function') {
      return {status: 'ready', message: 'この環境ではファイル共有を利用できません。データは保持しています。対応ブラウザでの保存をご利用ください。'};
    }
    const file = new File([blob], String(name).split(/[\\/]/).at(-1), {type: blob.type || 'application/octet-stream'});
    if (typeof navigator.canShare === 'function' && !navigator.canShare({files: [file]})) {
      return {status: 'ready', message: `この形式のファイルを共有できません。データは保持しています。${shareFormatHint(file.name, file.type)}`};
    }
    // iOS Save to Files treats share title/text as a second file named "text".
    await navigator.share({files: [file]});
    return {status: 'shared', message: '共有先へ渡しました。保存先で確認してください。データはこの画面に保持しています。'};
  } catch (error) {
    if (error?.name === 'AbortError') {
      return {status: 'ready', message: '共有をキャンセルしました。データは保持しています。もう一度保存・共有できます。'};
    }
    if (error?.name === 'InvalidStateError') {
      return {status: 'ready', message: '前の共有がまだ終わっていません。共有シートを閉じるか、終わるまで待ってから再試行してください。データは保持しています。'};
    }
    return {status: 'ready', message: '共有できませんでした。データは保持しています。「保存・共有」を押して再試行してください。'};
  }
}
