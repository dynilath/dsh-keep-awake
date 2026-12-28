# 工作时阻止电脑睡眠 · Keep computer awake

一个 DSH Host 插件：只要有 agent 或后台作业正在工作，就阻止运行 DSH 的电脑进入空闲睡眠，并在工作期间保持屏幕点亮。

## 怎么用

1. 在 DSH 的 **插件 / Plugins** 页面确认 **工作时阻止电脑睡眠**（Keep computer awake）已启用。
2. 正常使用即可。任意 agent（包括子代理）进入运行状态，或存在仍然存活的后台作业时，自动持有系统防睡眠请求；最后一个活动停止后，默认再保持 5 分钟宽限期，然后自动释放。
3. 想临时关闭：在插件页面停用本插件；停用会立即释放请求。不需要时也可以卸载。

没有单独的设置开关，也不需要管理员权限或后台常驻服务。

## 覆盖什么

**会保持唤醒的活动：**

- 任意 live agent 处于 `running` 状态，包括子代理。等待你审批或回答的回合仍算运行中，直到回合结束或被取消。
- 任意存活的后台作业（`running` / `stopping`），例如用 `run_in_background` 启动的 dev server、长时间编译或下载。后台作业运行时对应的 agent 通常已经空闲，但作业本身仍然计入。
- 从 `agent/status`、`agent/created`、`agent/disposed` 和可选 `jobs` 服务的事件、启动时的实时快照推导，不写会话日志，不注册模型工具，不发起模型请求，不联网。

**释放时机：**

- 最后一个 agent 与后台作业都停止后，保持 5 分钟宽限期再释放，避免两个回合之间的短暂空隙让已经到期的系统空闲计时器立刻触发睡眠。
- 停用或重载插件、DSH 退出时立即释放。Host 异常退出时辅助进程也会自行退出，不会留下永久锁。

## 行为与边界

- Windows 上同时持有 **系统** 与 **显示器** 唤醒请求。只持有系统请求时，在 Modern Standby（S0 低功耗待机）机器上，显示器因空闲关闭本身就可能让 Windows 进入待机并挂起正在跑的任务，所以工作期间屏幕不会自动关闭。
- **不会**阻止手动睡眠、合盖、按电源键或系统更新触发的重启；这些是用户的明确操作。
- 常驻终端不算后台作业，不单独计入；只有运行中的 agent 或注册在 `jobs` 服务里的后台作业会计入。
- DSH 关闭、插件停用或重新加载时立即释放请求。
- 仅保护运行 DSH Host 的本机。Remote / SSH 执行主机上的工作不会阻止你这台电脑睡眠。
- 电池供电时 Windows Modern Standby 可能进一步限制唤醒请求；需要整夜无人值守时建议插电，并确认系统没有因低电量执行休眠。

## 平台实现

| 平台 | 机制 |
|---|---|
| Windows | 随插件提供的 PowerShell 辅助进程调用 `SetThreadExecutionState(ES_CONTINUOUS \| ES_SYSTEM_REQUIRED \| ES_DISPLAY_REQUIRED)`，通过 stdin 管道与 Host 保活，管道关闭即释放。 |
| macOS | `caffeinate -d -i -w <Host PID>`（`-d` 保持显示器点亮，`-i` 阻止空闲系统睡眠）。 |
| Linux | `systemd-inhibit --what=sleep:idle --mode=block cat`；释放时结束进程组。 |

Windows 使用系统自带的 Windows PowerShell 5.1，无需安装模块。macOS 与 Linux 分支按标准命令实现，但当前未在这两个平台上实测。

## 排查

插件出错时会在 Host 日志里输出 `[keep-awake]` 开头的警告，例如找不到 `powershell.exe` 或辅助进程提前退出；随后会在 5 秒到 60 秒之间退避重试。

想确认当前是否持有电源请求，可在**管理员**终端运行 `powercfg /requests`。持有期间应能看到 PowerShell 进程的执行与显示请求；agent 和后台作业全部停止并过了宽限期后，该条目消失。普通权限运行 `powercfg /requests` 会被 Windows 拒绝。

如果仍然中途睡眠，可查看系统日志里的 `Microsoft-Windows-Kernel-Power` 事件 506/507（进入/退出 Modern Standby 及原因）和 `Microsoft-Windows-Power-Troubleshooter` 事件 1（睡眠/唤醒时间）。若原因是手动睡眠、合盖或低电量策略，需要调整对应的系统设置，而不是继续加应用层唤醒请求。

## 开发信息

- 包名：`dsh-keep-awake`，DSH 版本要求：`^0.4.0-rc.1`。
- 入口：`index.js`（Host）。
- 默认空闲宽限期 5 分钟；测试时可用环境变量 `DSH_KEEP_AWAKE_GRACE_MS`（毫秒，最大 1 小时）覆盖。
