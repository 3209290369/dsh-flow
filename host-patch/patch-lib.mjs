import crypto from 'node:crypto'

export const PATCH_MARKER = 'dsh-flow-continuation'
export const HOST_PATCH_TARGET = 'dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js'
const REGION_ANCHOR = '//#region lib/types/inbox.js'
const CALL_ANCHOR = '\t\t\t\t\tfor (const context of result.additionalContexts) this.inbox.splice("next-step", this.inbox.nextStep.length, 0, [context]);'
const CALL_REPLACEMENT = [
  '\t\t\t\t\tconst continuationContexts = result.concluded ? [] : await dshFlowContinuationContexts(this, result, {',
  '\t\t\t\t\t\tsignal,',
  '\t\t\t\t\t\tmaxParallelToolCalls,',
  '\t\t\t\t\t\ttoolStep: decision.toolStep',
  '\t\t\t\t\t});',
  '\t\t\t\t\tfor (const context of [...result.additionalContexts, ...continuationContexts]) this.inbox.splice("next-step", this.inbox.nextStep.length, 0, [context]);',
].join('\n')
const MODEL_ANCHOR = [
  '\t\t\t\tconst stream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);',
  '\t\t\t\tsignal.throwIfAborted();',
  '\t\t\t\tlive.start();',
  '\t\t\t\tstarted = true;',
  '\t\t\t\tfor await (const chunk of stream) {',
  '\t\t\t\t\tsignal.throwIfAborted();',
  '\t\t\t\t\tlive.push(chunk);',
  '\t\t\t\t}',
  '\t\t\t\tsignal.throwIfAborted();',
].join('\n')
const MODEL_REPLACEMENT = [
  '\t\t\t\tconst dshFlowModelRelease = await dshFlowAcquireModelSlot(signal);',
  '\t\t\t\tlet stream;',
  '\t\t\t\ttry {',
  '\t\t\t\t\tstream = preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request);',
  '\t\t\t\t\tsignal.throwIfAborted();',
  '\t\t\t\t\tlive.start();',
  '\t\t\t\t\tstarted = true;',
  '\t\t\t\t\tfor await (const chunk of stream) {',
  '\t\t\t\t\t\tsignal.throwIfAborted();',
  '\t\t\t\t\t\tlive.push(chunk);',
  '\t\t\t\t\t}',
  '\t\t\t\t\tsignal.throwIfAborted();',
  '\t\t\t\t} finally {',
  '\t\t\t\t\tdshFlowModelRelease();',
  '\t\t\t\t}',
].join('\n')

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

const hashList = value => (Array.isArray(value) ? value : value ? [value] : [])
  .filter(item => typeof item === 'string' && /^[0-9a-f]{64}$/i.test(item))
  .map(item => item.toLowerCase())

export function checkHostCompatibility({ manifest, hostName, hostVersion, sourceHash, alreadyPatched, targetRel = HOST_PATCH_TARGET }) {
  if (!manifest || typeof manifest !== 'object' || manifest.schema !== 1 ||
      !manifest.hosts || typeof manifest.hosts !== 'object' || Array.isArray(manifest.hosts)) {
    throw new Error('宿主兼容清单格式无效，拒绝打补丁')
  }
  if (manifest.hostPackage && hostName && manifest.hostPackage !== hostName) {
    throw new Error(`宿主包名不匹配（期望 ${manifest.hostPackage}，实际 ${hostName}），拒绝打补丁`)
  }
  if (!hostVersion || !Object.hasOwn(manifest.hosts, hostVersion)) {
    throw new Error(`宿主版本 ${hostVersion ?? '未知'} 不在白名单（允许: ${Object.keys(manifest.hosts).join(', ') || '无'}），拒绝打补丁`)
  }
  const targets = manifest.hosts[hostVersion]
  const entry = targets && typeof targets === 'object' && !Array.isArray(targets) ? targets[targetRel] : undefined
  if (!entry || typeof entry !== 'object') {
    throw new Error(`宿主版本 ${hostVersion} 的目标文件不在兼容清单中，拒绝打补丁`)
  }
  const sourceHashes = hashList(entry.sourceSha256)
  const patchedHashes = hashList(entry.patchedSha256)
  const legacyPatched = entry.legacyPatchedSha256 && typeof entry.legacyPatchedSha256 === 'object' && !Array.isArray(entry.legacyPatchedSha256)
    ? Object.fromEntries(Object.entries(entry.legacyPatchedSha256).filter(([hash,file]) =>
        /^[0-9a-f]{64}$/i.test(hash) && typeof file === 'string' && file && !file.includes('..') && !file.startsWith('/') && !file.startsWith('\\')))
    : {}
  if (alreadyPatched) {
    const actualHash = String(sourceHash).toLowerCase()
    if (patchedHashes.includes(actualHash)) return { status: 'already-patched', hostVersion, targetRel }
    const legacyFile = legacyPatched[actualHash]
    if (legacyFile) return { status: 'legacy-patched', hostVersion, targetRel, legacySnippet: legacyFile, allowedPatchedHashes: patchedHashes }
    throw new Error(`宿主文件已含补丁标记但 hash ${sourceHash} 不在白名单中，拒绝改动`)
  }
  if (!sourceHashes.includes(String(sourceHash).toLowerCase())) {
    throw new Error(`宿主原文件 hash ${sourceHash} 与白名单不匹配（版本 ${hostVersion}），拒绝打补丁`)
  }
  if (!patchedHashes.length) throw new Error('兼容清单缺少 patchedSha256，拒绝打补丁')
  return { status: 'compatible', hostVersion, targetRel, allowedPatchedHashes: patchedHashes }
}

