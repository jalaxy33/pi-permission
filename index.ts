import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig, type ResolvedConfig } from "./src/config";
import { explain, formatExplanation } from "./src/explain";
import { evaluate } from "./src/gate";
import { ask, SessionGrants } from "./src/prompt";

export default async function permission(pi: ExtensionAPI) {
  let config: ResolvedConfig = loadConfig(process.cwd(), false);
  const sessionGrants = new SessionGrants();

  const reload = (cwd: string, trusted: boolean, notify: (message: string) => void) => {
    // Grants name decisions made under the old rules; they cannot outlive a reload.
    sessionGrants.clear();
    config = loadConfig(cwd, trusted);
    for (const warning of config.warnings) notify(`pi-permission: ${warning}`);
  };

  pi.on("session_start", (_event, ctx) => {
    sessionGrants.clear();
    reload(ctx.cwd, ctx.isProjectTrusted(), (message) => ctx.ui.notify(message, "warning"));
  });

  const confirm = (
    ctx: { hasUI: boolean; mode: string; ui: any; abort: () => void },
    request: { command: string; title: string; reason: string; grantKeys: string[] },
  ) =>
    ask({
      ...request,
      hasUI: ctx.hasUI,
      grants: sessionGrants,
      // RPC has a no-op custom(); its dialogs go through select().
      custom:
        ctx.mode === "tui" && typeof ctx.ui.custom === "function"
          ? (factory: unknown) => ctx.ui.custom(factory)
          : undefined,
      select: (title, options) => ctx.ui.select(title, options),
      abort: () => ctx.abort(),
    });

  pi.on("tool_call", async (event, ctx) => {
    const decision = evaluate(
      config,
      event.toolName,
      event.input as Record<string, unknown>,
      ctx.cwd,
      (key) => sessionGrants.has(key),
    );

    if (decision.kind === "allow") return;
    if (decision.kind === "block") {
      return { block: true, reason: decision.reason, terminate: decision.terminate };
    }

    const outcome = await confirm(ctx, {
      command: decision.label,
      title: decision.title,
      reason: decision.reason,
      grantKeys: decision.grantKeys,
    });
    return outcome.block ? { block: true, reason: outcome.reason } : undefined;
  });

  pi.registerCommand("permission", {
    description: "Show pi-permission config, composition and session grants",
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
          `session grants: ${sessionGrants.size}`,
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
      const explanation = explain(config, "bash", { command }, ctx.cwd, (key) => sessionGrants.has(key));
      ctx.ui.notify(formatExplanation(explanation, command), explanation.verdict === "allow" ? "info" : "warning");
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
