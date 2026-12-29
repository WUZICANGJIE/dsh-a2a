# DSH A2A

**简体中文** · [English](https://github.com/WUZICANGJIE/dsh-a2a/blob/main/docs/README.en.md)

让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 把任务交给另一个智能体，或让 Hermes 等客户端把任务发给 DSH。双方都需要支持 A2A v1.0 文本消息。

![出站连接与点击在线状态后显示的技能（两张界面截图，示例配置）](https://raw.githubusercontent.com/WUZICANGJIE/dsh-a2a/main/docs/images/overview.png)

## 安装（DSH Web 0.4）

如果已有插件占用相同的工具名或 `/a2a` 路径，请先停用它。

```sh
dsh plugin --profile web add @wuzicangjie/dsh-a2a
```

刷新 DSH 网页。

## 开始使用

1. 打开 **插件 → A2A → 设置**，在「出站连接」中点「添加连接」，填写名称、连接地址和令牌。向非回环地址发送令牌必须使用 HTTPS。
2. 保存后点「测试连接」。点测试结果可以查看对方公布的技能。测试成功只说明能读取能力卡片，不代表有权发送任务。
3. 在聊天里试试：「列出可用的 A2A 智能体，先不要发送任务。」确认对端后，再说明要发给谁、做什么。

## 让其他智能体调用 DSH

只向外发任务时，请保持入站连接关闭。需要接收任务时，设置独立的 Bearer 令牌，并限制来源 IP。持有令牌的人共享任务和上下文，输入会进入 DSH 日志和模型。

`safe` 只开放部分读取和检索工具，**不隔离文件**。使用默认 PTC 预设时，入站 `safe` 会话直接调用宿主允许的只读工具，不开放 `run_code`。`full` 可以按宿主审批策略执行本地命令。修改入站设置会停止当前任务。

<details>
<summary>发送、续聊与超时重试</summary>

用 `a2a_list` 查看对端，`a2a_send` 发送，`a2a_task` 查询，`a2a_cancel` 取消。同一会话默认续聊；`new_conversation: true` 另开，`context_id` 指定对话。同一对话串行处理，不同对话可并行。

`wait: false` 请求提前返回任务 ID。插件优先用 SSE 流式接收；拿到任务 ID 后，即使等待超时，也可能在后台继续接收最多 30 分钟。非流式对端可能忽略 `returnImmediately`。只有 `retry_safe: true` 才能确认尚未发送。否则请先查任务状态，不能因为没拿到 ID 就重发。

</details>

<details>
<summary>入站地址、令牌与日志</summary>

连接上线后可复制 Agent Card 和 RPC 地址。使用反向代理时，填写对端能访问的对外基址。`/.well-known/agent-card.json` 和 `/.well-known/agent.json` 公开，`POST /a2a` 需要令牌。仅向可信网络开放。两种权限模式都禁止 A2A 回调和再委派。单次运行上限 30 分钟。

`dsh-a2a.json` 不含明文令牌，但 DSH 默认在本地用权限为 `0600` 的明文 YAML 保存凭据。要避免令牌落盘，留空令牌框并用编辑页指定的环境变量。旧版未隔离的令牌需要重新配置。

同一配置、工作区和 `contextId` 下的入站对话可跨重启恢复；任务元数据和出站续聊映射只保存在内存。模型达到输出上限时，结果会标注 `metadata.truncated: true`。

</details>

---

[npm](https://www.npmjs.com/package/@wuzicangjie/dsh-a2a) · [MITNC-1.0 (MIT + NO CLAUDE)](https://github.com/WUZICANGJIE/dsh-a2a/blob/main/LICENSE)

代码由 AI 编写，未经完整安全审计。
