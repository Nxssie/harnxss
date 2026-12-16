# Agent instructions

- Never add "Co-Authored-By" trailers or any AI/agent attribution to commits, PRs, or other artifacts.
- Keep responses short and direct: lead with the answer, use brief bullet points, and skip filler or long explanations unless I ask for more.
- No emojis in responses, code, commits, or any other output.

## DeepSeek subagents

When I ask for DeepSeek subagents ("clankers de DeepSeek"), launch them with `delegate_task` on provider instance `opencode`, always DeepSeek V4.1 Flash, never Pro unless I ask:

1. Zen free `opencode/deepseek-v4.1-flash-free` when it is still offered and its free quota is not spent: `ai-usage | jq .freeModels` lists `deepseek-v4.1-flash-free` under `zen` and has no `limits.zen`. Without `ai-usage`, just try it.
2. Otherwise OpenCode Go `opencode-go/deepseek-v4.1-flash`. Also relaunch a Zen free child there if it fails on quota (429 / `provider.quota`).

Never the paid Zen `opencode/deepseek-v4.1-flash`.
