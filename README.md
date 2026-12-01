# dsh-niubash-shell

让 DeepSeek Harness 使用 niubash 作为 shell ，并在挂载期间把 pwsh 隐藏起来，随包自带Niubash 1.5.0运行时，装好即可用，不需要另外下载任何东西。

## 做了什么

| 行为 | 说明 |
| --- | --- |
| 提供 `niu` 工具 | 模型可见的 Bash 执行入口|
| 隐藏 `pwsh` | 插件卸载后 `pwsh` 自动恢复 |
| 自带运行时 | 完整 Niubash 1.5.0 随包发布，离线可用 |


## 安装

**DSH Desktop： 插件 > 添加插件**，输入 `dsh-niubash-shell`，点安装，然后重启。

**或者自定义 profile：** 把 `<profile>` 换成`web`或`desktop`：

```sh
dsh plugin --profile <profile> add dsh-niubash-shell
```

装完重启。

## 卸载

**DSH Desktop：** 在 **插件** 里删除。
**或者：**

```sh
dsh plugin --profile <profile> remove dsh-niubash-shell
```

然后重启。`pwsh` 工具会随插件一起恢复。

**卸载后需要手动删除运行时缓存。** 插件首次运行时会把自己解包到 `~/.dsh/dsh-niubash-shell/`（约 108 MB），这个目录不会随卸载一起删除，需要手动清理。

## License

MIT。完整条文见 [LICENSE](./LICENSE)。

