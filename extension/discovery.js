import { isImageResource, isLocalNetworkURL, isUnsupportedSiteURL, mediaKind, UNSUPPORTED_SITE_MESSAGE } from './utils.js';

export const DISCOVERY_VERSION = 2;
const LIMIT = 500, VIDEO_LIMIT = 100, PREVIOUS_LIMIT = 100;
// A page-chosen document URL is copied into every record of its frame.
const DOCUMENT_URL_LIMIT = 16384;
const isVideoCandidate = item => typeof item?.url === 'string' && item.url.length > 0 && !isImageResource(item.url,item.mime);
const priority = (item, previousURLs) => (item.playing ? 100000 : 0)+(item.visible ? 10000 : 0)
  +(item.discovery === 'loaded-history' ? 0 : 1000)+(!previousURLs.has(item.url) ? 100 : 0)
  +({video:5,'player-config':4,metadata:3,embed:3,'loaded-resource':2,link:1}[item.source] || 0);
const kindFor = item => {
  const kind = mediaKind(item.url,item.mime);
  return kind === 'unknown' && (item.source === 'video' || item.mediaHint) && /^https?:/.test(item.url) ? 'direct' : kind;
};

// Old sessions contain a cumulative URL list with potentially inherited parent
// frame IDs. Retain those records as previous results, never trust their frame.
const supportedCandidate = item => isVideoCandidate(item) && !isUnsupportedSiteURL(item?.url) && !isUnsupportedSiteURL(item?.documentURL);
function records(values, accept = Boolean) {
  if (!Array.isArray(values)) return [];
  return values.every(accept) ? values : values.filter(accept);
}
function candidates(values) {
  const items = records(values, supportedCandidate);
  let cleaned = items;
  items.forEach((item,index) => {
    if (item.occurrences == null) return;
    const occurrences = records(item.occurrences);
    if (occurrences === item.occurrences) return;
    if (cleaned === items) cleaned = items.slice();
    cleaned[index] = {...item, occurrences};
  });
  return cleaned;
}
export function migrateDiscovery(state) {
  if (state.scan?.version === DISCOVERY_VERSION) {
    const items = candidates(state.items), previousItems = candidates(state.previousItems);
    const videoElements = records(state.videoElements, video => video && !isUnsupportedSiteURL(video.documentURL));
    const frames = records(state.frames), notices = records(state.notices);
    if (items === state.items && previousItems === state.previousItems && videoElements === state.videoElements
      && frames === state.frames && notices === state.notices) return state;
    return {...state,items,previousItems,videoElements,frames,notices,scan:{...state.scan,currentCount:items.length,previousCount:previousItems.length}};
  }
  const previousItems = candidates(state.items).slice(-PREVIOUS_LIMIT).map(item => {
    const {frameId,documentId,occurrences,videoRef,configRef,frameToken,...safe} = item;
    return {...safe,discovery:'previous',legacy:true};
  });
  return {...state,items:[],previousItems,videoElements:[],frames:[],scan:{version:DISCOVERY_VERSION,sequence:0,at:null,currentCount:0,previousCount:previousItems.length,omitted:0},
  notices:[...new Set([...(state.notices || []),...(state.items?.length ? ['以前の候補を前回の結果へ移しました。再スキャンで現在のページを確認してください。'] : [])])]};
}

