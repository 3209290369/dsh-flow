import { asArray } from './guards.js'
const has = (files, pattern) => files.some(file => pattern.test(file))
const uniq = list => [...new Map(list.map(item => [item.command, item])).values()]

export function detectTestRunners(project = {}) {
  const files = Array.isArray(project.files) ? project.files.map(file => String(file).replaceAll('\\','/')) : []
  const candidates = []
  const warnings = []
  const add = (runner, command, confidence, reason) => candidates.push({runner, command, confidence, reason})
  let pkg
  if (project.packageJson) {
    try { pkg = JSON.parse(project.packageJson) } catch { warnings.push('package.json 无法解析') }
  }
  if (pkg && typeof pkg === 'object') {
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
    const manager = has(files, /(?:^|\/)pnpm-lock\.yaml$/) ? 'pnpm' : has(files, /(?:^|\/)yarn\.lock$/) ? 'yarn' : has(files, /(?:^|\/)bun\.lockb?$/) ? 'bun' : 'npm'
    for (const [name, script] of Object.entries(scripts)) {
      if (typeof script !== 'string' || !/^(?:test|test:[^/]+)$/.test(name)) continue
      const command = name === 'test' ? (manager === 'npm' ? 'npm test' : `${manager} test`) : (manager === 'npm' ? `npm run ${name}` : manager === 'yarn' || manager === 'bun' ? `${manager} run ${name}` : `pnpm run ${name}`)
      add(manager, command, name === 'test' ? 'high' : 'medium', `package.json scripts.${name}`)
    }
  }
  const scriptNames = pkg && typeof pkg === 'object' && pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : []
  if (!scriptNames.some(name => /^test(?::|$)/.test(name)) && has(files, /vitest\.config\./)) add('vitest', 'npx vitest run', 'medium', 'Vitest 配置')
  if (!scriptNames.some(name => /^test(?::|$)/.test(name)) && has(files, /jest\.config\./)) add('jest', 'npx jest', 'medium', 'Jest 配置')
  if (typeof project.pyproject === 'string' && project.pyproject.includes('[tool.pytest') || has(files, /(?:^|\/)(?:pytest\.ini|tox\.ini)$/) || has(files, /(?:^|\/)(?:test_.+|.+_test)\.py$/)) add('pytest', 'python -m pytest', 'high', 'pytest 配置或测试文件')
  if (has(files, /(?:^|\/)go\.mod$/) && has(files, /_test\.go$/)) add('go', 'go test ./...', 'high', 'go.mod 与 *_test.go')
  if (has(files, /(?:^|\/)Cargo\.toml$/)) add('cargo', 'cargo test', 'high', 'Cargo.toml')
  if (has(files, /(?:^|\/)pom\.xml$/)) add('maven', 'mvn test', 'high', 'pom.xml')
  if (has(files, /(?:^|\/)gradlew\.bat$/)) add('gradle', '.\\gradlew.bat test', 'high', 'gradlew.bat')
  else if (has(files, /(?:^|\/)gradlew$/)) add('gradle', './gradlew test', 'high', 'gradlew')
  if (has(files, /\.(?:sln|csproj)$/i)) add('dotnet', 'dotnet test', 'high', '.NET solution/project')
  if (has(files, /(?:^|\/)Gemfile$/) && (has(files, /(?:^|\/)spec\//) || has(files, /_spec\.rb$/))) add('rspec', 'bundle exec rspec', 'high', 'Gemfile 与 RSpec')
  if (has(files, /(?:^|\/)phpunit(?:\.xml|\.xml\.dist)$/)) add('phpunit', 'vendor/bin/phpunit', 'high', 'PHPUnit 配置')
  const unique = uniq(candidates.filter(item => item.command))
  const high = unique.filter(item => item.confidence === 'high')
  return {
    candidates: unique,
    command: high.length === 1 ? high[0].command : undefined,
    ambiguous: unique.length > 1,
    unavailable: unique.length === 0,
    warnings
  }
}

export async function detectProjectRunners(tools,agent,signal) {
  if(!tools?.execute)return {candidates:[],ambiguous:false,unavailable:true,warnings:['没有工具执行接口']}
  const call=async(name,args)=>{
    signal?.throwIfAborted();const id='flow-runner-'+Math.random().toString(36).slice(2)
    const response=await tools.execute({agent,signal,calls:[{id,name,arguments:JSON.stringify(args)}]})
    const row=response?.results?.[0];if(row?.callId!==id||row.result?.isError)return undefined
    return row.result
  }
  const names=['package.json','pyproject.toml','pytest.ini','tox.ini','go.mod','Cargo.toml','pom.xml','gradlew','gradlew.bat','Gemfile','phpunit.xml','phpunit.xml.dist','package-lock.json','pnpm-lock.yaml','yarn.lock','bun.lockb']
  const notices=[]
  let listed=await call('glob',{pattern:'**/{package.json,pyproject.toml,pytest.ini,tox.ini,go.mod,Cargo.toml,pom.xml,gradlew,gradlew.bat,Gemfile,phpunit.xml,phpunit.xml.dist,package-lock.json,pnpm-lock.yaml,yarn.lock,bun.lockb}'})
  let manifestPaths=Array.isArray(listed?.value?.paths)?[...new Set(listed.value.paths.map(path=>String(path).replaceAll('\\','/')))].filter(path=>names.some(name=>path===name||path.endsWith('/'+name))):[]
  // Shallowest manifest first so the root package.json/pyproject.toml wins over nested packages.
  manifestPaths.sort((a,b)=>a.split('/').length-b.split('/').length)
  manifestPaths=manifestPaths.slice(0,24)
  let tests=await call('glob',{pattern:'**/*{test,spec}*.*'})
  const testPaths=Array.isArray(tests?.value?.paths)?tests.value.paths.map(path=>String(path).replaceAll('\\','/')).filter(path=>/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php)$/.test(path)).slice(0,64):[]
  const stripReadPage=text=>text
    .replace(/^\d+:\s?/gm,'')
    .replace(/\n?\((?:Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.|End of file - total \d+ lines)\)\s*$/i,'')
  const readManifest=async file=>{
    const parts=[]
    let offset=1
    for(let page=0;page<8;page++){
      const result=await call('read',{file_path:file,limit:200,offset})
      if(!result)return undefined
      const raw=asArray(result?.content).filter(item=>item.type==='text').map(item=>item.text).join('\n')
      const unwrapped=/^<path>[^\r\n]+<\/path>\r?\n<type>file<\/type>\r?\n<content>\r?\n([\s\S]*)\r?\n<\/content>\s*$/.exec(raw)?.[1]??raw
      const next=/Use offset=(\d+) to continue\.\)\s*$/i.exec(unwrapped)?.[1]
      parts.push(stripReadPage(unwrapped))
      if(!next||Number(next)<=offset)break
      offset=Number(next)
    }
    return parts.join('\n')
  }
  let packageJson,pyproject
  let packageRead=false,pyprojectRead=false
  for(const file of manifestPaths.slice(0,12)){
    const isPackage=/(?:^|\/)package\.json$/.test(file)
    const isPyproject=/(?:^|\/)pyproject\.toml$/.test(file)
    if(!isPackage&&!isPyproject)continue
    if((isPackage&&packageRead)||(isPyproject&&pyprojectRead))continue
    const text=await readManifest(file)
    if(text===undefined){notices.push(`${file} 读取失败`);continue}
    if(isPackage){packageJson=text;packageRead=true}
    else{pyproject=text;pyprojectRead=true}
  }
  if(!manifestPaths.length)notices.push('未发现项目测试清单')
  const detected=detectTestRunners({files:[...manifestPaths,...testPaths],packageJson,pyproject})
  return {...detected,warnings:[...notices,...(detected.warnings??[])]}
}
