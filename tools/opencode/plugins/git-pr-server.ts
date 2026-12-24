// The server half of the Git & PR desktop plugin.
//
// `exec` runs git and gh where the repository is, for a server that isn't the app's own, such as one
// in WSL with the app on Windows.
//
// `call` works on Bitbucket pull requests through the Atlassian MCP server configured in OpenCode,
// with the sign-in it already has. No model takes part.
//
// - Only the operations in OPERATIONS run, whatever the caller asks for.
// - Those that can't be undone also need `confirm`: the pull request's number, as the user typed it.
// - They run without a permission prompt, by the ids of the calls made here: the agent's own calls
//   to the same MCP tools keep their rules, and a configured `deny` still wins.

import { execFile } from "node:child_process"

const PROGRAMS = ["git", "gh"]

// Each operation, and the MCP server's tool that runs it.
const OPERATIONS: Record<string, "executeRead" | "executeWrite" | "executeDestructive"> = {
  listBitbucketRepoPullRequests: "executeRead",
  getBitbucketRepoPullRequest: "executeRead",
  getBitbucketRepoPullRequestMergeability: "executeRead",
  listBitbucketRepoPullRequestComments: "executeRead",
  getBitbucketRepoPullRequestDiff: "executeRead",
  listBitbucketRepoPipelines: "executeRead",
  listBitbucketRepoPipelineSteps: "executeRead",
  getBitbucketRepoPipelineStepLog: "executeRead",
  addBitbucketRepoPullRequestComment: "executeWrite",
  resolveBitbucketRepoPullRequestComment: "executeWrite",
  reopenBitbucketRepoPullRequestComment: "executeWrite",
  approveBitbucketRepoPullRequest: "executeWrite",
  requestChangesOnBitbucketRepoPullRequest: "executeWrite",
  mergeBitbucketRepoPullRequest: "executeDestructive",
  declineBitbucketRepoPullRequest: "executeDestructive",
}

const object = { type: "object" }
const definition = {
  id: "git-pr",
  methods: {
    exec: { input: object, output: object },
    call: { input: object, output: object },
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

    // Runs one operation: as its own tool when the server lists it (`?tools=all`), else through the
    // `execute…` tool of its kind. `fields` picks what comes back.
    async function run(operation: string, inputs: Record<string, unknown>, fields: string[] | undefined, sessionID: string, signal: AbortSignal): Promise<unknown> {
      const tools = await atlassian()
      const direct = tools.get(operation)
      if (direct) {
        const picks = fields && direct.input?.properties?.responseFields ? { responseFields: fields } : {}
        return dataOf(await call(direct, { ...inputs, ...picks }, sessionID, signal))
      }
      const execute = tools.get(OPERATIONS[operation])
      if (!execute) throw new Error(`The Atlassian MCP server doesn't offer ${OPERATIONS[operation]}. Its administrator may have it off`)
      const once = () => call(execute, { name: operation, inputs, ...(fields ? { responseFields: fields } : {}), ...(cloudId ? { cloudId } : {}) }, sessionID, signal)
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
      // { sessionID, operation, inputs, fields?, confirm? } -> { data } or { error }
      call: async (input: any, context: any) => {
        const kind = Object.hasOwn(OPERATIONS, input.operation) ? OPERATIONS[input.operation] : null
        if (!kind) return { error: `Not allowed: ${input.operation}` }
        const inputs = input.inputs || {}
        if (kind === "executeDestructive" && (!inputs.prId || input.confirm !== String(inputs.prId))) return { error: "Not confirmed" }
        try {
          const data: any = (await run(input.operation, inputs, input.fields, input.sessionID, context.signal)) ?? null
          if (data && typeof data === "object" && data.error) return { error: reason(typeof data.error === "string" ? data.error : data.error.message || JSON.stringify(data.error)) }
          return { data }
        } catch (e) {
          return { error: reason(e) }
        }
      },
    })
  },
}
