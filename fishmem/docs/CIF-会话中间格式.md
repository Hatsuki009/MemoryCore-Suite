# 会话中间格式（Conversation Interchange Format，简称 CIF）

> 版本：1 · 2026-11-28
>
> 为什么要有这个：抽取器和叙事器只认 CIF，不认任何平台的原始格式。
> 各平台自己写一个「原始 → CIF」的转换器，核心代码就永远不用改。
>
> 现在只实现 DSH 一个转换器（`tools/cif-from-dsh.mjs`）。
> 以后要支持 Claude Code / Codex / ChatGPT 导出，只需再加一个转换器。

## 格式

JSONL，一行一条消息。**没有嵌套结构**，纯平铺：

```json
{"role":"user","text":"...","time":"2026-11-02T06:49:20.610Z","session":"session-xxx","cwd":"Z:\\...","origin":"user"}
{"role":"assistant","text":"...","time":"2026-11-02T06:49:25.000Z","session":"session-xxx"}
```

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `role` | ✅ | `user` / `assistant`。将来若有 `system` / `tool`，转换器应**自行丢弃**，不要写进来 |
| `text` | ✅ | 纯文本正文。图片、附件、工具调用一律不进这个字段（要留就写别的字段，核心代码不读） |
| `time` | ✅ | ISO 8601 带时区。**必须是真实发生时间**，不是导出时间——叙事层靠它排序 |
| `session` | ✅ | 会话标识。同一轮对话内的消息应该同值。转换器自己保证唯一即可 |
| `cwd` | ❌ | 工作目录（如有）。给叙事层判断"这次在哪干活" |
| `origin` | ❌ | `user` / `subagent` / `bot`。**子代理的会话建议标出来**——它们的内容是工作日志，不是知识 |
| `meta` | ❌ | 任意附加信息，核心代码不读，只透传 |

## 硬性约定

1. **`text` 必须是干净正文**。系统注入（runtime context、角色卡、技能清单、工具结果）**在转换阶段就要丢掉**，不要指望核心代码去过滤。
   理由：每个平台的注入格式都不同，核心代码不该知道那些细节。

2. **`role` 只有两个值**。工具调用、函数结果、系统消息——转换器自己消化掉，或整条丢弃。

3. **`time` 用 UTC 或带偏移的 ISO**。核心代码统一按 +08:00 显示（可配置），但**不猜时区**。
   DSH 的坑：会话文件的 `time` 是毫秒时间戳，`start` 字段是 UTC ISO —— 混用会让日期错一天。

4. **一行一条，不换行**。`text` 里的换行用 `\n` 转义。

5. **按时间正序**。核心代码不排序（避免重复排序），但转换器要保证有序。

## 为什么不用 Markdown 或 JSON 数组

- JSON 数组：大文件要整个读进内存，10 万条消息会 OOM
- Markdown：无法可靠区分"用户说的话"和"注入的系统提示"（格式太多变）
- JSONL：流式读、一行坏了不影响其他行、`git diff` 可读

## 转换器清单

| 平台 | 脚本 | 状态 |
|---|---|---|
| DSH（DeepSeek Harness） | `tools/cif-from-dsh.mjs` | ✅ 已实现 |
| Claude Code | — | 未实现 |
| Codex | — | 未实现 |
| OpenAI 导出 | — | 未实现 |

## 核心代码怎么用

```js
import { readCif } from './cif.mjs';

const msgs = readCif('path/to/conversation.jsonl');   // 返回数组
// 或者流式：for await (const m of iterCif(path)) { ... }
```

`cif.mjs` 只做三件事：校验字段、丢弃不合格的行、给默认值。
**不做任何平台相关的判断**（比如"DSH 的 user/message 要跳过注入"——那是转换器的事）。
