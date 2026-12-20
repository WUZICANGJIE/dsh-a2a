# DSH A2A

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 中调用已配置的 A2A v1.0 智能体，也可让 Hermes 等对端向 DSH 发送文本任务。

```sh
dsh plugin --profile web add @wuzicangjie/dsh-a2a
```

重启 DSH，刷新网页，打开 **设置 → A2A**。在**出站连接**中添加对端名称、基址和令牌，保存后点击**测试连接**。点击卡片右上角的测试结果，查看协议能力、技能或失败原因。测试只读取公开能力卡片，不代表已获任务权限。非回环地址携带令牌必须使用 HTTPS。

- **出站连接**：`a2a_list` 查看对端，`a2a_send` 发送消息，`a2a_task` 查询，`a2a_cancel` 取消。同一 DSH 会话自动续聊；`new_conversation: true` 重开，`context_id` 指定对话。同一对端的同一对话按顺序发送，前一任务结束后才发送下一条；不同对话可并行。
- **等待与超时**：默认等待结果，`wait: false` 请求提前返回任务 ID。支持流式传输的对端优先使用 SSE；收到任务 ID 后，即使等待超时，后台仍可继续接收最多 30 分钟，并向原会话通知结果。非流式对端若忽略 `returnImmediately`，仍可能阻塞。只有 `retry_safe: true` 表示尚未发送，可安全重试；否则请先用任务 ID 查询或取消，无 ID 也不能断定对端未执行。
- **入站连接**：默认关闭。设置独立 Bearer 令牌后开启，在线后可复制 Agent Card 和 RPC 地址。反代时填写对端可达的对外基址。卡片 `/.well-known/agent-card.json` 和 `/.well-known/agent.json` 公开，`POST /a2a` 需要令牌。不要同时启用占用相同路径或工具名的插件。
- **权限**：仅向受信网络开放，限制来源 IP。持有令牌者共享任务和上下文；请求会进入 DSH 日志和模型。`safe` 仅开放选定读取和检索工具，**不是文件沙箱**；`full` 按宿主审批策略开放本地工具。两种模式均禁止 A2A 回调、子代理和工作流等派生入口。`full` 可执行本地命令，并非安全隔离。默认工作区为配置目录下的 `.a2a-sessions`，单次运行限时 30 分钟。修改入站设置会停止当前任务。

配置在 `~/.dsh/profiles/<profile>/dsh-a2a.json`，插件的 `dsh-a2a.json` 不保存明文令牌。令牌交由 DSH 凭据服务管理，默认本地后端为权限 `0600` 的明文 YAML 文件，并非加密密钥环。若需令牌完全不落盘，请留空令牌框，使用编辑页显示的环境变量注入；不同 Profile 使用不同引用。已保存的长引用可继续使用，更新或清除令牌、更换出站地址时会轮换。旧版未隔离的令牌不自动继承，请重新配置。入站会话日志由 DSH 持久化，同一 Profile、工作区和 `contextId` 可跨重启恢复；任务元数据和出站续聊映射仅保留在内存中。模型因 `max-tokens` 停止时，任务返回 `metadata.truncated: true`。仅支持 v1.0 文本，不转换旧版协议。

开发：Node.js 22+，`npm ci --ignore-scripts`、`npm test`。修改源码后运行 `npm run build`。代码由 AI 编写，未经完整安全审计。自 0.2.0 起采用 [MITNC-1.0（MIT + NO CLAUDE）](LICENSE)。
