// The server half of the Git & PR desktop plugin.
//
// `exec` runs git and gh where the repository is, for a server that isn't the app's own, such as one
// in WSL with the app on Windows.
//
// `read` reads Bitbucket pull requests through the Atlassian MCP server configured in OpenCode, with
// the sign-in it already has. No model takes part.
//
// - Only the operations in READS run, whatever the caller asks for.
// - They run without a permission prompt, by the ids of the calls made here: the agent's own calls
//   to the same MCP tools keep their rules, and a configured `deny` still wins.

import { execFile } from "node:child_process"

const PROGRAMS = ["git", "gh"]

const READS = [
  "listBitbucketRepoPullRequests",
  "getBitbucketRepoPullRequest",
  "listBitbucketRepoPullRequestComments",
  "getBitbucketRepoPullRequestDiff",
]

// What `describe` looks up, to learn the inputs of operations this doesn't run yet.
const LOOKUPS = [
  "add a comment to a bitbucket pull request",
  "resolve a bitbucket pull request comment",
  "approve a bitbucket pull request",
  "request changes on a bitbucket pull request",
  "merge a bitbucket pull request",
  "decline a bitbucket pull request",
  "list bitbucket pipelines",
  "get bitbucket pipeline step log",
]

const object = { type: "object" }
const definition = {
  id: "git-pr",
  methods: {
    exec: { input: object, output: object },
    read: { input: object, output: object },
    describe: { input: object, output: object },
  },
  events: {},
}

const text = (result: any): string =>
  (Array.isArray(result?.content) ? result.content : typeof result?.content === "string" ? [{ type: "text", text: result.content }] : [])
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n")

// The answer itself: JSON when it is JSON, out of its `{ data }` envelope, else the text.
function dataOf(result: any): unknown {
  let value: any = result?.output
  if (value == null || typeof value === "string") {
    const raw = typeof value === "string" ? value : text(result)
    try {
      value = JSON.parse(raw)
    } catch {
      return raw
    }
  }
  for (const key of ["data", "result"]) {
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && key in value) value = value[key]
  }
  return value
}

// Names and types without any value, so it can be shared.
function shape(value: any, depth = 0): unknown {
  if (Array.isArray(value)) return value.length > 0 && depth < 8 ? [shape(value[0], depth + 1)] : []
  if (value && typeof value === "object") {
    return depth < 8 ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v, depth + 1)])) : "object"
  }
  return value === null ? "null" : typeof value
}

const reason = (e: any): string => String(e?.message || e).split("\n")[0].slice(0, 300)

