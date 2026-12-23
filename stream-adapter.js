// Optional future DSH host contract:
// tools.executeStream(request) -> AsyncIterable<{callId,delta?|result?,final?}>
// Complete result chunks remain compatible with tools.execute; delta chunks are
// surfaced separately so the current DSH contract can keep using cursors.
import { asArray } from './guards.js'
export function supportsToolStream(tools) {
  return typeof tools?.executeStream==='function'
}

export async function* executeToolStream(tools,request) {
  if(!supportsToolStream(tools)){
    const response=await tools.execute(request)
    for(const row of asArray(response?.results))yield {callId:row.callId,result:row.result,final:true,source:'batch'}
    return
  }
  const stream=tools.executeStream(request)
  if(!stream||typeof stream[Symbol.asyncIterator]!=='function')throw Error('DSH executeStream 必须返回 AsyncIterable。')
  const partial=new Map()
  for await(const chunk of stream){
    if(!chunk||typeof chunk.callId!=='string')throw Error('DSH 流式结果缺少 callId。')
    if(typeof chunk.delta==='string'){
      const text=(partial.get(chunk.callId)??'')+chunk.delta
      partial.set(chunk.callId,text)
      yield {callId:chunk.callId,text,partial:true,final:chunk.final===true,source:'delta'}
    }
    if(chunk.result!==undefined)yield {callId:chunk.callId,result:chunk.result,partial:false,final:chunk.final!==false,source:'result'}
  }
}
