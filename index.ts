import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./src/config";
import { compositionOf, explain, formatComposition, formatExplanation, formatLoaded, promptDetail } from "./src/explain";
import { evaluate, factScope } from "./src/gate";
import { ask, routeAsk, showLocal, timeoutText } from "./src/prompt";
import { startWatch } from "./src/watch";
import type { ResolvedConfig, TraceEntry } from "./src/types";

/** The config entries that produced a decision, as `section:id`. */
function ruleLabels(entries: TraceEntry[]): string[] {
  const labels: string[] = [];
  for (const entry of entries) {
    if (entry.source.kind !== "rule") continue;
    const label = `${entry.source.section}:${entry.source.id}`;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

export default async function permission(pi: ExtensionAPI) {
  let config: ResolvedConfig = loadConfig(process.cwd(), false);

  const reload = (ctx: ExtensionContext) => {
    config = loadConfig(ctx.cwd, ctx.isProjectTrusted());
    for (const warning of config.warnings) ctx.ui.notify(`pi-permission: ${warning}`, "warning");
    if (config.fatal) ctx.ui.notify(config.fatal, "error");
  };

  let stopWatch: (() => void) | undefined;

  const dialogs = (ctx: { mode: string; ui: any }) => ({
    // RPC has a no-op custom(); its dialogs go through select().
    custom:
      ctx.mode === "tui" && typeof ctx.ui.custom === "function"
        ? (factory: unknown) => ctx.ui.custom(factory)
        : undefined,
    select: (title: string, options: string[], dialog?: { signal?: AbortSignal }) =>
      ctx.ui.select(title, options, dialog),
  });

  pi.on("session_start", (_event, ctx) => {
    reload(ctx);

    // A session that can show a prompt answers the questions that name it.
    stopWatch?.();
    stopWatch = undefined;
    const session = ctx.sessionManager?.getSessionId?.() ?? "";
    if (!ctx.hasUI || session === "") return;
    stopWatch = startWatch({
      sessionId: session,
      ttlMs: () => config.askTimeoutMs,
      notify: (message) => ctx.ui.notify(message, "warning"),
      show: (question) =>
        showLocal({
          command: question.command,
          reason: question.reason,
          title: question.title,
          rules: question.rules,
          detail: question.detail,
          source: question.from,
          ...dialogs(ctx),
        }),
    });
  });

  pi.on("session_shutdown", () => {
    stopWatch?.();
    stopWatch = undefined;
  });

  const confirm = (
    ctx: { hasUI: boolean; mode: string; ui: any; abort: () => void; cwd?: string; signal?: AbortSignal; sessionManager?: { getSessionId?: () => string } },
    request: { command: string; title: string; reason: string; rules: string[]; detail?: string },
  ) => {
    const session = ctx.sessionManager?.getSessionId?.() ?? "";
    return ask({
      ...request,
      hasUI: ctx.hasUI,
      from: { session, cwd: ctx.cwd ?? "", mode: ctx.mode },
      to: process.env.PI_PERMISSION_ASK_TO,
      askTimeoutMs: config.askTimeoutMs,
      signal: ctx.signal,
      ...dialogs(ctx),
      abort: () => ctx.abort(),
    });
  };

  pi.on("tool_call", async (event, ctx) => {
    const entries: TraceEntry[] = [];
    const decision = evaluate(config, event.toolName, event.input as Record<string, unknown>, ctx.cwd, (entry) =>
      entries.push(entry),
    );
    const rules = ruleLabels(entries);

    if (decision.kind === "allow") return;
    if (decision.kind === "block") {
      const label = rules.length > 0 ? ` (${rules.join(", ")})` : "";
      return { block: true, reason: `${decision.reason}${label}`, terminate: decision.terminate };
    }

    const outcome = await confirm(ctx, {
      command: decision.label,
      title: decision.title,
      reason: decision.reason,
      rules,
      detail: promptDetail(entries, decision.detail),
    });
    return outcome.block ? { block: true, reason: outcome.reason } : undefined;
  });

  pi.registerCommand("permission", {
    description: "Show pi-permission config and composition",
    handler: async (_args, ctx) => {
      const session = ctx.sessionManager?.getSessionId?.() ?? "";
      const route = routeAsk({ to: process.env.PI_PERMISSION_ASK_TO, ownSession: session });
      const asks = route.kind === "local" ? "local" : `delivered to ${route.to}`;
      const removed = config.rulesets.flatMap((entry) =>
        entry.removed.map((id) => `${entry.id}:${id}`),
      );
      ctx.ui.notify(
        [
          `pi-permission: ${formatComposition(compositionOf(config))}`,
          ...(removed.length > 0 ? [`removed: ${removed.join(", ")}`] : []),
          `sources: ${config.sources.length > 0 ? config.sources.join(", ") : "defaults only"}`,
          `session: ${session || "none"} · asks: ${asks}`,
          `ask timeout: ${timeoutText(config.askTimeoutMs)}`,
          ...(config.warnings.length > 0 ? [`warnings:\n  ${config.warnings.join("\n  ")}`] : []),
          ...(config.fatal ? [config.fatal] : []),
        ].join("\n"),
        config.fatal ? "error" : config.warnings.length > 0 ? "warning" : "info",
      );
    },
  });

  pi.registerCommand("permission:check", {
    description: "Show how the gate would decide one command, and why",
    handler: async (args, ctx) => {
      const command = String(args ?? "").trim();
      if (command === "") {
        ctx.ui.notify("pi-permission: pass a command, for example /permission:check git push", "info");
        return;
      }
      const explanation = explain(config, "bash", { command }, ctx.cwd);
      ctx.ui.notify(formatExplanation(explanation, command), explanation.verdict === "allow" ? "info" : "warning");
    },
  });

  pi.registerCommand("permission:rules", {
    description: "List command, path and fact rules, optionally filtered by action",
    handler: async (args, ctx) => {
      const wanted = String(args ?? "").trim();
      const sections = (["deny", "ask", "allow"] as const).filter(
        (section) => wanted === "" || wanted === section,
      );
      if (!sections.length) {
        ctx.ui.notify("Usage: /permission:rules [deny|ask|allow]", "warning");
        return;
      }
      if (config.fatal) {
        ctx.ui.notify(config.fatal, "error");
        return;
      }
      const lines = ["pi-permission rules"];
      for (const action of sections) {
        const start = lines.length;
        const add = (label: string, enabled: boolean, ids: string[]) => {
          if (!ids.length) return;
          lines.push(`${action} ${label} (${ids.length})${enabled ? "" : " [disabled]"}: ${ids.join(", ")}`);
        };
        add("commands", config.enabled.commands, config.commands[action].map(({ id }) => id));
        add("paths", config.enabled.paths, config.paths.filter((r) => r.action === action).map(({ id }) => id));
        if (action !== "allow") {
          for (const scope of ["commands", "paths"] as const) {
            const facts = config.facts[action].filter((r) => factScope(r.fact) === scope);
            add(scope === "commands" ? "command facts" : "path facts", config.enabled[scope],
              facts.map(({ id, fact }) => `${id} (${fact})`));
          }
        }
        if (lines.length === start) lines.push(`${action}: none`);
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  pi.registerCommand("permission:reload", {
    description: "Reload permission.json from disk",
    handler: async (_args, ctx) => {
      reload(ctx);
      if (!config.fatal) ctx.ui.notify(`pi-permission: ${formatLoaded(compositionOf(config))}`, "info");
    },
  });
}
