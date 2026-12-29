# sbcode

众所周知，Antigravity CLI [难用得要死](https://github.com/google-antigravity/antigravity-cli/issues/1641)，PowerShell 的傻逼语法天天害 agent [删掉用户目录](https://github.com/openai/codex/issues/32684)，hashline edit 连 Fable 都得先 `edit failed` 一次。于是，我们隆重推出了**三合一**。

> `sb` 是 sandbox 的缩写（绝对不是傻逼的意思），仓库里的 `agy.sb` 和 `powershell.sb` 可以作证。

## 设计理念

把所有难用的东西叠在一起，折磨模型。

`agy` 自带的命令、文件和网页工具全部禁用，模型手里只剩 PowerShell 和 hashline edit。读文件得写 PowerShell，在 macOS 和 Linux 上也一样。想用 PowerShell 顺手把文件改了，项目是只读的，只能去写 hashline。写错了 `edit failed`，写对了 tag 当场作废，下次改这个文件还得回 PowerShell 重新读一遍。想偷偷用别的工具，会话直接结束。

```mermaid
flowchart LR
  Model[模型] --> PS[PowerShell]
  PS -- 只能看，不能改 --> Edit[hashline edit]
  Edit -- edit failed --> Edit
  Edit -- 改对了，tag 作废 --> PS
  Model -- 想用别的工具 --> Dead[会话结束]
```

## 安装

先准备好 [Bun](https://bun.sh) 1.5+ 和 [`agy`](https://github.com/google-antigravity/antigravity-cli)。对，`agy` 还是得装，并且要用 `agy login` 登录。`GEMINI_API_KEY` 和 `AGY_ADC_AUTH` 不会传给它。

```sh
git clone https://github.com/Ikaleio/sbcode.git
cd sbcode
bun install
bun link    # 可选，注册全局 sbcode 命令
```

`bun install` 会贴心地下载一份 PowerShell 7.7.1 到 `.runtime/`，并校验 SHA-256。没装过 PowerShell 的人也逃不掉。下载中断时用 `bun run setup` 重试。

| 平台 | 架构 | 额外要求 |
|---|---|---|
| macOS | arm64 | 无 |
| Linux（glibc） | x64、arm64 | 内核 6.2+，已启用 Landlock |
| Windows | x64、arm64 | 系统支持 [MXC](https://www.npmjs.com/package/@microsoft/mxc-sdk) 原生 ProcessContainer |

## 使用

```sh
sbcode ~/code/my-app             # YOLO，补丁自动写入（默认）
sbcode --review ~/code/my-app    # 每个补丁先经你批准
sbcode --lang en .               # 用英文界面体验同样的东西
```

没有执行 `bun link` 时，在仓库目录里用 `bun tui.ts <项目目录>` 启动。

- hashline 总有写对的时候，而默认模式会直接写入。开工前先提交一次，方便用 Git 回退。
- 不写项目目录时，打开的是 sbcode 自带的 `playground/`，不是当前目录。
- 项目目录不能包含 sbcode 自身。它不能参与自己的改进。
- 界面语言默认跟随系统，也可以设置 `SBCODE_LANG=zh|en`。

| 按键 | 作用 |
|---|---|
| `Enter` / `Ctrl+J` | 发送 / 换行 |
| `Esc` | 取消当前任务 |
| `Ctrl+N` / `Ctrl+B` / `Ctrl+X` | 新建 / 切换 / 关闭会话 |
| `Ctrl+P` / `Ctrl+T` | 选择模型 / 推理强度 |
| `Ctrl+O` | 展开工具的输入和输出，围观它怎么失败的 |
| `Ctrl+D` | 查看已写入的变更 |
| `Ctrl+Y` / `Ctrl+R` | 批准 / 拒绝补丁（`--review`） |
| `Ctrl+L` | 切换中英文 |
| `Ctrl+G` / `Ctrl+Q` | 全部快捷键 / 退出 |

## 沙箱是认真的

要折磨的是模型，不是你的硬盘。PowerShell 和它启动的所有子进程，都由操作系统限制为只能写临时目录。能读到什么取决于平台：

| 平台 | 实现 | 读取范围 |
|---|---|---|
| macOS | `sandbox-exec` | 除 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.gemini`、`~/.config/gh` 和钥匙串目录外，当前用户能读的都能读 |
| Linux | Landlock + seccomp | 不限制，当前用户能读的都能读 |
| Windows | MXC ProcessContainer | 只授权项目、内置 PowerShell、系统目录、`PATH` 和常见工具链目录 |

> [!WARNING]
> 这条不是玩笑：沙箱防误删，不防泄密。三个平台都允许 PowerShell 联网，它读得到的内容就有可能被发出去。不要用 sbcode 打开不信任的项目。

`agy` 每次调用工具前还要领取一次性许可。它要是想用这两个以外的工具，会话当场结束。

## 产品特性

- `git commit`、安装依赖、原地构建都会失败，因为项目对 PowerShell 只读。构建输出和缓存请指向 `$env:TEMP`。
- 命令的 `HOME` 也是临时目录，所以读不到你的 Git、npm 等用户配置。代理环境变量同样不会传入。
- hashline 只处理 1 MiB 以内的 UTF-8 文本，改不了隐藏文件（如 `.gitignore`、`.github/`）、符号链接和硬链接，也不能删除或重命名文件。
- 单条命令最长 5 分钟，`--review` 等你批准最长 5 分钟，单轮任务最长 15 分钟。单轮超时后会话关闭。
- 最多同时打开 8 个会话，可以并行 `edit failed`。关闭会话后，对话记录随临时目录一起删除。

## 开发

```sh
bun run check               # 类型检查
bun run bundle              # 打包当前平台
bun run bundle linux-x64    # 打包指定平台
```

产物是 `dist/sbcode-<平台>.tar.gz`，约 130–180 MB，内含源码、依赖和一整个 PowerShell。目标机器仍需安装 Bun 和 `agy`，解压后运行 `bun sbcode/tui.ts <项目目录>`。可选平台为 `darwin-arm64`、`linux-x64`、`linux-arm64`、`win32-x64`、`win32-arm64`。

| 文件 | 内容 |
|---|---|
| `tui.ts`、`terminal.ts`、`i18n.ts` | 界面与按键、终端渲染与输入、中英文文案 |
| `agent.ts`、`agy.sb`、`gate.js` | 启动并看住 `agy`：ACP 会话、MCP 工具、macOS 沙箱、调用许可 |
| `powershell.ts`、`runner.ps1` | 启动 PowerShell、给 `Get-Content` 的输出加上行号和 tag |
| `powershell.sb`、`linux.ts`、`windows.ts` | 各平台的 PowerShell 沙箱 |
| `tools.ts` | hashline 补丁的校验与写入，`edit failed` 的主要产地 |
| `sbcode.md` | 系统提示词 |
| `runtime.ts`、`setup.ts`、`bundle.ts` | PowerShell 版本与校验和、下载、打包 |

新增源文件时，记得同步加进 `bundle.ts` 的文件清单。

hashline 由 [oh-my-pi](https://github.com/can1357/oh-my-pi) 的 `@oh-my-pi/pi-natives` 提供。

## 许可证

[MIT](LICENSE)
