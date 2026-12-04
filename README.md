# pi-async-jobs

给 [pi](https://github.com/earendil-works/pi) 编码 agent 加两件事：**前台超时守护** + **后台任务**。

一条命令跑太久，整个回合就卡死。这个扩展给内置工具加墙钟上限：超时直接杀掉（bash 连进程树一起杀），
并把一条「改用后台任务」的结果返回给模型。后台任务 `job_start` 立即返回 job id，跑完 / 失败 / 超时
会主动往会话里推一条消息。

## 安装

```bash
pi install npm:pi-async-jobs
```

装完在 pi 里 `/reload`（或重启）。

## 前台超时

被包裹的内置工具：`bash`、`powershell`（仅 Windows）、`read`、`grep`、`find`、`ls`、`write`、`edit`。
注册时沿用内置实现和渲染器，只在 `execute` 外面套一层计时器，结果结构不变。

默认上限（秒）：

| 工具 | 默认 | 说明 |
| --- | --- | --- |
| `bash` / `powershell` | 30 | 超时交给 shell 后端杀进程树 |
| `read` | 20 | |
| `grep` / `find` | 20 | |
| `ls` | 10 | |
| `write` / `edit` | 0（关闭） | 中途终止可能留下半个文件，默认不启用 |

模型自己传的 `timeout` 只会被**压低**，不会突破上限。超时返回给模型的文字里会写明：改用
`job_start`，以及去 `async-jobs.json` 调大 `timeouts.<tool>`。

**管不到的工具**（MCP、其它扩展、codemode 里嵌套的调用）：用 watchdog。超过阈值后
- TUI 里给一条 warning 通知；
- 给模型一条 steer 消息，提示这次调用已经太久、以后这类活该走 `job_start`；
- `watchdog.hardAbort: true` 时直接 `ctx.abort()` 中断当前回合。

watchdog 默认 60s，只警告不杀。**人机交互类工具一律放过**（`ask_user_question`、`contact_supervisor`、
`subagent*`、`computer_*`、`browser*` 等，见 `watchdog.exempt`）：它们的耗时是用户在思考，
催模型没用。

## 后台任务

| 工具 | 作用 |
| --- | --- |
| `job_start` | `{ command, title?, cwd?, timeout? }`，立即返回 job id 和日志路径 |
| `job_list` | `{ include_finished? }`，状态 / 耗时 / 退出码 / 标题 |
| `job_output` | `{ id, lines?, pattern? }`，读日志尾部，可用正则过滤 |
| `job_kill` | `{ id }`，SIGTERM 进程组，5s 后 SIGKILL |

### 等待协议

起完 job 后模型必须：`job_output` 确认在跑 → **回用户一句**「XX 在后台跑，约 N 分钟」→ 结束本轮，等完成消息把它唤醒。

`promptGuidelines` 明令禁止：用 `bash "sleep N"` 凑时长、循环 `job_output` 轮询、等待期间一言不发。
起完 job 一路 sleep 29s 刷时间是最常见的退化行为——用户那边 6 分钟零文字，跟挂死没法区分。

### 任务标题

`title` 是给人看的标签，不是命令。扩展会强制约束：

- 单行、≤48 字符，超长按词边界截断加省略号
- 模型漏传、或把命令原文/命令开头塞进 `title` 时，自动改写成从命令派生的短标签
  （跳过 `cd x &&`、`FOO=1`、`sudo` 前缀，取前 3 个词，去掉路径）
- `promptGuidelines` 里要求模型给 3–6 个词的具体名字，禁止 "job"/"command" 这类空标签

效果：通知头变成 `[async-job] j1 “install deps” ✅ finished in 42.1s`，`job_list` 第一列是标题，
命令只在后面附带，方便扫。

任务跑完、失败、超时都会推一条消息（`customType: "async-job"`）：

```text
[async-job] j1 ✅ finished in 42.1s · exit 0
$ npm run build

Log: ~/.pi/agent/async-jobs/j1.log — read it with job_output({ id: "j1" }).
```

失败和超时会把最后 15 行输出直接贴进消息，省一轮 `job_output`。
消息用 `followUp + triggerTurn` 投递：agent 空闲时立刻唤醒，正在跑就等这一轮结束再送。

后台进程是 detached 的（自己的进程组，收不到终端 SIGHUP），但**不会**变成孤儿：
pi 关闭（`/quit`、`Ctrl+D`、`Ctrl+C`×2、关闭终端、`SIGTERM`）或切换会话
（`/reload`、`/new`、`/resume`、`/fork`）时，所有在跑的任务先 `SIGTERM`，3 秒内没退的补 `SIGKILL`。
日志留在 `~/.pi/agent/async-jobs/`（7 天后自动清理）。

若确实要让任务在 pi 退出后继续跑（长构建、下载），关掉这个行为：

```json
{ "jobs": { "notify": true, "killOnExit": false } }
```

人工操作：

```text
/jobs              # 列出所有任务
/jobs log j1       # 看日志尾部
/jobs kill j1      # 杀掉
```

## 配置

`<agentDir>/async-jobs.json`（默认 `~/.pi/agent/async-jobs.json`，`/reload` 或新会话生效）：

```json
{
  "timeouts": { "bash": 30, "read": 20, "grep": 20, "find": 20, "ls": 10, "write": 0, "edit": 0 },
  "watchdog": {
    "default": 60,
    "hardAbort": false,
    "perTool": { "mcp__slow__query": 20 },
    "exempt": ["ask_user_question", "contact_supervisor", "subagent*", "computer_*", "browser*", "window*", "clipboard*", "recording*", "diagnostics*"]
  },
  "jobs": { "notify": true, "killOnExit": true }
}
```

`watchdog.exempt` 是默认放过的交互式工具（通配符）：这类工具的耗时是人造成的，
催模型也没用，硬 abort 更糟糕。要监控某个被豁免的工具，在 `perTool` 里显式写一个值即可
（`perTool` 优先于 `exempt`）；写 `0` 则彻底关掉该工具的监控。

环境变量（临时覆盖，优先级最高）：

```bash
PI_TOOL_TIMEOUT=60 pi        # 所有内置工具统一 60s
PI_BASH_TIMEOUT=10 pi        # 只改 bash
```

写 `"timeouts": { "bash": 0 }` 就是关掉 bash 上限（回到 pi 原生行为）。

## 限制

- 只包裹**内置**工具。第三方工具的 `execute` 拿不到，只能用 watchdog 提醒 / abort。
- `--no-builtin-tools` 场景下本扩展仍会注册这些工具。要保留原生行为就把对应 `timeouts` 设 0，
  或不要装本扩展。
- 后台任务没有 PTY，交互式命令（`vim`、需要 TTY 的 CLI）跑不起来。
- 任务表在内存里：pi 重启后 `job_list` 是空的，老日志仍在磁盘上。

## 开发

仓库只有 `index.ts`，pi 用 jiti 直接加载 TypeScript，没有构建步骤。

```bash
pi -ne -e ./index.ts          # 只加载本扩展试跑
```

## 发布

推 `v*` tag，GitHub Actions 用 OIDC trusted publishing 自动发布（无需 `NPM_TOKEN`，自动带 provenance）：

```bash
npm version patch
git push --follow-tags
```

## License

MIT