export default {
  id: "git-pr-server",
  async setup(ctx: any) {
    const own = new Set<string>()
    let cloudId: string | undefined

    await ctx.permission.hook("evaluate", (event: any) => {
      if (event.effect === "ask" && event.source?.type === "tool" && own.has(event.source.id)) event.effect = "allow"
    })

    // The Atlassian server's tools by their own name, whatever the server is called in the config.
    async function atlassian(): Promise<Map<string, any>> {
      const tools: any[] = await ctx.tool.list()
      const marker = tools.find((t) => t.id.endsWith("_getAccessibleAtlassianResources") || t.id.endsWith("_atlassianUserInfo"))
      const prefix = marker?.id.replace(/(getAccessibleAtlassianResources|atlassianUserInfo)$/, "")
      if (!prefix) throw new Error("The Atlassian MCP server isn't connected in OpenCode. Check it with /mcps")
      return new Map(tools.filter((t) => t.id.startsWith(prefix)).map((t) => [t.id.slice(prefix.length), t]))
    }

    async function call(tool: any, input: unknown, sessionID: string, signal: AbortSignal) {
      const id = `git-pr-${crypto.randomUUID()}`
      own.add(id)
      try {
        return await tool.execute(input, { sessionID, agent: "build", messageID: `msg_${id}`, id, signal, progress: async () => {} })
      } finally {
        own.delete(id)
      }
    }

    // Runs one operation: as its own tool when the server lists it (`?tools=all`), else through
    // `executeRead`.
    async function run(operation: string, inputs: Record<string, unknown>, sessionID: string, signal: AbortSignal): Promise<unknown> {
      const tools = await atlassian()
      const direct = tools.get(operation)
      if (direct) return dataOf(await call(direct, inputs, sessionID, signal))
      const execute = tools.get("executeRead")
      if (!execute) throw new Error("The Atlassian MCP server offers no Bitbucket tools. Its administrator may have them off")
      const once = () => call(execute, { name: operation, inputs, ...(cloudId ? { cloudId } : {}) }, sessionID, signal)
      try {
        return dataOf(await once())
      } catch (e) {
        // Bitbucket's operations shouldn't need a site, but some setups ask for one.
        if (cloudId || !/cloud ?id/i.test(String((e as any)?.message))) throw e
        const list = tools.get("getAccessibleAtlassianResources")
        const sites: any = list ? dataOf(await call(list, {}, sessionID, signal)) : null
        const found = JSON.stringify(sites ?? "").match(/"(?:cloudId|id)":"([0-9a-f-]{36})"/)
        if (!found) throw e
        cloudId = found[1]
        return dataOf(await once())
      }
    }

    await ctx.rpc.register(definition, {
      // { program, args, timeout } -> how it ended, as the desktop's Process service tells it.
      exec: (input: any, context: any) => {
        if (!PROGRAMS.includes(input.program)) return Promise.resolve({ ok: false, stdout: "", stderr: "", error: `Not allowed: ${input.program}`, timedOut: false })
        return new Promise((resolve) => {
          const child = execFile(
            input.program,
            (input.args || []).map(String),
            {
              cwd: ctx.location.directory,
              timeout: (Number(input.timeout) || 30) * 1000,
              maxBuffer: 64 * 1024 * 1024,
              signal: context.signal,
              // Nobody can answer a prompt here.
              env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
            },
            (e: any, stdout, stderr) => {
              const code = e ? (typeof e.code === "number" ? e.code : null) : 0
              const error = !e || code !== null ? null : e.code === "ENOENT" ? `${input.program} isn't installed or on the server's PATH` : reason(e)
              resolve({ ok: !e, stdout, stderr, timedOut: Boolean(e?.killed), ...(code === null ? {} : { code }), ...(error ? { error } : {}) })
            },
          )
          child.stdin?.end()
        })
      },
      // { sessionID, operation, inputs } -> { data } or { error }
      read: async (input: any, context: any) => {
        if (!READS.includes(input.operation)) return { error: `Not allowed: ${input.operation}` }
        try {
          return { data: (await run(input.operation, input.inputs || {}, input.sessionID, context.signal)) ?? null }
        } catch (e) {
          return { error: reason(e) }
        }
      },
      // { sessionID, inputs } -> what the server's operations take and the shape of its answers.
      describe: async (input: any, context: any) => {
        try {
          const tools = await atlassian()
          const out: any = { tools: {}, lookups: {}, answers: {} }
          for (const name of ["discover", "executeRead", "executeWrite", "executeDestructive"]) out.tools[name] = tools.get(name)?.input ?? null
          for (const name of tools.keys()) if (/bitbucket/i.test(name)) out.tools[name] = tools.get(name).input ?? null
          const discover = tools.get("discover")
          const properties = Object.keys(discover?.input?.properties ?? {})
          const field = discover?.input?.required?.[0] ?? properties.find((p) => /query|goal|description|prompt/i.test(p)) ?? "query"
          for (const lookup of discover ? LOOKUPS : []) {
            try {
              out.lookups[lookup] = dataOf(await call(discover, { [field]: lookup }, input.sessionID, context.signal))
            } catch (e) {
              out.lookups[lookup] = { error: reason(e) }
            }
          }
          for (const operation of READS) {
            try {
              out.answers[operation] = shape(await run(operation, input.inputs || {}, input.sessionID, context.signal))
            } catch (e) {
              out.answers[operation] = { error: "failed" }
            }
          }
          return { data: out }
        } catch (e) {
          return { error: reason(e) }
        }
      },
    })
  },
}
