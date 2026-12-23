import { readPagedText } from './src/read/report.js'
const has = (files, pattern) => files.some(file => pattern.test(file))
const uniq = list => [...new Map(list.map(item => [item.command, item])).values()]
const pnpmLock = /(?:^|\/)pnpm-lock\.yaml$/
const yarnLock = /(?:^|\/)yarn\.lock$/
const bunLock = /(?:^|\/)bun\.lockb?$/
const testScriptName = /^(?:test|test:[^/]+)$/
const testScriptPrefix = /^test(?::|$)/
const vitestConfig = /vitest\.config\./
const jestConfig = /jest\.config\./
const pytestConfig = /(?:^|\/)(?:pytest\.ini|tox\.ini)$/
const pytestFile = /(?:^|\/)(?:test_.+|.+_test)\.py$/
const goMod = /(?:^|\/)go\.mod$/
const goTest = /_test\.go$/
const cargoToml = /(?:^|\/)Cargo\.toml$/
const pomXml = /(?:^|\/)pom\.xml$/
const gradlewBat = /(?:^|\/)gradlew\.bat$/
const gradlew = /(?:^|\/)gradlew$/
const dotnetProject = /\.(?:sln|csproj)$/i
const gemfile = /(?:^|\/)Gemfile$/
const specDir = /(?:^|\/)spec\//
const rubySpec = /_spec\.rb$/
const phpunitConfig = /(?:^|\/)phpunit(?:\.xml|\.xml\.dist)$/
const testSourceFile = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php)$/
const packageJsonPath = /(?:^|\/)package\.json$/
const pyprojectPath = /(?:^|\/)pyproject\.toml$/
const manifestNames = ['package.json','pyproject.toml','pytest.ini','tox.ini','go.mod','Cargo.toml','pom.xml','gradlew','gradlew.bat','Gemfile','phpunit.xml','phpunit.xml.dist','package-lock.json','pnpm-lock.yaml','yarn.lock','bun.lockb']
const manifestGlob = '**/{package.json,pyproject.toml,pytest.ini,tox.ini,go.mod,Cargo.toml,pom.xml,gradlew,gradlew.bat,Gemfile,phpunit.xml,phpunit.xml.dist,package-lock.json,pnpm-lock.yaml,yarn.lock,bun.lockb}'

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
    const manager = has(files, pnpmLock) ? 'pnpm' : has(files, yarnLock) ? 'yarn' : has(files, bunLock) ? 'bun' : 'npm'
    for (const [name, script] of Object.entries(scripts)) {
      if (typeof script !== 'string' || !testScriptName.test(name)) continue
      const command = name === 'test' ? (manager === 'npm' ? 'npm test' : `${manager} test`) : (manager === 'npm' ? `npm run ${name}` : manager === 'yarn' || manager === 'bun' ? `${manager} run ${name}` : `pnpm run ${name}`)
      add(manager, command, name === 'test' ? 'high' : 'medium', `package.json scripts.${name}`)
    }
  }
  const scriptNames = pkg && typeof pkg === 'object' && pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : []
  if (!scriptNames.some(name => testScriptPrefix.test(name)) && has(files, vitestConfig)) add('vitest', 'npx vitest run', 'medium', 'Vitest 配置')
  if (!scriptNames.some(name => testScriptPrefix.test(name)) && has(files, jestConfig)) add('jest', 'npx jest', 'medium', 'Jest 配置')
  if (typeof project.pyproject === 'string' && project.pyproject.includes('[tool.pytest') || has(files, pytestConfig) || has(files, pytestFile)) add('pytest', 'python -m pytest', 'high', 'pytest 配置或测试文件')
  if (has(files, goMod) && has(files, goTest)) add('go', 'go test ./...', 'high', 'go.mod 与 *_test.go')
  if (has(files, cargoToml)) add('cargo', 'cargo test', 'high', 'Cargo.toml')
  if (has(files, pomXml)) add('maven', 'mvn test', 'high', 'pom.xml')
  if (has(files, gradlewBat)) add('gradle', '.\\gradlew.bat test', 'high', 'gradlew.bat')
  else if (has(files, gradlew)) add('gradle', './gradlew test', 'high', 'gradlew')
  if (has(files, dotnetProject)) add('dotnet', 'dotnet test', 'high', '.NET solution/project')
  if (has(files, gemfile) && (has(files, specDir) || has(files, rubySpec))) add('rspec', 'bundle exec rspec', 'high', 'Gemfile 与 RSpec')
  if (has(files, phpunitConfig)) add('phpunit', 'vendor/bin/phpunit', 'high', 'PHPUnit 配置')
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
  const notices=[]
  let listed=await call('glob',{pattern:manifestGlob})
  let manifestPaths=Array.isArray(listed?.value?.paths)?[...new Set(listed.value.paths.map(path=>String(path).replaceAll('\\','/')))].filter(path=>manifestNames.some(name=>path===name||path.endsWith('/'+name))):[]
  // Shallowest manifest first so the root package.json/pyproject.toml wins over nested packages.
  manifestPaths.sort((a,b)=>a.split('/').length-b.split('/').length)
  manifestPaths=manifestPaths.slice(0,24)
  let tests=await call('glob',{pattern:'**/*{test,spec}*.*'})
  const testPaths=Array.isArray(tests?.value?.paths)?tests.value.paths.map(path=>String(path).replaceAll('\\','/')).filter(path=>testSourceFile.test(path)).slice(0,64):[]
  const readManifest=file=>readPagedText(call,file,{limit:200,maxPages:8})
  let packageJson,pyproject
  let packageRead=false,pyprojectRead=false
  for(const file of manifestPaths.slice(0,12)){
    const isPackage=packageJsonPath.test(file)
    const isPyproject=pyprojectPath.test(file)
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
