# 工作时阻止电脑睡眠 · Keep computer awake

一个 DSH Host 插件：只要有 agent 正在工作，就阻止运行 DSH 的电脑因空闲而自动睡眠。

## 怎么用

1. 在 DSH 的 **插件 / Plugins** 页面确认 **工作时阻止电脑睡眠**（Keep computer awake）已启用。
2. 正常使用即可。任意 agent（包括子代理）进入运行状态时自动持有系统防睡眠请求；最后一个运行中的 agent 结束后自动释放。
3. 想临时关闭：在插件页面停用本插件。不需要时也可以卸载。

没有单独的设置开关，也不需要管理员权限或后台常驻服务。

## 行为与边界

- 阻止的是**空闲自动睡眠**（系统 suspend-on-idle）。屏幕仍可照常关闭，不阻止显示器熄屏。
- **不会**阻止手动睡眠、合盖、按电源键或系统更新触发的重启；这些是用户的明确操作。
- 统计的是 DSH 的 live agent 状态：`running` 计入。等待你审批或回答的回合仍算运行中，直到回合结束或被取消。
- 后台作业（例如 turn 结束后仍存活的 background job）和常驻终端**不单独计入**；只有仍处于运行状态的 agent 才会保持唤醒。
- DSH 关闭、插件停用或重新加载时立即释放请求；Host 异常退出时辅助进程也会自行退出，不会留下永久锁。
- 仅保护运行 DSH Host 的本机。Remote / SSH 执行主机上的工作不会阻止你这台电脑睡眠。

## 平台实现

| 平台 | 机制 |
|---|---|
| Windows | 随插件提供的 PowerShell 辅助进程调用 `SetThreadExecutionState(ES_CONTINUOUS \| ES_SYSTEM_REQUIRED)`，通过 stdin 管道与 Host 保活，管道关闭即释放。 |
| macOS | `caffeinate -i -w <Host PID>`（`-i` 只阻止空闲睡眠）。 |
| Linux | `systemd-inhibit --what=sleep:idle --mode=block cat`；释放时结束进程组。 |

Windows 使用系统自带的 Windows PowerShell 5.1，无需安装模块。macOS 与 Linux 分支按标准命令实现，但当前未在这两个平台上实测。

## 排查

插件出错时会在 Host 日志里输出 `[keep-awake]` 开头的警告，例如找不到 `powershell.exe` 或辅助进程提前退出；随后会在 5 秒到 60 秒之间退避重试。

想确认当前是否持有电源请求，可在**管理员**终端运行 `powercfg /requests`。持有期间应能看到一个 PowerShell 进程的 `EXECUTION`（执行）请求，说明中含有保持系统唤醒的标志；agent 全部空闲后该条目消失。普通权限运行 `powercfg /requests` 会被 Windows 拒绝。

## 开发信息

- 包名：`dsh-keep-awake`，DSH 版本要求：`^0.4.0-rc.1`。
- 入口：`index.js`（Host），注册 `agent/status`、`agent/created`、`agent/disposed` 监听并从 `ctx.agents.list()` 读取初始状态。
- 不写入会话日志，不注册模型工具，不发起模型请求，不联网。
