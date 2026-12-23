export const testCommandPattern = /^(?:npm (?:run )?test(?::[\w.:-]+)?|pnpm (?:run )?test(?::[\w.:-]+)?|yarn test(?::[\w.:-]+)?|bun (?:run )?test(?::[\w.:-]+)?|deno test|node (?:--experimental-strip-types )?--test|(?:npx |pnpm exec )?(?:vitest(?: run)?|jest|mocha|c8|nyc)|pytest|python -m pytest|coverage run -m pytest|go test|cargo test|dotnet test|swift test|flutter test|dart test|phpunit|vendor\/bin\/phpunit|rspec|bundle exec rspec|mvn test|(?:\.\/|\.\\)?gradlew(?:\.bat)? test|Invoke-Pester)(?:\s|$)/i

// Shell metacharacters and expression/grouping syntax are rejected up front.
// None of the supported test runners need quotes, substitution, redirection,
// pipes, braces, brackets or PowerShell subexpressions in a plan command.
const shellSyntax = /[\u0000-\u001f\u007f;&|`<>$(){}@'"!%^#,\[\]]/
const homeExpansion = /(?:^|\s)~(?:[\\/]|\s|$)/
const restrictedFlags = /(?:^|\s)(?:--(?:import|require|loader|experimental-loader|preload|eval|print|env-file|inspect(?:-brk|-wait)?|test-reporter-destination)(?:\s|=|$)|--(?:help|version|collect-only|list|dry-run|watch(?:All)?|ui|looponfail)\b)/i
const shortWatch = /(?:^|\s)-w(?:\s|=|$)/i
const unsafeGlob = /(?:^|\s)(?:[*?]|-[^\s]*[*?])/
const nodeFlags = new Set(['--test', '--experimental-strip-types', '--experimental-test-coverage', '--no-warnings', '--test-force-exit', '--test-only'])
const builtinReporters = new Set(['spec', 'dot', 'tap', 'junit', 'lcov'])
const nodeIsolationModes = new Set(['none', 'process'])
const wrapperPattern = /^(?:(?:npx|pnpm exec)\s+)?(?:c8|nyc)(?:\s+--?[a-z0-9-]+(?:=\S+)?)*\s+(.+)$/i
const whitespaceSplit = /\s+/
const safeNodePathChars = /^[\p{L}\p{N}_.\-/\\*?]+$/u
const rootedNodePath = /^(?:[a-z]:|[\\/])/i
const parentTraversal = /(?:^|[\\/])\.\.(?:[\\/]|$)/
const nodeIsolationFlag = /^--test-isolation=(?:none|process)$/
const nodeConcurrencyFlag = /^--test-concurrency=[1-9]\d*$/
const nodeTimeoutFlag = /^--test-timeout=\d+$/
const nodeNamePatternFlag = /^--test-name-pattern=/
const nodeReporterFlag = /^--test-reporter=(?:spec|dot|tap|junit|lcov)$/i
const nodeReporterToken = /^--test-reporter$/i
const nodeFlagWithValue = /^--test-(?:isolation|concurrency|timeout|name-pattern)$/i
const positiveInteger = /^[1-9]\d*$/
const nonNegativeInteger = /^\d+$/
const wrapperCommand = /^(?:(?:npx|pnpm exec)\s+)?(?:c8|nyc)(?:\s|$)/i
const wrapperEvalFlag = /\s-(?:e|p|r)(?:\s|=|$)/i
const nodeCommand = /^node(?:\s|$)/i
const jsRunner = /^(?:npm|pnpm|yarn|bun|npx\s|pnpm\s+exec|vitest|jest|mocha|c8|nyc)\b/i
const pythonRunner = /^(?:pytest|python -m pytest|coverage run -m pytest)\b/i
const nodeEnvFlag = /(?:^|\s)-[ep](?:\s|=|$)/
const nodeRequireFlag = /(?:^|\s)-r(?:\s|=|$)/
const testReporterValue = /--test-reporter(?:=|\s+)(\S+)/i
const testReporterOnlyFlag = /(?:^|\s)--test-reporter(?:\s*$)/i

function safeNodePath(value) {
  return safeNodePathChars.test(value) && !rootedNodePath.test(value) && !parentTraversal.test(value)
}

function validNodeTest(command) {
  const tokens = command.trim().split(whitespaceSplit)
  if (tokens[0]?.toLowerCase() !== 'node') return false
  let hasTest = false
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i], lower = token.toLowerCase()
    if (nodeFlags.has(lower)) {
      if (lower === '--test') hasTest = true
      continue
    }
    if (nodeIsolationFlag.test(lower) || nodeConcurrencyFlag.test(lower) ||
        nodeTimeoutFlag.test(lower) || nodeNamePatternFlag.test(token)) continue
    if (nodeReporterFlag.test(token)) continue
    if (nodeReporterToken.test(token)) {
      const reporter = tokens[++i]?.toLowerCase()
      if (!builtinReporters.has(reporter ?? '')) return false
      continue
    }
    if (nodeFlagWithValue.test(token)) {
      const value = tokens[++i]
      if (!value || value.startsWith('-')) return false
      if (lower === '--test-isolation' && !nodeIsolationModes.has(value.toLowerCase())) return false
      if (lower === '--test-concurrency' && !positiveInteger.test(value)) return false
      if (lower === '--test-timeout' && !nonNegativeInteger.test(value)) return false
      continue
    }
    if (token.startsWith('-') || !safeNodePath(token)) return false
  }
  return hasTest
}

function validateTestCommand(command, depth = 0) {
  if (typeof command !== 'string' || command.length < 1 || command.length > 300 || shellSyntax.test(command) || homeExpansion.test(command)) return false
  if (restrictedFlags.test(command) || shortWatch.test(command) || unsafeGlob.test(command)) return false
  const trimmed = command.trim()
  if (wrapperCommand.test(trimmed)) {
    if (depth >= 2 || wrapperEvalFlag.test(trimmed)) return false
    const inner = wrapperPattern.exec(trimmed)?.[1]
    return !!inner && validateTestCommand(inner, depth + 1)
  }
  if (nodeCommand.test(trimmed)) return validNodeTest(trimmed)
  if (!testCommandPattern.test(trimmed)) return false
  const jsRunnerCommand = jsRunner.test(trimmed)
  const pythonRunnerCommand = pythonRunner.test(trimmed)
  if ((jsRunnerCommand || pythonRunnerCommand) && nodeEnvFlag.test(trimmed)) return false
  if (jsRunnerCommand && nodeRequireFlag.test(trimmed)) return false
  const reporter = testReporterValue.exec(trimmed)
  if (reporter && !builtinReporters.has(reporter[1].toLowerCase())) return false
  if (testReporterOnlyFlag.test(trimmed)) return false
  return true
}

export function validTestCommand(command) {
  return validateTestCommand(command)
}