# best-effort runtime module trace hook for Ruby
# loaded through RUBYLIB + RUBYOPT=-rdsh_flow_runtime_trace

begin
  require 'json'
  require 'fileutils'
  require 'digest'

  module DshFlowRuntimeTrace
    def self.select_root
      candidates = []
      raw = ENV['DSH_FLOW_TRACE_ROOTS']
      if raw && !raw.empty?
        begin
          parsed = JSON.parse(raw)
          candidates.concat(parsed.select { |item| item.is_a?(String) && !item.empty? }) if parsed.is_a?(Array)
        rescue StandardError
          nil
        end
      end
      fallback = ENV['DSH_FLOW_TRACE_ROOT'] || Dir.pwd
      candidates << fallback
      cwd_norm = File.expand_path(Dir.pwd).tr('\\', '/').sub(%r{/+\z}, '')
      best = nil
      best_length = -1
      candidates.each do |candidate|
        next unless candidate.is_a?(String) && !candidate.empty?
        root = File.expand_path(candidate)
        root_norm = root.tr('\\', '/').sub(%r{/+\z}, '')
        next unless cwd_norm == root_norm || cwd_norm.start_with?("#{root_norm}/")
        if root_norm.length > best_length
          best = root
          best_length = root_norm.length
        end
      end
      best || File.expand_path(fallback)
    end

    BASE = ENV['DSH_FLOW_TRACE_BASE']
    ROOT = select_root
    EXCLUDED = %r{(?:^|/)(?:node_modules|vendor|dist|build|\.git|coverage)/}i
    SENSITIVE = %r{(?:^|/)(?:\.env(?:$|\.)|\.envrc$|env\.(?:local|dev|development|test|prod|production|staging)$|\.?(?:credentials?|secrets?|passwords?|api[._-]?keys?|htpasswd|npmrc|pypirc|netrc|git-credentials)(?:\.[^/]+)?$|\.?(?:auth|login|token|passwd|shadow)(?:\.(?:json|ya?ml|toml|ini|conf|config|properties|txt|env|xml|cfg|local|dev|prod|production|staging))?$|(?:.*[-_.])?service[-_]?account(?:[-_.][^/]*)?\.json$|application_default_credentials\.json$|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]+)?$|.*\.(?:pem|key|p12|pfx|jks|keystore|truststore|ppk|kdbx|kdb|gpg|pgp|asc|age|p8)$|.*\.tfstate(?:\.backup)?$)}i
    TEMPLATE_NAME = %r{(?:^|[._-])(?:example|sample|template|dist|schema|defaults?)(?:\.[^.]+)?$|\.(?:example|sample|template|dist)$}i
    EXTENSIONS = /\.(?:txt|md|mdx|csv|tsv|json|jsonc|js|ts|py|pyi|jsx|tsx|mjs|cjs|vue|svelte|astro|css|scss|sass|less|html|xml|yaml|yml|toml|ini|log|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$/i

    @pending = {}
    @closed = false
    @busy = false

    def self.enabled?
      !BASE.nil? && !BASE.empty?
    end

    def self.normalize(file)
      return nil unless file.is_a?(String) && !file.empty?
      root = ROOT.tr('\\', '/')
      prefix = root.end_with?('/') ? root : "#{root}/"
      abs = File.expand_path(file).tr('\\', '/')
      rel = abs.sub(/\A#{Regexp.escape(prefix)}/i, '')
      return nil if rel == abs || rel.empty?
      rel = rel.tr('\\', '/')
      return nil if rel.start_with?('..')
      return nil if rel.match?(EXCLUDED)
      return nil if rel.match?(SENSITIVE) && !rel.split('/').last.to_s.match?(TEMPLATE_NAME)
      return nil unless rel.match?(EXTENSIONS)
      rel
    rescue StandardError
      nil
    end

    def self.record(parent, child)
      return unless enabled? && !@closed && !@busy
      p = normalize(parent)
      c = normalize(child)
      return unless p && c && p != c
      @pending["#{p}\n#{c}"] = { 'p' => p, 'c' => c }
      @closed = true if @pending.size >= 1000
    rescue StandardError
      nil
    end

    def self.flush
      return if @pending.empty?
      lines = @pending.values.map { |row| JSON.generate(row) }
      @pending.clear
      begin
        digest = Digest::SHA256.hexdigest(ROOT.tr('\\', '/'))
        dir = File.join(File.expand_path(BASE), digest)
        FileUtils.mkdir_p(dir)
        file = File.join(dir, "#{Process.pid}-#{Process.clock_gettime(Process::CLOCK_REALTIME, :millisecond)}-#{rand(1 << 30).to_s(16)}.jsonl")
        File.open(file, 'a:UTF-8') { |handle| handle.write(lines.join("\n") + "\n") }
      rescue StandardError
        nil
      end
    end

    def self.caller_file
      location = caller_locations(2, 1)&.first
      location && (location.absolute_path || location.path)
    rescue StandardError
      nil
    end

    def self.record_new(parent, before)
      return unless enabled?
      ($LOADED_FEATURES[before..] || []).each { |feature| record(parent, feature) }
    rescue StandardError
      nil
    end
  end

  if DshFlowRuntimeTrace.enabled?
    module ::Kernel
      alias_method :__dsh_flow_require, :require unless method_defined?(:__dsh_flow_require)
      alias_method :__dsh_flow_require_relative, :require_relative unless method_defined?(:__dsh_flow_require_relative)
      alias_method :__dsh_flow_load, :load unless method_defined?(:__dsh_flow_load)

      def require(path)
        return __dsh_flow_require(path) unless DshFlowRuntimeTrace.enabled?
        parent = DshFlowRuntimeTrace.caller_file
        before = $LOADED_FEATURES.length
        result = __dsh_flow_require(path)
        DshFlowRuntimeTrace.record_new(parent, before) if result
        result
      end

      def require_relative(path)
        return __dsh_flow_require_relative(path) unless DshFlowRuntimeTrace.enabled?
        parent = DshFlowRuntimeTrace.caller_file
        directory = parent ? File.dirname(parent) : Dir.pwd
        target = File.expand_path(path, directory)
        target += '.rb' unless File.exist?(target) || File.extname(target) != ''
        before = $LOADED_FEATURES.length
        result = __dsh_flow_require(target)
        DshFlowRuntimeTrace.record_new(parent, before) if result
        result
      end

      def load(path, wrap = false)
        return __dsh_flow_load(path, wrap) unless DshFlowRuntimeTrace.enabled?
        parent = DshFlowRuntimeTrace.caller_file
        result = __dsh_flow_load(path, wrap)
        directory = parent ? File.dirname(parent) : Dir.pwd
        DshFlowRuntimeTrace.record(parent, File.expand_path(path, directory))
        result
      end

      private :require, :require_relative, :load
    end
    at_exit { DshFlowRuntimeTrace.flush }
  end
rescue StandardError
  # tracing is best-effort and must never affect the traced process
end