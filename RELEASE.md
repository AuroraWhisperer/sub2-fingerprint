## 更新内容

- 改用 Dubias 挑战题和指纹检测器，固定请求 `gpt-6.3-astra`，推理强度为 `low`。浏览器在本地对 83 个候选模型评分。
- 每个账号答完即显示结果。共享 Probe 分组的账号依次检测，同一账号最多同时发送三题。
- 浅色和深色主题改用蓝灰色。三题都有效且首选模型置信度达到 75% 时，右上角以绿色标示 GPT-6.3 Astra，红色标示其他模型。低于阈值时显示“待确认”，一两题有效时仅显示排名。
- 点击账号卡片底部可展开完整候选列表。置信度只反映参考库内的相对可能性，无法证明模型身份。

## 升级

现有 Probe 模式安装可在页面点击“检查更新”，或在服务器运行以下命令。更新会保留现有配置。

```sh
sudo sh /opt/sub2-fingerprint/update.sh
```

从 v0.2.x 的 Codex 客户端模式升级时，请先按运维说明备份并迁移配置，再执行命令行更新。成功后再次运行同一命令，补齐页面更新服务。

[安装、更新与卸载](https://github.com/AuroraWhisperer/sub2-fingerprint/blob/v0.4.1/deploy/DEPLOYMENT.md) · [完整改动](https://github.com/AuroraWhisperer/sub2-fingerprint/compare/v0.4.0...v0.4.1)
