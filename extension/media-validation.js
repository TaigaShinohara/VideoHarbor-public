// The top-level transport validation budget is shared by init/segments and
// both tracks. The mux separately bounds all nested boxes in its own pass;
// the same input is not double-charged across these two validation phases.
export const MEDIA_BOX_LIMIT = 250000;
export const createMediaBudget = () => ({boxes:0});
const fail = message => {throw new Error(message);};

// Common Encryption can be signalled only inside moov/moof, without any playlist
// key tag or DRM attribute. Such media is refused, never decrypted or copied.
const code = name => [...name].reduce((n,char)=>n*256+char.charCodeAt(0),0);
const CONTAINERS = new Set(['moov','trak','mdia','minf','stbl','moof','traf'].map(code));
const PROTECTED = new Set(['encv','enca','enct','encs','sinf','senc'].map(code));
const VIDEO_ENTRIES = new Set(['avc1','avc3','hvc1','hev1','av01','vp09','mp4v'].map(code));
const AUDIO_ENTRIES = new Set(['mp4a','Opus','ac-3','ec-3','fLaC'].map(code));
const STSD = code('stsd');
function assertUnprotected(view,start,end,budget,depth=0,parent=0) {
  for(let at=start;end-at>=8;) {
    // Nested boxes have their own bound; the shared budget counts top-level ones.
    if(++budget.boxes>MEDIA_BOX_LIMIT)fail('MP4のボックス数が多すぎます（合計最大250000件）。');
    let size=view.getUint32(at),header=8;
    const type=view.getUint32(at+4);
    if(size===1 && end-at>=16){size=Number(view.getBigUint64(at+8));header=16;}
    else if(size===0)size=end-at;
    // Malformed nested data is left to the existing structural checks/players.
    if(size<header || size>end-at)return;
    if(PROTECTED.has(type))fail('暗号化・保護されたMP4は保存できません。');
    const data=at+header,next=at+size;
    if(depth<8) {
      if(CONTAINERS.has(type))assertUnprotected(view,data,next,budget,depth+1,type);
      else if(type===STSD)assertUnprotected(view,data+8,next,budget,depth+1,type);
      else if(parent===STSD && VIDEO_ENTRIES.has(type))assertUnprotected(view,data+78,next,budget,depth+1);
      else if(parent===STSD && AUDIO_ENTRIES.has(type))assertUnprotected(view,data+28,next,budget,depth+1);
    }
    at=next;
  }
}

export function validateMediaSegment(bytes,extension,init,budget=createMediaBudget()) {
  if(!(bytes instanceof Uint8Array) || !bytes.length)fail('空の動画区間が返されました。');
  if(bytes.length>268435456)fail('保存データが容量上限を超えます。');
  if(!budget || !Number.isSafeInteger(budget.boxes) || budget.boxes<0 || budget.boxes>MEDIA_BOX_LIMIT)fail('動画の構造上限が不正です。');
  if(extension==='ts') {
    if(bytes.length%188 || bytes[0]!==0x47)fail('このHLSの動画形式には未対応です。TSとして保存できないため中断しました。');
    for(let at=0;at<bytes.length;at+=188) {
      if(bytes[at]!==0x47)fail('TSの動画区間が壊れています。');
      // transport_scrambling_control: encrypted without any playlist key tag.
      if(bytes[at+3]&0xc0)fail('暗号化されたTSは保存できません。');
    }
    return bytes;
  }
  if(extension!=='mp4')fail('動画の形式に対応していません。');
  // 'protection' checks a page-owned file without imposing a transport layout.
  if(init==='protection') {
    assertUnprotected(new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength),0,bytes.length,{boxes:0});
    return bytes;
  }
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let at=0,seen=0;
  while(at<bytes.length) {
    if(budget.boxes>=MEDIA_BOX_LIMIT)fail('MP4のボックス数が多すぎます（合計最大250000件）。');
    budget.boxes++;
    if(bytes.length-at<8)fail('MP4の動画区間が途中で終わっています。');
    let size=view.getUint32(at),header=8;
    const type=view.getUint32(at+4);
    if(size===1) {
      if(bytes.length-at<16)fail('MP4の動画区間が途中で終わっています。');
      const large=view.getBigUint64(at+8);
      if(large>BigInt(bytes.length-at))fail('MP4の動画区間が壊れています。');
      size=Number(large);header=16;
    } else if(size===0)size=bytes.length-at;
    if(size<header || size>bytes.length-at)fail('MP4の動画区間が壊れています。');
    // Retain only required presence bits, including when unknown boxes occur.
    if(type===0x66747970)seen|=1; // ftyp
    else if(type===0x6d6f6f76)seen|=2; // moov
    else if(type===0x6d6f6f66)seen|=4; // moof
    else if(type===0x6d646174)seen|=8; // mdat
    at+=size;
  }
  if(init==='file' ? (seen&10)!==10 : init ? (seen&3)!==3 || Boolean(seen&4) : (seen&12)!==12 || Boolean(seen&2))fail('このMP4構成には未対応です。形式を変えて保存できないため中断しました。');
  assertUnprotected(view,0,bytes.length,{boxes:0});
  return bytes;
}