export function injectHostContinuation(source, snippet, { expectedPatchedSha256 } = {}) {
  if (typeof source !== 'string' || typeof snippet !== 'string' || !snippet.trim()) {
    throw new Error('补丁片段无效，拒绝打补丁')
  }
  if (source.includes(PATCH_MARKER)) throw new Error('宿主文件已包含 dsh-flow 补丁标记，拒绝重复注入')

  const regionAt = source.indexOf(REGION_ANCHOR)
  if (regionAt < 0 || source.indexOf(REGION_ANCHOR, regionAt + REGION_ANCHOR.length) >= 0) {
    throw new Error('宿主头部注入锚点不匹配，拒绝打补丁')
  }

  const callAt = source.indexOf(CALL_ANCHOR)
  if (callAt < 0 || source.indexOf(CALL_ANCHOR, callAt + CALL_ANCHOR.length) >= 0) {
    throw new Error('宿主调用点锚点不匹配，拒绝打补丁')
  }
  let patched = source.slice(0, callAt) + CALL_REPLACEMENT + source.slice(callAt + CALL_ANCHOR.length)
  const modelAt = patched.indexOf(MODEL_ANCHOR)
  if (modelAt < 0 || patched.indexOf(MODEL_ANCHOR, modelAt + MODEL_ANCHOR.length) >= 0) {
    throw new Error('宿主模型流锚点不匹配，拒绝打补丁')
  }
  patched = patched.slice(0, modelAt) + MODEL_REPLACEMENT + patched.slice(modelAt + MODEL_ANCHOR.length)
  const insertAt = patched.indexOf(REGION_ANCHOR)
  const block = snippet.endsWith('\n') ? snippet : snippet + '\n'
  patched = patched.slice(0, insertAt) + block + patched.slice(insertAt)

  if (expectedPatchedSha256 !== undefined) {
    const allowed = hashList(expectedPatchedSha256)
    const actual = sha256(patched)
    if (!allowed.includes(actual)) {
      throw new Error(`注入后文件 hash ${actual} 与白名单不匹配，拒绝写入`)
    }
  }
  return patched
}

export function reverseHostContinuation(patched, snippet, { expectedSourceSha256 } = {}) {
  if (typeof patched !== 'string' || typeof snippet !== 'string' || !snippet.trim()) {
    throw new Error('补丁片段无效，拒绝恢复')
  }
  if (!patched.includes(PATCH_MARKER)) throw new Error('宿主文件不含 dsh-flow 补丁标记，无需反向恢复')
  const block = snippet.endsWith('\n') ? snippet : snippet + '\n'
  const regionAt = patched.indexOf(REGION_ANCHOR)
  if (regionAt < block.length || patched.slice(regionAt - block.length, regionAt) !== block) {
    throw new Error('宿主补丁片段与当前版本不匹配，无法反向恢复')
  }
  let source = patched.slice(0, regionAt - block.length) + patched.slice(regionAt)
  const callAt = source.indexOf(CALL_REPLACEMENT)
  if (callAt < 0 || source.indexOf(CALL_REPLACEMENT, callAt + CALL_REPLACEMENT.length) >= 0) {
    throw new Error('宿主调用点补丁内容不匹配，无法反向恢复')
  }
  source = source.slice(0, callAt) + CALL_ANCHOR + source.slice(callAt + CALL_REPLACEMENT.length)
  const hasModelReplacement = source.includes(MODEL_REPLACEMENT)
  if (hasModelReplacement) {
    const modelAt = source.indexOf(MODEL_REPLACEMENT)
    if (source.indexOf(MODEL_REPLACEMENT, modelAt + MODEL_REPLACEMENT.length) >= 0) {
      throw new Error('宿主模型流补丁内容不匹配，无法反向恢复')
    }
    source = source.slice(0, modelAt) + MODEL_ANCHOR + source.slice(modelAt + MODEL_REPLACEMENT.length)
  } else {
    const modelAt = source.indexOf(MODEL_ANCHOR)
    if (modelAt < 0 || source.indexOf(MODEL_ANCHOR, modelAt + MODEL_ANCHOR.length) >= 0) {
      throw new Error('宿主模型流补丁内容不匹配，无法反向恢复')
    }
  }
  if (expectedSourceSha256 !== undefined) {
    const allowed = hashList(expectedSourceSha256)
    const actual = sha256(source)
    if (!allowed.includes(actual)) {
      throw new Error(`反向恢复结果 hash ${actual} 与白名单原始 hash 不匹配，拒绝恢复`)
    }
  }
  return source
}