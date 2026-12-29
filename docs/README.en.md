# DSH A2A

[简体中文](../README.md) · **English**

Send a task from [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) to another agent, or let a client such as Hermes send tasks to DSH. Both ends must support A2A v1.0 text messages.

![Two views of a sample agent: its connection status and advertised skills](images/overview.png)

## Install (DSH Web 0.4)

Disable any plugin using the same tool names or the `/a2a` path first.

```sh
dsh plugin --profile web add @wuzicangjie/dsh-a2a
```

Reload DSH Web.

## Get started

1. Open **Plugins → A2A → Settings**. Under **Outbound connections**, click **Add connection** and enter the name, URL and token. Sending a token to a non-loopback address requires HTTPS.
2. Save and click **Test connection**. Click the result to see advertised skills. A successful test means the Agent Card is readable, not that you can submit tasks.
3. Try asking: “List the available A2A agents without sending a task.” Then name the agent and describe the task you want to send.

## Let other agents call DSH

Leave inbound connections off unless you need to receive tasks. To enable them, set a separate Bearer token and restrict source IPs. Token holders share tasks and context. Requests enter DSH logs and go to the model.

`safe` allows selected read and search tools. **It is not a file sandbox.** With the default PTC preset, inbound `safe` sessions call permitted read-only tools directly, without `run_code`. `full` can run local commands under the host’s approval policy. Changing inbound settings stops active tasks.

<details>
<summary>Sending, continuing and retrying tasks</summary>

Use `a2a_list` to list peers, `a2a_send` to send, `a2a_task` to check status and `a2a_cancel` to cancel. The same session continues the conversation. Use `new_conversation: true` to start over or `context_id` to select a conversation. Messages run in order within a conversation. Separate conversations can run in parallel.

`wait: false` asks for a task ID immediately. The plugin prefers SSE. Once it receives an ID it may keep listening for up to 30 minutes after a timeout. Non-streaming peers may ignore `returnImmediately`. Only `retry_safe: true` confirms nothing was sent. Otherwise check status first. A missing ID does not mean the peer did nothing.

</details>

<details>
<summary>Inbound addresses, tokens and logs</summary>

Copy the Agent Card and RPC URLs once online. Behind a reverse proxy, set the public base URL reachable by the peer. `/.well-known/agent-card.json` and `/.well-known/agent.json` are public. `POST /a2a` requires a token. Use trusted networks only. Both modes block A2A callbacks and further delegation. Runs are limited to 30 minutes.

`dsh-a2a.json` contains no plaintext tokens, but DSH’s default local credential store uses plaintext YAML with `0600` permissions. To keep tokens off disk, leave the token field blank and set the environment variable shown in the editor. Reconfigure legacy tokens that lacked profile isolation.

Inbound chats can resume after a restart with the same profile, workspace and `contextId`. Task metadata and outbound conversation mappings live only in memory. A reply cut short by the model’s token limit carries `metadata.truncated: true`.

</details>

---

[npm](https://www.npmjs.com/package/@wuzicangjie/dsh-a2a) · [MITNC-1.0 (MIT + NO CLAUDE)](https://github.com/WUZICANGJIE/dsh-a2a/blob/main/LICENSE)

AI wrote the code. It has not had a full security audit.
