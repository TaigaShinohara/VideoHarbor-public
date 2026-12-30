import { prepareHLS } from './hls.js';
import { prepareDASH } from './dash.js';
import { assembleStream } from './stream-assembly.js';
import { MediaProcessor } from './media-processing.js';
import { validateOutputFormat } from './output-format.js';
import { isUnsupportedSiteURL, publicError, UNSUPPORTED_SITE_MESSAGE } from './utils.js';
import { outputName } from './filenames.js';
import { operationWait } from './operation-wait.js';
import { shareFile, shareInProgress } from './file-share.js';
import { readDirectFile } from './direct-file.js';
import { createMediaBudget } from './media-validation.js';

export function originPattern(url) {
  const value=new URL(url);
  if(!/^https?:$/.test(value.protocol) || value.username || value.password || value.hostname.includes('*')) throw new Error('具体的なHTTP/HTTPSの配信元だけ取得できます。');
  // Use site host scope consistently with the wording of the permission controls.
  return `${value.protocol}//${value.hostname.includes(':') ? `[${value.hostname.replace(/^\[|\]$/g,'')}]` : value.hostname}/*`;
}
class SitePermissionError extends Error {
  constructor(origins) {super('配信元へのアクセス許可が必要です。');this.origins=origins;}
}

// All assembled data lives in this workspace, not the suspendable service worker.
export class MediaSaver {
  constructor({onUpdate=()=>{},readBlob,processorFactory=options=>new MediaProcessor(options)}) {
    this.onUpdate=onUpdate;this.readBlob=readBlob;this.results=new Map();this.busy=false;
    this.current=null;this.controller=null;this.downloadId=null;
    this.processorFactory=processorFactory;this.operation=null;this.disposed=false;
  }
  emit() {try {this.onUpdate();}catch{ /* Presentation failures must not strand acquisition or cleanup. */ }}
  status(url) {return this.results.get(url);}
  retained() {return [...this.results].find(([,result])=>result.blob);}
  discard(url) {
    if(this.busy)return false;
    if(!this.results.get(url)?.blob)return false;
    delete this.results.get(url).blob;
    this.results.delete(url);this.emit();return true;
  }
  retry(url) {
    const result=this.results.get(url);
    if(!result?.blob)return Promise.resolve(false);
    return this.start({...result.source,url},'',result.outputFormat);
  }
  async missing(urls) {
    if (urls.some(isUnsupportedSiteURL)) throw new Error(UNSUPPORTED_SITE_MESSAGE);
    const origins=[...new Set(urls.map(originPattern))];
    if(origins.length>32)throw new Error('配信元のサイトが多すぎます。最大32サイトまでです。');
    return (await Promise.all(origins.map(async origin=>await chrome.permissions.contains({origins:[origin]}) ? null : origin))).filter(Boolean);
  }
  async fetchResource(url,{signal,range}={}) {
    if (isUnsupportedSiteURL(url)) throw new Error(UNSUPPORTED_SITE_MESSAGE);
    const missing=await this.missing([url]);if(missing.length)throw new SitePermissionError(missing);
    try {
      return await fetch(url,{signal,credentials:'include',redirect:'error',referrerPolicy:'no-referrer',
        headers:range ? {Range:`bytes=${range.start}-${range.end}`} : {}});
    } catch(error) {
      if(signal?.aborted)throw error;
      throw new Error('配信元から取得できません。ログイン・アクセス制限・URLの期限やリダイレクトを確認してください。');
    }
  }
  // Invoke directly from a click. permissions.request must happen before the first await.
  start(item,title,outputFormat='auto') {
    if(this.busy || this.disposed)return Promise.resolve();
    if(!item?.url)throw new Error('保存する動画を選び直してください。');
    if(isUnsupportedSiteURL(item.url))throw new Error(UNSUPPORTED_SITE_MESSAGE);
    validateOutputFormat(item,outputFormat);
    const previous=this.results.get(item.url);
    const held=this.retained();
    // Data kept after a failed conversion may be saved as-is or converted again.
    if(held && (held[0]!==item.url || (held[1].outputFormat!==outputFormat && !held[1].unconverted)))throw new Error('準備済みの動画を保存・共有するか、明示的に破棄してから別の動画・形式を取得してください。');
    if(previous?.blob && !chrome.downloads?.download) {
      return this.shareRetained(item.url,previous);
    }
    if((previous?.origins || []).some(isUnsupportedSiteURL))throw new Error(UNSUPPORTED_SITE_MESSAGE);
    const permission=!previous?.blob && previous?.origins?.length ? chrome.permissions.request({origins:previous.origins}) : Promise.resolve(true);
    // A permission API can reject while the best-effort wake lock is pending.
    Promise.resolve(permission).catch(()=>{});
    for(const [url,result] of this.results) {
      if(this.results.size<100)break;
      if(url!==item.url && !result.blob)this.results.delete(url);
    }
    const operation={controller:new AbortController(),processor:null,downloadId:null};
    this.operation=operation;this.busy=true;this.current=item.url;this.controller=operation.controller;
    return this.run(item,title,permission,previous,outputFormat,operation);
  }
  async run(item,title,permission,previous,outputFormat,operation) {
    let objectURL,blobToken;
    const sameFormat=previous?.outputFormat===outputFormat;
    const reuse=Boolean(previous?.blob) && (sameFormat || Boolean(previous.unconverted));
    const result={...(reuse ? {blob:previous.blob,extension:previous.extension,boundaries:previous.boundaries,unconverted:previous.unconverted} : {}),source:{type:item.type,mime:item.mime},status:'preparing',message:'動画の配信情報を確認しています。',bytesReceived:0,outputFormat,audioUnverified:(sameFormat || reuse) && Boolean(previous?.audioUnverified),
      downloadName:sameFormat && previous?.status!=='complete' ? previous?.downloadName : undefined};
    this.results.set(item.url,result);this.emit();
    try {
      const signal=operation.controller.signal;
      if(typeof navigator!=='undefined' && 'wakeLock' in navigator && typeof navigator.wakeLock?.request==='function') {
        const request=Promise.resolve().then(()=>signal.aborted ? null : navigator.wakeLock.request('screen')).catch(()=>null);
        request.then(lock=>{
          if(!lock)return;
          if(signal.aborted || this.operation!==operation)void Promise.resolve().then(()=>lock.release()).catch(()=>{});
          else operation.wakeLock=lock;
        }).catch(()=>{});
        await operationWait(request,{signal,timeout:2000}).catch(error=>{if(signal.aborted)throw error;});
      }
      if(!await operationWait(permission,{signal,timeout:60000}))throw new Error('配信元へのアクセスは許可されませんでした。もう一度「保存」から試せます。');
      const processor=()=>operation.processor ||= this.processorFactory({signal});
      signal.throwIfAborted();
      let blob=reuse ? previous.blob : null, extension=reuse ? previous.extension : undefined,boundaries=result.boundaries;
      if(!blob && ['hls','dash'].includes(item.type)) {
        const plan=await (item.type==='hls' ? prepareHLS : prepareDASH)(item.url,this.fetchResource.bind(this),{signal});
        const missing=await this.missing((plan.tracks ? plan.tracks.flatMap(t=>t.segments) : plan.segments).map(s=>s.url));
        if(missing.length)throw new SitePermissionError(missing);
        result.audioUnverified=!plan.fromMaster;
        result.status='fetching';result.message=result.audioUnverified ? '単独のHLSリストを取得中。別配信の音声を判別できないため、音声を含まない場合があります。' : plan.tracks?.length===2 ? '映像と音声を取得して、MP4へまとめています。' : '分割された動画を取得しています。';this.emit();
        blob=await assembleStream(plan,this.fetchResource.bind(this),{signal,processor:processor(),onBoundaries:value=>{boundaries=value;},onProgress:progress=>{
          if(this.operation===operation && !signal.aborted){Object.assign(result,progress);this.emit();}
        }});
        extension=plan.extension;
      } else if(!blob && item.type==='direct') {
        result.status='fetching';result.message='動画ファイルを取得しています。最大256 MiBです。';this.emit();
        const file=await readDirectFile(item.url,this.fetchResource.bind(this),{signal,onProgress:bytes=>{result.bytesReceived=bytes;this.emit();}});
        extension=file.extension;
        const bytes=['mp4','mov'].includes(extension) ? await processor().validate(file.bytes,'mp4','file',createMediaBudget()) : file.bytes;
        signal.throwIfAborted();blob=new Blob([bytes],{type:file.mime});
      } else if(!blob && item.type==='blob') {
        blobToken=crypto.randomUUID();
        const metadata=await operationWait(this.readBlob(item.url,-1,blobToken),{signal,timeout:60000});signal.throwIfAborted();
        if(!Number.isSafeInteger(metadata?.size) || metadata.size<=0 || !metadata.mime)throw new Error('ページ内動画の情報を取得できません。再スキャンしてください。');
        if(outputFormat==='mp4' && !/^video\/(?:mp4|x-m4v)(?:;|$)/i.test(metadata.mime))throw new Error('このページ内動画はMP4ではありません。「元の形式」で保存してください。');
        extension=/mp4|m4v/.test(metadata.mime) ? 'mp4' : /quicktime/.test(metadata.mime) ? 'mov' : /ogg/.test(metadata.mime) ? 'ogv' : 'webm';
        result.status='fetching';result.message='ページ内の動画ファイルを取得しています。';this.emit();
        const parts=[];let offset=0;
        while(offset<metadata.size) {
          signal.throwIfAborted();
          const part=await operationWait(this.readBlob(item.url,offset,blobToken),{signal});signal.throwIfAborted();
          if(part?.size!==metadata.size || part.mime!==metadata.mime || !part.bytes?.length || part.bytes.length>262144 || offset+part.bytes.length>metadata.size)throw new Error('ページ内動画が変化しました。再スキャンしてください。');
          parts.push(new Uint8Array(part.bytes));offset+=part.bytes.length;result.bytesReceived=offset;this.emit();
        }
        blob=new Blob(parts,{type:metadata.mime});
        // Same protection check as a directly fetched MP4/MOV file.
        if(['mp4','mov'].includes(extension)) {
          const bytes=await processor().validate(new Uint8Array(await blob.arrayBuffer()),'mp4','protection',createMediaBudget());
          signal.throwIfAborted();blob=new Blob([bytes],{type:metadata.mime});
        }
      }
      signal.throwIfAborted();
      if(!blob)throw new Error('この配信方式にはまだ対応していません。');
      if(outputFormat==='mp4' && extension!=='mp4') {
        try {
          if(extension!=='ts')throw new Error('この形式のMP4変換には未対応です。');
          result.status='converting';result.message='映像と音声を保ってMP4へまとめ直しています。';this.emit();
          const bytes=new Uint8Array(await blob.arrayBuffer());signal.throwIfAborted();
          blob=await processor().remux(bytes,{boundaries});signal.throwIfAborted();extension='mp4';
        } catch(error) {
          if(signal.aborted)throw error;
          // Keep what was fetched. The retained entry switches to the original
          // format, so the existing retry control saves it without refetching.
          Object.assign(result,{blob,extension,boundaries,unconverted:true,outputFormat:'auto',bytesReceived:blob.size,
            downloadName:previous?.extension===extension && result.downloadName || outputName(extension)});
          throw new Error(`MP4にできないため取得済みデータを保持しました。「元の形式」なら再取得せず保存できます。（${publicError(error)}）`);
        }
      }
      delete result.unconverted;delete result.boundaries;
      // A saved original keeps accepting either format while it stays retained.
      if(reuse && previous.unconverted && extension!=='mp4')Object.assign(result,{unconverted:true,boundaries});
      const downloadName=previous?.extension===extension ? result.downloadName : undefined;
      Object.assign(result,{blob,extension,downloadName:downloadName || outputName(extension),status:'saving',message:'ファイルへ保存しています。',bytesReceived:blob.size});this.emit();
      signal.throwIfAborted();
      if(typeof chrome!=='undefined' && chrome.downloads?.download) {
        objectURL=URL.createObjectURL(blob);
        operation.downloadId=await chrome.downloads.download({url:objectURL,filename:result.downloadName,conflictAction:'uniquify',saveAs:false});
        if(this.operation===operation)this.downloadId=operation.downloadId;
        result.downloadId=operation.downloadId;
        // The user may cancel while Chrome is accepting the download.
        if(signal.aborted)await chrome.downloads.cancel(operation.downloadId).catch(()=>{});
        await this.waitForDownload(operation.downloadId);
        try {
          const [saved]=await chrome.downloads.search({id:operation.downloadId});
          if(saved?.filename)result.filename=saved.filename;
          if(typeof saved?.exists==='boolean')result.exists=saved.exists;
        } catch { /* The confirmed completion remains valid if its optional location is unavailable. */ }
        result.status='complete';result.message=`保存完了 · ${extension.toUpperCase()}${result.audioUnverified ? ' · 音声の有無は未確認' : ''}`;delete result.blob;
      } else {
        // Acquisition can outlive Safari's user activation. Only share on a fresh tap.
        result.status='ready';
        result.message='動画を保持しています。「端末に保存」または「準備済みの動画を保存・共有」を押してください。';
      }
    } catch(error) {
      result.status=error?.origins ? 'permission' : 'interrupted';
      result.origins=error?.origins;
      result.message=operation.controller.signal.aborted ? '保存を停止しました。' : publicError(error);
    } finally {
      if(operation.wakeLock){const lock=operation.wakeLock;operation.wakeLock=null;void Promise.resolve().then(()=>lock.release()).catch(()=>{});}
      operation.controller.abort();operation.processor?.close();
      // Cleanup must not strand Stop when the source frame is frozen. Its token
      // and deadline also reject an old result if that frame later resumes.
      if(blobToken)void operationWait(this.readBlob(item.url,-2,blobToken),{timeout:2000}).catch(()=>{});
      if(objectURL)URL.revokeObjectURL(objectURL);
      if(this.operation===operation){this.operation=null;this.busy=false;this.current=null;this.downloadId=null;this.controller=null;this.emit();}
    }
  }
  async shareRetained(url,result) {
    if(shareInProgress()) {
      result.status='ready';
      result.message='前の共有がまだ終わっていません。共有シートを閉じるか、終わるまで待ってから再試行してください。データは保持しています。';
      this.emit();
      return false;
    }
    const controller=new AbortController();
    this.operation={controller,downloadId:null};
    this.controller=controller;this.busy=true;this.current=url;
    result.status='sharing';result.message='共有先の応答を待っています。';
    try {
      // Call synchronously in the tap handler, before any await or UI update.
      const sharing=shareFile(result.blob,result.downloadName);
      this.emit();
      const outcome=await operationWait(sharing,{signal:controller.signal,timeout:60000});
      Object.assign(result,outcome);
      return outcome.status==='shared';
    } catch {
      // Stop waiting locally. A late OS response must not overwrite a retry.
      result.status='ready';
      result.message=(controller.signal.aborted ? '共有の応答待ちを停止しました。' : '共有の結果を確認できませんでした。')
        +'動画は保持しています。保存先を確認し、必要なら再試行してください。';
      return false;
    } finally {
      this.operation=null;this.controller=null;this.busy=false;this.current=null;this.emit();
    }
  }
  waitForDownload(id) {
    return new Promise((resolve,reject)=> {
      let done=false,checking=false,failures=0;
      const finish=(error)=>{if(done)return;done=true;clearInterval(timer);chrome.downloads.onChanged.removeListener(changed);error ? reject(error) : resolve();};
      const changed=delta=>{if(delta.id!==id)return;if(delta.state?.current==='complete')finish();else if(delta.state?.current==='interrupted')finish(new Error('ダウンロードが中断されました。保存先を確認して再試行してください。'));};
      const check=async()=> {
        if(done || checking)return;checking=true;
        try {
          const [item]=await chrome.downloads.search({id});
          failures=0;
          if(!item)finish(new Error('ダウンロード履歴を確認できません。保存先を確認してください。'));
          else if(['complete','interrupted'].includes(item.state))changed({id,state:{current:item.state}});
        } catch {
          if(++failures>=20)finish(new Error('ダウンロードの完了を確認できませんでした。保存先を確認して再試行してください。'));
        }
        finally {checking=false;}
      };
      const timer=setInterval(check,500);chrome.downloads.onChanged.addListener(changed);void check();
    });
  }
  cancel() {
    const operation=this.operation;if(!operation)return;
    operation.controller.abort();operation.processor?.close();
    if(operation.downloadId!==null)void chrome.downloads.cancel(operation.downloadId).catch(()=>{});
  }
  dispose() {this.disposed=true;this.cancel();}
}
