// Host-side control endpoint for the Plugins detail page action.
// GET  /dsh-flow/host-patch  -> status (patch present / clean + live runtime stats)
// POST /dsh-flow/host-patch  -> {action:'restore'} restores app.asar from the verified backup.
// The plugin's enhanced features now run live, so restoring never needs a DSH restart.
import { modelConcurrencyStats } from './host-runtime.js'

export const HOST_PATCH_ROUTE='/dsh-flow/host-patch'

function json(res,status,payload){
  const body=JSON.stringify(payload)
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Content-Length':Buffer.byteLength(body)})
  res.end(body)
}

async function readJsonBody(req,limit=4096){
  const chunks=[];let size=0
  for await(const chunk of req){
    size+=chunk.length
    if(size>limit)throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if(!chunks.length)return {}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{throw new Error('请求格式不正确')}
}

function patchedFromDryRun(info){
  if(!info||info.ok===false)return false
  if(info.reason==='not-patched'||info.skipped)return false
  if(info.restored===true)return false
  return info.wouldRestore===true||info.patched===true||info.restore===true
}

export function createHostPatchHandler(options={}){
  const restore=options.restore ?? (async()=>{
    const mod=await import('./host-patch/reapply-host-patch.mjs')
    return mod.restoreHostPatch({})
  })
  const dryRun=options.dryRun ?? (async()=>{
    const mod=await import('./host-patch/reapply-host-patch.mjs')
    return mod.restoreHostPatch({dryRun:true})
  })
  const pendingInfo=options.pendingInfo ?? (async()=>{
    const mod=await import('./host-patch/reapply-host-patch.mjs')
    return mod.readPendingRestore(mod.defaultStatePath())
  })
  const clearPending=options.clearPending ?? (async()=>{
    const mod=await import('./host-patch/reapply-host-patch.mjs')
    mod.clearPendingRestore(mod.defaultStatePath())
  })
  const defer=options.defer ?? (async()=>{
    const mod=await import('./host-patch/reapply-host-patch.mjs')
    return mod.scheduleDeferredRestore({waitPid:process.pid,statePath:mod.defaultStatePath()})
  })

  return async function hostPatchHandler(req,res){
    try{
      if(req.method==='GET'){
        let pending=null
        try{pending=await pendingInfo()}catch{}
        let info
        try{info=await dryRun()}
        catch(error){
          return json(res,200,{ok:false,patched:false,error:String(error?.message??error),
            message:'无法检测宿主状态：'+String(error?.message??error),
            live:{streaming:true,continuation:true,modelConcurrency:modelConcurrencyStats()},requiresRestart:false})
        }
        const patched=patchedFromDryRun(info)
        if(!patched&&pending){try{await clearPending()}catch{};pending=null}
        if(patched&&pending){
          if(pending.error){
            return json(res,200,{ok:true,patched:true,pendingRestore:true,error:pending.error,
              message:'自动回滚未完成：'+String(pending.error),
              live:{streaming:true,continuation:true,modelConcurrency:modelConcurrencyStats()},requiresRestart:false})
          }
          return json(res,200,{
            ok:true,patched:true,pendingRestore:true,archive:info?.archive,hostVersion:info?.hostVersion,
            message:'已安排回滚：关闭 DSH 后将自动还原 app.asar；运行时增强已立即生效，无需手动操作。',
            live:{streaming:true,continuation:true,modelConcurrency:modelConcurrencyStats()},requiresRestart:false,
          })
        }
        return json(res,200,{
          ok:true,
          patched,
          archive:info?.archive,
          hostVersion:info?.hostVersion,
          message:patched
            ? '检测到旧版宿主补丁，可一键回滚；回滚立即生效，无需重启 DSH。'
            : '宿主文件干净，插件增强能力由运行时直接提供，无需补丁或重启。',
          live:{streaming:true,continuation:true,modelConcurrency:modelConcurrencyStats()},
          requiresRestart:false,
        })
      }
      if(req.method==='POST'){
        let body
        try{body=await readJsonBody(req)}
        catch(error){return json(res,400,{ok:false,error:String(error?.message??error)})}
        if(body?.action!=='restore')return json(res,400,{ok:false,error:'仅支持 action=restore'})
        const deferOnWindows=options.deferOnWindows ?? (process.platform==='win32' && !!process.versions?.electron)
        if(deferOnWindows){
          try{
            const queued=await defer()
            return json(res,200,{ok:true,patched:true,pendingRestore:true,helperPid:queued?.helperPid,
              requiresRestart:false,
              message:'已安排回滚：关闭 DSH 后将自动还原 app.asar；运行时增强已立即生效，无需手动操作。'})
          }catch(deferError){
            return json(res,500,{ok:false,patched:true,error:String(deferError?.message??deferError),
              message:'无法安排退出后自动回滚：'+String(deferError?.message??deferError)})
          }
        }
        let result
        try{result=await restore()}
        catch(error){
          const message=String(error?.message??error)
          if(/EPERM|EBUSY|EACCES|原子替换|占用/.test(message)){
            try{
              const queued=await defer()
              return json(res,200,{ok:true,patched:true,pendingRestore:true,helperPid:queued?.helperPid,
                requiresRestart:false,
                message:'已安排回滚：关闭 DSH 后将自动还原 app.asar；运行时增强已立即生效，无需手动操作。'})
            }catch(deferError){
              return json(res,500,{ok:false,patched:true,error:message,
                message:'回滚失败，且无法安排退出后自动回滚：'+String(deferError?.message??deferError)})
            }
          }
          return json(res,500,{ok:false,patched:true,error:message,
            message:'回滚失败：'+message})
        }
        if(result?.skipped){
          if(result.reason==='not-patched'){
            return json(res,200,{ok:true,patched:false,skipped:'not-patched',requiresRestart:false,
              message:'宿主文件本来就是干净的，无需回滚。'})
          }
          if(result.reason==='locked'){
            return json(res,409,{ok:false,retry:true,patched:true,skipped:'locked',requiresRestart:false,
              message:'另一个宿主补丁操作正在进行，请稍后重试。'})
          }
          return json(res,200,{ok:true,patched:false,skipped:result.reason,requiresRestart:false,
            message:'无需回滚：'+String(result.reason??'')})
        }
        if(result?.ok===false)return json(res,500,{ok:false,patched:true,error:result.error??'restore failed',
          message:'回滚失败：'+String(result.error??'未知错误')})
        return json(res,200,{ok:true,patched:false,restored:true,archive:result?.archive,hostVersion:result?.hostVersion,
          requiresRestart:false,message:'已还原宿主 app.asar。运行时增强立即生效，无需重启 DSH。'})
      }
      res.setHeader?.('Allow','GET, POST')
      return json(res,405,{ok:false,error:'method not allowed'})
    }catch(error){
      try{json(res,500,{ok:false,error:String(error?.message??error)})}catch{}
    }
  }
}

export function registerHostPatchControl(ctx){
  let attached=false
  let stopped=false
  let unregister
  const remove=()=>{
    if(typeof unregister!=='function')return
    const dispose=unregister
    unregister=undefined
    try{dispose()}catch{}
  }
  const attach=scope=>{
    if(attached||stopped)return
    let server
    try{server=scope?.webServer}catch{}
    if(!server){try{server=scope&&typeof scope.get==='function'?scope.get('webServer'):undefined}catch{}}
    if(typeof server?.register!=='function')return
    const register=()=>{
      const dispose=server.register({kind:'exact',path:HOST_PATCH_ROUTE,handler:createHostPatchHandler()})
      const cleanup=typeof dispose==='function'?dispose:()=>{try{dispose?.dispose?.()}catch{}}
      let done=false
      const off=()=>{
        if(done)return
        done=true
        try{cleanup()}catch{}
      }
      unregister=off
      return off
    }
    attached=true
    try{
      if(typeof scope.effect==='function'){scope.effect(register,'dsh-flow: host patch control');return}
    }catch{}
    try{
      if(typeof ctx?.effect==='function'){ctx.effect(register,'dsh-flow: host patch control');return}
    }catch{}
    register()
  }
  // Cordis inject waits until the optional webServer service is available.
  // Strict test contexts may not expose ctx.inject; fall back to ctx.get().
  try{
    if(ctx&&typeof ctx.inject==='function'){ctx.inject(['webServer'],attach);return ()=>{stopped=true;remove()}}
  }catch{}
  attach(ctx)
  return ()=>{stopped=true;remove()}
}