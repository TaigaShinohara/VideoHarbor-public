// Bound a wait without claiming that the underlying browser API was cancelled.
export function operationWait(promise,{signal,timeout=10000}={}) {
  return new Promise((resolve,reject)=>{
    let timer;
    const abort=()=>finish(new DOMException('処理を停止しました。','AbortError'));
    const finish=(error,value)=>{
      clearTimeout(timer);signal?.removeEventListener('abort',abort);
      error ? reject(error) : resolve(value);
    };
    Promise.resolve(promise).then(value=>finish(null,value),error=>finish(error || new Error('処理に失敗しました。')));
    signal?.addEventListener('abort',abort,{once:true});
    timer=setTimeout(()=>finish(new Error('応答に時間がかかりすぎたため停止しました。もう一度お試しください。')),timeout);
    if(signal?.aborted)abort();
  });
}

// A distribution server that stops responding must not leave a save running forever.
export const IDLE_TIMEOUT = 30000;
export async function responseWithin(fetchResource,url,options,timeout=IDLE_TIMEOUT) {
  const request=Promise.resolve(fetchResource(url,options));
  try {return await operationWait(request,{signal:options.signal,timeout});}
  catch(error) {
    // A response arriving after the wait ended is not read by anyone.
    request.then(response=>response?.body?.cancel()).catch(()=>{});
    throw error;
  }
}