// Pure snapshot creation: callers finish permission checks and validate the source
// tab again before committing all fields together. A failed scan keeps old state.
export function discoverySnapshot(state, results, now = Date.now()) {
  const previousURLs = new Set((state.items || []).map(item => item.url));
  const incoming = [], frames = [], videoElements = new Map(), notices = new Set();
  let previewBudget = 262144;
  // A public page must not turn "save" into a request to the user's own network.
  const publicPage = /^https?:/.test(state.url || '') && !isLocalNetworkURL(state.url);
  const boundPreview = source => {
    if (typeof source.previewDataURL !== 'string') return;
    if (/^data:image\/jpeg;base64,[a-z0-9+/=]+$/i.test(source.previewDataURL) && source.previewDataURL.length <= 32768 && source.previewDataURL.length <= previewBudget) previewBudget-=source.previewDataURL.length;
    else delete source.previewDataURL;
  };
  const videoPriority = video => (video.playing ? 100 : 0)+(video.visible ? 10 : 0);
  for (const {result,frameId = 0,documentId} of records(results)) {
    if (result?.unsupportedSite || isUnsupportedSiteURL(result?.documentURL)) {
      notices.add(UNSUPPORTED_SITE_MESSAGE);
      continue;
    }
    if (!Array.isArray(result?.items)) continue;
    if (result.documentURL?.length > DOCUMENT_URL_LIMIT) {
      notices.add('URLが長すぎる埋め込みページ・ページは調べませんでした。');
      continue;
    }
    for (const entry of records(result.videoElements)) {
      if (entry.elementTag !== 'VIDEO' || !entry.elementToken || entry.videoRef !== entry.elementToken || !result.frameToken || !result.documentURL) continue;
      const video={...entry,source:'video',origin:'dom',frameToken:result.frameToken,documentURL:result.documentURL,frameId,...(documentId ? {documentId} : {})};
      boundPreview(video);
      const key=`${documentId || frameId}:${video.elementToken}`;
      if (!videoElements.has(key) && videoElements.size>=VIDEO_LIMIT) {
        notices.add('録画する動画は100件までです。再生中・表示中の動画を優先しました。');
        let worst;
        for (const candidate of videoElements) if (!worst || videoPriority(candidate[1])<videoPriority(worst[1])) worst=candidate;
        if (videoPriority(video)<=videoPriority(worst[1])) continue;
        videoElements.delete(worst[0]);
      }
      videoElements.set(key,video);
    }
    for (const item of result.items) {
      if (!isVideoCandidate(item) || isUnsupportedSiteURL(item.url)) continue;
      if (publicPage && isLocalNetworkURL(item.url)) {
        notices.add('端末やLAN内を指す保存元は、安全のため除外しました。');
        continue;
      }
      const sources = records(item.occurrences);
      const occurrences = (sources.length ? sources : [{source:item.source,origin:item.source === 'loaded-resource' ? 'performance' : 'dom'}]).map((entry,index) => {
        const occurrence = {...entry,frameToken:result.frameToken,documentURL:result.documentURL || entry.documentURL,frameId,...(documentId ? {documentId} : {}),id:entry.id || `${documentId || frameId}:${index}:${item.url}`};
        boundPreview(occurrence);
        return occurrence;
      });
      // Only a document's own output may receive its InjectionResult identity.
      incoming.push({...item,occurrences,frameId,...(documentId ? {documentId} : {}),frameToken:result.frameToken,type:kindFor(item)});
    }
    for (const frame of records(result.frames)) {
      if (isUnsupportedSiteURL(frame.url) || frame.url?.length > DOCUMENT_URL_LIMIT) continue;
      frames.push({...frame,parentFrameId:frameId,...(documentId ? {parentDocumentId:documentId} : {}),frameToken:result.frameToken,documentURL:result.documentURL || frame.documentURL});
    }
    for (const notice of result.notices || []) notices.add(notice);
  }
  const confidence = {video:5,'player-config':4,metadata:3,embed:3,'loaded-resource':2,link:1};
  const repScore = entry => (entry.playing ? 100 : 0)+(entry.visible ? 10 : 0)+(entry.source === 'video' ? 1 : 0);
  const grouped = new Map();
  for (const item of incoming) {
    let bucket = grouped.get(item.url);
    if (!bucket) {
      const occMap = new Map();
      for (const entry of item.occurrences) if (occMap.size < 32 || occMap.has(entry.id)) occMap.set(entry.id, entry);
      grouped.set(item.url, {merged:{...item}, occMap});
    } else {
      const old = bucket.merged, merged = {...old, ...item};
      for (const key of ['width','height']) if (key in old || key in item) merged[key] = Math.max(old[key] || 0, item[key] || 0);
      if (old.mediaHint) merged.mediaHint = true;
      if (old.mime && (!item.mime || (confidence[old.source] || 0) > (confidence[item.source] || 0))) merged.mime = old.mime;
      if ((confidence[old.source] || 0) > (confidence[item.source] || 0)) merged.source = old.source;
      bucket.merged = merged;
      for (const entry of item.occurrences) if (bucket.occMap.size < 32 || bucket.occMap.has(entry.id)) bucket.occMap.set(entry.id, entry);
    }
  }
  const mergedList = [];
  for (const {merged, occMap} of grouped.values()) {
    const occurrences = [...occMap.values()];
    merged.occurrences = occurrences;
    let hasDom = false, playing = false, visible = false, representative = occurrences[0], bestScore = repScore(representative);
    for (let i = 0; i < occurrences.length; i++) {
      const entry = occurrences[i];
      if (entry.origin === 'dom') hasDom = true;
      if (entry.playing) playing = true;
      if (entry.visible) visible = true;
      if (i > 0) {
        const score = repScore(entry);
        if (score > bestScore) { bestScore = score; representative = entry; }
      }
    }
    merged.discovery = hasDom ? 'current-dom' : 'loaded-history';
    merged.playing = playing;
    merged.visible = visible;
    for (const key of ['frameId','documentId','frameToken','elementToken','documentURL','videoRef','configRef','title','duration']) {
      delete merged[key];
      if (representative[key] !== undefined) merged[key]=representative[key];
    }
    delete merged.previewDataURL;
    merged.type = kindFor(merged);
    mergedList.push(merged);
  }
  const ordered = mergedList.sort((a,b) => priority(b,previousURLs)-priority(a,previousURLs));
  const items = ordered.slice(0,LIMIT), omitted = Math.max(0,ordered.length-LIMIT);
  if (omitted) notices.add(`${omitted}件を省略しました。再生中・表示中・現在のページ・新しい候補を優先して500件まで表示します。`);
  const currentURLs = new Set(items.map(item => item.url));
  const previousItems = [...new Map([...(state.previousItems || []),...(state.items || [])].map(item => [item.url,item])).values()]
    .filter(item => supportedCandidate(item) && !currentURLs.has(item.url)).slice(-PREVIOUS_LIMIT).map(item => ({...item,discovery:'previous'}));
  return {items,previousItems,videoElements:[...videoElements.values()].sort((a,b)=>videoPriority(b)-videoPriority(a)),frames:frames.slice(0,100),notices:[...notices],scanned:true,
    scan:{version:DISCOVERY_VERSION,sequence:(state.scan?.sequence || 0)+1,at:now,currentCount:items.length,previousCount:previousItems.length,omitted}};
}
