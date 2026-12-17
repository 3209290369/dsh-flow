// Live DSH host streaming: publish incremental single-call progressive items
// directly on the agent event bus. No app.asar modification is required; the
// legacy patched bridge is still used when an older host patch is loaded.
export const HOST_STREAM_BRIDGE_KEY=Symbol.for('dsh-flow.host.bridge')

export function hostStreamBridge(){
  const bridge=globalThis[HOST_STREAM_BRIDGE_KEY]
  return bridge&&bridge.version>=2&&typeof bridge.publish==='function'?bridge:null
}

export function hostStreamingAvailable(){
  // Set DSH_FLOW_HOST_SINGLE_CALL=0 to prefer the cursor path, which returns
  // the first completed file to the model sooner at the cost of extra steps.
  return process.env.DSH_FLOW_HOST_SINGLE_CALL!=='0'
}

export function publishHostStreamItem(agent,callId,event){
  const payload={type:'item',...event}
  const bridge=hostStreamBridge()
  if(bridge){
    try{bridge.publish(agent,callId,payload);return true}catch{}
  }
  // Runtime fallback: DSH renders tools/stream events directly from the agent
  // dispatcher, so the plugin can publish them without a host patch.
  try{
    if(typeof agent?.dispatch?.emit!=='function')return false
    agent.dispatch.emit('tools/stream',{agent,callId,tool:'flow_read',...payload})
    return true
  }catch{return false}
}