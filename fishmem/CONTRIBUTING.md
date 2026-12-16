# Contributing to MemoryCore

感谢你对 **MemoryCore**（原 `memorycore-memorycore`）的兴趣！欢迎提交 Bug 报告、评测复现结果或 PR。

## 分支规范

- **`main`**：面向公众的稳定发版分支，仅接受经过全量测试验证的发版合并。
- **`dev`**：日常开发与实验分支，所有新特性 PR 请默认指向 `dev`。

## 本地开发与验证门禁

提交 PR 前请确保以下命令全部通过：

```bash
npm ci
node plugin/selftest.mjs                                 # 294 项插件自检
node --test --test-concurrency=4 test/*.test.mjs         # 全量 445+ 单测与契约测试
npm run repro                                            # 离线评测自检（0 Key、不联网）
```

## 工程纪律

1. **零数据库、纯文件可审计**：核心记忆状态必须保持纯文本（`.jsonl` / `.md`），只追加 + 墓碑，不引入重型外部数据库依赖。
2. **默认回环安全**：`mem-proxy` 与 `mem-ui` 严禁默认绑定 `0.0.0.0`，且代理绝不落盘用户 API Key。
3. **隐私零泄露**：严禁提交任何本机真实 `memory/` 数据、个人路径或密钥。
