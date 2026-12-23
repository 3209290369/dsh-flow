<?php
// best-effort runtime include trace hook for PHP (loaded via auto_prepend_file)
try {
    $base = getenv('DSH_FLOW_TRACE_BASE');
    if (!$base) {
        return;
    }
    $rootsRaw = getenv('DSH_FLOW_TRACE_ROOTS');
    $roots = [];
    if ($rootsRaw) {
        $parsed = json_decode($rootsRaw, true);
        if (is_array($parsed)) {
            foreach ($parsed as $candidate) {
                if (is_string($candidate) && $candidate !== '') {
                    $roots[] = $candidate;
                }
            }
        }
    }
    $root = getenv('DSH_FLOW_TRACE_ROOT');
    if (!$root) {
        $root = getcwd();
    }
    $roots[] = $root;
    $cwdAbs = rtrim(str_replace('\\', '/', realpath(getcwd()) ?: getcwd()), '/');
    $bestRoot = null;
    $bestLength = -1;
    foreach ($roots as $candidate) {
        $candidateAbs = rtrim(str_replace('\\', '/', realpath($candidate) ?: $candidate), '/');
        if (strcasecmp($cwdAbs, $candidateAbs) !== 0 && strncasecmp($cwdAbs, $candidateAbs . '/', strlen($candidateAbs) + 1) !== 0) {
            continue;
        }
        if (strlen($candidateAbs) > $bestLength) {
            $bestRoot = $candidate;
            $bestLength = strlen($candidateAbs);
        }
    }
    if ($bestRoot !== null) {
        $root = $bestRoot;
    }
    $rootAbs = rtrim(str_replace('\\', '/', realpath($root) ?: $root), '/');

    $normalize = function ($file) use ($rootAbs) {
        if (!is_string($file) || $file === '') {
            return null;
        }
        $abs = str_replace('\\', '/', realpath($file) ?: $file);
        if (strncasecmp($abs, $rootAbs . '/', strlen($rootAbs) + 1) !== 0) {
            return null;
        }
        $rel = substr($abs, strlen($rootAbs) + 1);
        if ($rel === '' || strpos($rel, '..') === 0) {
            return null;
        }
        if (preg_match('~(?:^|/)(?:node_modules|vendor|dist|build|\\.git|coverage)/~i', $rel)) {
            return null;
        }
        $base = basename($rel);
        if (!preg_match('~(?:^|[._-])(?:example|sample|template|dist|schema|defaults?)(?:\.[^.]+)?$|\.(?:example|sample|template|dist)$~i', $base)
            && preg_match('~(?:^|/)(?:\.env(?:$|\.)|\.envrc$|env\.(?:local|dev|development|test|prod|production|staging)$|\.?(?:credentials?|secrets?|passwords?|api[._-]?keys?|htpasswd|npmrc|pypirc|netrc|git-credentials)(?:\.[^/]+)?$|\.?(?:auth|login|token|passwd|shadow)(?:\.(?:json|ya?ml|toml|ini|conf|config|properties|txt|env|xml|cfg|local|dev|prod|production|staging))?$|(?:.*[-_.])?service[-_]?account(?:[-_.][^/]*)?\.json$|application_default_credentials\.json$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]+)?$|.*\.(?:pem|key|p12|pfx|jks|keystore|truststore|ppk|kdbx|kdb|gpg|pgp|asc|age|p8)$|.*\.tfstate(?:\.backup)?$)~i', $rel)) {
            return null;
        }
        if (!preg_match('~\\.(?:txt|md|mdx|csv|tsv|json|jsonc|js|ts|py|pyi|jsx|tsx|mjs|cjs|vue|svelte|astro|css|scss|sass|less|html|xml|yaml|yml|toml|ini|log|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$~i', $rel)) {
            return null;
        }
        return $rel;
    };

    register_shutdown_function(function () use ($base, $rootAbs, $normalize) {
        try {
            $included = get_included_files();
            $main = $_SERVER['SCRIPT_FILENAME'] ?? ($included[0] ?? null);
            $mainRelative = $normalize($main);
            if (!$mainRelative) {
                return;
            }
            $own = __FILE__;
            $rows = [];
            foreach ($included as $file) {
                if (realpath($file) === realpath($own)) {
                    continue;
                }
                $child = $normalize($file);
                if (!$child || $child === $mainRelative) {
                    continue;
                }
                $rows[$mainRelative . "\n" . $child] = ['p' => $mainRelative, 'c' => $child];
                if (count($rows) >= 500) {
                    break;
                }
            }
            if (!$rows) {
                return;
            }
            $dir = rtrim($base, '/\\') . DIRECTORY_SEPARATOR . hash('sha256', $rootAbs);
            if (!is_dir($dir)) {
                @mkdir($dir, 0777, true);
            }
            $name = getmypid() . '-' . (string) floor(microtime(true) * 1000) . '-' . bin2hex(random_bytes(4)) . '.jsonl';
            $lines = [];
            foreach ($rows as $row) {
                $lines[] = json_encode($row, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            }
            @file_put_contents($dir . DIRECTORY_SEPARATOR . $name, implode("\n", $lines) . "\n", FILE_APPEND);
        } catch (Throwable $error) {
            // tracing is best-effort and must never affect the traced process
        }
    });
} catch (Throwable $error) {
    // ignore tracing failures
}