window.__ModuleLoader__.load({
  id: `dsh-flow`,
  factory: require => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: `Module` });
    let React = require("react");
    let primitives = require("@deepseek-ai/dsh-client-ui-primitives/client");

    const ROUTE = "/dsh-flow/host-patch";
    const inject = ["slots"];

    async function callApi(method, body) {
      const response = await fetch(ROUTE, {
        method,
        cache: "no-store",
        credentials: "same-origin",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      let data = null;
      try { data = await response.json(); } catch (_) {}
      if (!response.ok || !data || data.ok === false) {
        throw new Error((data && (data.message || data.error)) || ("宿主返回异常（HTTP " + response.status + "）"));
      }
      return data;
    }

    function HostPatchAction(props) {
      const subject = props.subject;
      const pkg = subject && subject.pkg;
      const mine = !!pkg && pkg.name === "dsh-flow";
      const [state, setState] = React.useState({ loading: true, patched: false, pending: false, busy: false, note: "", error: "" });

      const refresh = React.useCallback(() => {
        let alive = true;
        setState(prev => ({ ...prev, loading: true, error: "" }));
        callApi("GET").then(data => {
          if (!alive) return;
          if (data.pendingRestore) {
            if (data.error) {
              setState(prev => ({ ...prev, loading: false, patched: true, pending: false, error: data.message || "自动回滚未完成" }));
            } else {
              setState(prev => ({ ...prev, loading: false, patched: false, pending: true, note: data.message || "已安排回滚" }));
            }
            return;
          }
          setState(prev => ({ ...prev, loading: false, patched: !!data.patched, pending: false, note: data.message || "" }));
        }).catch(error => {
          if (!alive) return;
          setState(prev => ({ ...prev, loading: false, error: String((error && error.message) || error) }));
        });
        return () => { alive = false; };
      }, []);

      React.useEffect(() => {
        if (!mine) return undefined;
        return refresh();
      }, [mine, refresh]);

      const restore = React.useCallback(async () => {
        setState(prev => ({ ...prev, busy: true, error: "", note: "" }));
        try {
          const data = await callApi("POST", { action: "restore" });
          if (data.pendingRestore) {
            setState(prev => ({ ...prev, busy: false, patched: false, pending: true, error: "", note: data.message || "已安排回滚，关闭 DSH 后将自动还原。" }));
            return;
          }
          setState(prev => ({ ...prev, busy: false, patched: !!data.patched, pending: false, error: "", note: data.message || "已回滚宿主补丁，立即生效，无需重启 DSH。" }));
        } catch (error) {
          setState(prev => ({ ...prev, busy: false, error: String((error && error.message) || error) }));
        }
      }, []);

      if (!mine) return null;

      if (state.loading) {
        return React.createElement("span", {
          "data-dsh-flow-host-patch": "loading",
          style: { fontSize: 12, opacity: 0.65 }
        }, "检查宿主补丁状态…");
      }

      const note = state.error || state.note;
      return React.createElement("div", {
        "data-dsh-flow-host-patch": state.patched ? "patched" : state.pending ? "pending" : "clean",
        style: { display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }
      },
        state.patched
          ? React.createElement(primitives.Button, {
              variant: "outline",
              size: "sm",
              disabled: state.busy,
              "aria-label": "一键回滚宿主补丁",
              title: "从已验证备份还原 app.asar；插件运行时能力立即接管，无需重启 DSH",
              onClick: restore
            }, state.busy ? "正在回滚…" : "一键回滚宿主补丁")
          : null,
        note
          ? React.createElement("span", {
              role: state.error ? "alert" : "status",
              style: { fontSize: 12, opacity: state.error ? 1 : 0.7, color: state.error ? "var(--dsw-alias-label-danger, inherit)" : "var(--dsw-alias-label-secondary, inherit)" }
            }, note)
          : null
      );
    }

    function apply(ctx) {
      ctx.slots.inject("plugins.detail.actions", () => ctx.slots.register({
        name: "plugins.detail.actions",
        id: "dsh-flow-host-patch",
        order: 20
      }, HostPatchAction));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
  meta: () => ({ stylesheets: {} })
});