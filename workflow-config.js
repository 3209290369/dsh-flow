export const filePattern = /^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:txt|md|mdx|csv|tsv|json|jsonc|js|ts|py|pyi|jsx|tsx|mjs|cjs|vue|svelte|astro|css|scss|sass|less|html|xml|yaml|yml|toml|ini|log|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql|tex|r|rmd)$/iu
export const sourceExtensionPattern='(?:[cm]?[jt]sx?|vue|svelte|astro|mdx|py|pyi|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)'

export const envLimit=(name,fallback,min,max)=>{
  const raw=process.env[name]
  if(typeof raw!=='string'||!raw.trim())return fallback
  const value=Number(raw)
  return Number.isFinite(value)?Math.max(min,Math.min(max,Math.floor(value))):fallback
}

export const maxPromptChars=envLimit('DSH_FLOW_MAX_PROMPT_CHARS',8192,512,65536)
export const maxPrefetchFiles=envLimit('DSH_FLOW_MAX_PREFETCH_FILES',16,1,64)
export const maxDependencyDepth=envLimit('DSH_FLOW_MAX_DEPTH',3,1,10)
export const maxDependencyFiles=envLimit('DSH_FLOW_MAX_DEPENDENCIES',16,1,64)