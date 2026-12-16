export const testCommandPattern = /^(?:npm (?:run )?test(?::[\w.:-]+)?|pnpm (?:run )?test(?::[\w.:-]+)?|yarn test(?::[\w.:-]+)?|bun (?:run )?test(?::[\w.:-]+)?|deno test|node (?:--experimental-strip-types )?--test|(?:npx |pnpm exec )?(?:vitest(?: run)?|jest|mocha|c8|nyc)|pytest|python -m pytest|coverage run -m pytest|go test|cargo test|dotnet test|swift test|flutter test|dart test|phpunit|vendor\/bin\/phpunit|rspec|bundle exec rspec|mvn test|(?:\.\/|\.\\)?gradlew(?:\.bat)? test|Invoke-Pester)(?:\s|$)/i
export function validTestCommand(command) {
  const nodeTest=typeof command==='string'&&/^node(?:\s+--[a-z0-9-]+(?:=\S+)?)*\s+--test(?:\s|$)/i.test(command)
  return typeof command==='string'&&command.length>=1&&command.length<=300&&(testCommandPattern.test(command)||nodeTest)&&
    !/[;&|`\r\n<>$]|--(?:help|version|collect-only|list|dry-run)\b/i.test(command)
}
