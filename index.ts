import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./src/config";
import { explain, formatExplanation } from "./src/explain";
import { evaluate } from "./src/gate";
import { ask, routeAsk, showLocal } from "./src/prompt";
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

  const reload = (cwd: string, trusted: boolean, notify: (message: string) => void) => {
    config = loadConfig(cwd, trusted);
    for (const warning of config.warnings) notify(`pi-permission: ${warning}`);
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
    reload(ctx.cwd, ctx.isProjectTrusted(), (message) => ctx.ui.notify(message, "warning"));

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
      detail: decision.detail,
    });
    return outcome.block ? { block: true, reason: outcome.reason } : undefined;
  });

  pi.registerCommand("permission", {
    description: "Show pi-permission config and composition",
    handler: async (_args, ctx) => {
      const { deny, ask: askRules, allow } = config.commands;
      const preset = config.preset ? `${config.preset.name} (level ${config.preset.level})` : "none";
      const session = ctx.sessionManager?.getSessionId?.() ?? "";
      const route = routeAsk({ to: process.env.PI_PERMISSION_ASK_TO, ownSession: session });
      const asks = route.kind === "local" ? "local" : `delivered to ${route.to}`;
      const removed = config.rulesets.flatMap((entry) =>
        entry.removed.map((id) => `${entry.id}:${id}`),
      );
      const rulesets = config.rulesets
        .map((entry) => `${entry.id} (${entry.rules} rules, ${entry.paths} paths${entry.facts > 0 ? `, ${entry.facts} facts` : ""})`)
        .join(", ");
      ctx.ui.notify(
        [
          `pi-permission: preset ${preset} · ${deny.length} deny / ${askRules.length} ask / ${allow.length} allow rules, ${config.paths.length} path rules, ${config.facts.deny.length + config.facts.ask.length} fact rules`,
          `defaults: commands=${config.defaultPermission.commands}, paths=${config.defaultPermission.paths}`,
          `rulesets: ${rulesets || "none"}`,
          ...(removed.length > 0 ? [`removed: ${removed.join(", ")}`] : []),
          `sources: ${config.sources.length > 0 ? config.sources.join(", ") : "defaults only"}`,
          `session: ${session || "none"} · asks: ${asks}`,
          `ask timeout: ${Math.round(config.askTimeoutMs / 1000)}s`,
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
    description: "List the rule ids of one section (deny, ask, allow)",
    handler: async (args, ctx) => {
      const wanted = String(args ?? "").trim();
      const sections = (["deny", "ask", "allow"] as const).filter(
        (section) => wanted === "" || wanted === section,
      );
      const lines = sections.map((section) => {
        const ids = config.commands[section].map((rule) => rule.id);
        return `${section} (${ids.length}): ${ids.join(", ") || "none"}`;
      });
      ctx.ui.notify(["pi-permission rules", ...lines].join("\n"), "info");
    },
  });

  pi.registerCommand("permission:reload", {
    description: "Reload permission.json from disk",
    handler: async (_args, ctx) => {
      reload(ctx.cwd, ctx.isProjectTrusted(), (message) => ctx.ui.notify(message, "warning"));
      ctx.ui.notify(
        `pi-permission: ${config.commands.deny.length + config.commands.ask.length} rules loaded, ${config.facts.deny.length + config.facts.ask.length} fact rules`,
        "info",
      );
    },
  });
}
