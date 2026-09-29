import type { Model, Api } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// PI_DEFAULT_MODEL lets a shell/CI/machine override the startup model for every
// fresh session without rewriting ~/.pi/agent/settings.json — which Pi itself
// mutates at runtime (model, thinking level, changelog marker), so a static
// settings file is not always a reliable default.
//
// Resolution stays native otherwise: settings.json `defaultProvider` +
// `defaultModel` already wins over "first available model" inside Pi. This
// extension only adds the environment layer on top, so an unset variable is a
// no-op and Pi's own resolution is untouched.
const ENV_VAR = "PI_DEFAULT_MODEL";

// Explicit CLI model selection must win over an ambient environment default:
// `pi --model x` is a per-invocation instruction, not something a shell export
// should silently override. `--` ends option parsing, so stop there to avoid
// matching a prompt that happens to contain the flag text.
function cliSelectedModel(argv: readonly string[]): boolean {
  const flags = ["--model", "--provider", "--models"];
  for (const arg of argv) {
    if (arg === "--") return false;
    if (flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) return true;
  }
  return false;
}

// Accepts "provider/model-id" (unambiguous, recommended) or a bare model id
// resolved against the available catalogue. A bare id is only safe while it is
// unique across providers; the first match loses on ambiguity.
function findModel(ctx: ExtensionContext, spec: string): Model<Api> | undefined {
  const slash = spec.indexOf("/");
  if (slash > 0) {
    return ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
  }
  return ctx.modelRegistry.getAvailable().find((model) => model.id === spec);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (event, ctx) => {
    // Only fresh sessions. "resume" and "fork" restore a model recorded in the
    // transcript, and "reload" must not undo a manual /model switch mid-session.
    if (event.reason !== "startup" && event.reason !== "new") return;

    const spec = process.env[ENV_VAR]?.trim();
    if (!spec) return;
    if (cliSelectedModel(process.argv.slice(2))) return;

    const model = findModel(ctx, spec);
    if (!model) {
      ctx.ui.notify(`${ENV_VAR}: model "${spec}" not found`, "warning");
      return;
    }

    // setModel reports false when the provider has no usable credential, which
    // would otherwise leave the session on whatever Pi already resolved.
    const applied = await pi.setModel(model);
    if (!applied) {
      ctx.ui.notify(`${ENV_VAR}: no auth configured for ${model.provider}/${model.id}`, "warning");
    }
  });
}
