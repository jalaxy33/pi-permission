import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, type ResolvedConfig } from "./src/config";
import { explain, formatExplanation } from "./src/explain";
import { evaluate } from "./src/gate";
import { ask } from "./src/prompt";
import type { TraceEntry } from "./src/types";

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

  pi.on("session_start", (_event, ctx) => {
    reload(ctx.cwd, ctx.isProjectTrusted(), (message) => ctx.ui.notify(message, "warning"));
  });

  const confirm = (
    ctx: { hasUI: boolean; mode: string; ui: any; abort: () => void },
    request: { command: string; title: string; reason: string; rules: string[] },
  ) =>
    ask({
      ...request,
      hasUI: ctx.hasUI,
      // RPC has a no-op custom(); its dialogs go through select().
      custom:
        ctx.mode === "tui" && typeof ctx.ui.custom === "function"
          ? (factory: unknown) => ctx.ui.custom(factory)
          : undefined,
      select: (title, options) => ctx.ui.select(title, options),
      abort: () => ctx.abort(),
    });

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
    });
    return outcome.block ? { block: true, reason: outcome.reason } : undefined;
  });

  pi.registerCommand("permission", {
    description: "Show pi-permission config and composition",
    handler: async (_args, ctx) => {
      const { deny, ask: askRules, allow } = config.commands;
      const preset = config.preset ? `${config.preset.name} (level ${config.preset.level})` : "none";
      const removed = config.rulesets.flatMap((entry) =>
        entry.removed.map((id) => `${entry.id}:${id}`),
      );
      const rulesets = config.rulesets
        .map((entry) => `${entry.id} (${entry.rules} rules, ${entry.paths} paths${entry.facts > 0 ? `, ${entry.facts} facts` : ""})`)
        .join(", ");
      ctx.ui.notify(
        [
          `pi-permission: preset ${preset} · ${deny.length} deny / ${askRules.length} ask / ${allow.length} allow rules, ${config.paths.length} path rules, ${config.facts.ask.length} fact rules`,
          `defaults: commands=${config.defaultPermission.commands}, paths=${config.defaultPermission.paths}`,
          `rulesets: ${rulesets || "none"}`,
          ...(removed.length > 0 ? [`removed: ${removed.join(", ")}`] : []),
          `sources: ${config.sources.length > 0 ? config.sources.join(", ") : "defaults only"}`,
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
        `pi-permission: ${config.commands.deny.length + config.commands.ask.length} rules loaded, ${config.facts.ask.length} fact rules`,
        "info",
      );
    },
  });
}
