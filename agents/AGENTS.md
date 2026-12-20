# Agent instructions

- Never add "Co-Authored-By" trailers or any AI/agent attribution to commits, PRs, or other artifacts.
- Keep responses short and direct: lead with the answer, use brief bullet points, and skip filler or long explanations unless I ask for more.
- No emojis in responses, code, commits, or any other output.

## Model providers in OpenCode

When picking a model in OpenCode (subagents, reviews, sessions), prefer the OpenCode Go provider (`opencode-go/...`) whenever it offers the model or an equivalent: it is a flat subscription, so make full use of its included tokens instead of paying per token elsewhere. Look the ID up with the models tool instead of guessing. Only use another provider when Go does not offer the model I named, or when a rule below says so (the Zen free tier is still fine, since it costs nothing). Never pick a paid Zen (`opencode/...`) model when Go has it.

## DeepSeek subagents

When I ask for DeepSeek subagents ("clankers de DeepSeek"), always use DeepSeek V4.1 Flash, never Pro unless I ask. How to launch them depends on the host:

- **T3 Code** (`delegate_task` is available): `delegate_task` on provider instance `opencode` with the model below.
- **OpenCode** (its `subagent` tool is available): the `subagent` tool with agent `deepseek-flash-free` (Zen free) or `deepseek-flash` (OpenCode Go), chosen by the model rules below; run it in the background when other work can go on meanwhile.

Model:

1. Zen free `opencode/deepseek-v4.1-flash-free` when it is still offered and its free quota is not spent: `ai-usage | jq .freeModels` lists `deepseek-v4.1-flash-free` under `zen` and has no `limits.zen`. Without `ai-usage`, just try it.
2. Otherwise OpenCode Go `opencode-go/deepseek-v4.1-flash`. Also relaunch a Zen free child there if it fails on quota (429 / `provider.quota`).

Never the paid Zen `opencode/deepseek-v4.1-flash`.
