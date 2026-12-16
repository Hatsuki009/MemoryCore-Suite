// memorycore/src/lora-kit.mjs —— 检索 LoRA 标准化方法、多格式训练集转换与云端/本地双端切换（P12）
//
// 设计原则（只提供标准方法、接口与格式转换，绝不绑死特定云厂商或本地硬件）：
//   1. 数据集导出（exportLoraDataset）：从当前记忆库提炼「二级补缺追问 (followup)」与
//      「检索扩词 (expand)」标准微调样本，默认支持可选 PII/盘符脱敏（redact），
//      原生输出 openai / alpaca / sharegpt 三大行业通用 JSONL 格式。
//   2. 无损格式互转（convertLoraDataset）：openai（百炼/火山/OpenAI/Fireworks/Together）
//      ↔ alpaca（LLaMA-Factory/Unsloth）↔ sharegpt（Axolotl/Swift）任意互转。
//   3. 双端推理接口一键切换（configureLoraBackend）：云端 Serverless LoRA 端点与本地
//      llama-server --lora 端点共享同一 OpenAI 兼容协议，密钥仅存 apiKeyEnv 绝不落盘明文。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { mergeConfig, parseConfig, serializeConfig } from './config.mjs';
import { extractEntities } from './entities.mjs';
import { buildEntityIndex } from './entity-bridge.mjs';
import { loadLibrary, seqOf } from './store.mjs';

export const LORA_FORMATS = ['openai', 'alpaca', 'sharegpt'];
export const LORA_TASKS = ['followup', 'expand', 'all'];

const FOLLOWUP_SYSTEM =
  '你是检索补缺助手。根据用户问题与第一轮已召回记忆，输出 1~2 个同语言短检索词（JSON 数组）用于补捞缺失的第2跳事实；若已足够回答输出 []。只输出 JSON 数组。';
const EXPAND_SYSTEM =
  '你是检索扩词助手。根据用户查询输出 3~6 个高区分度同义词或关联实体（JSON 数组）用于召回长期记忆。只输出 JSON 数组。';

function redactSensitive(text) {
  return String(text ?? '')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[API_KEY]')
    .replace(/(?<![A-Za-z])[A-Za-z]:\\[^\s"'<>|]+/g, '[LOCAL_PATH]')
    .replace(/\/(?:Users|home)\/[^\s"'<>|]+/g, '[USER_PATH]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]')
    .replace(/\b1[3-9]\d{9}\b/g, '[PHONE]');
}

function clip(s, max = 180) {
  const arr = [...String(s ?? '').replace(/\s+/g, ' ').trim()];
  return arr.length <= max ? arr.join('') : `${arr.slice(0, max - 1).join('')}…`;
}

/** 将内部标准三元组 `{ system, user, assistant }` 序列化为指定训练格式。 */
function formatSample(sample, format) {
  if (format === 'openai') {
    return {
      messages: [
        { role: 'system', content: sample.system },
        { role: 'user', content: sample.user },
        { role: 'assistant', content: sample.assistant },
      ],
    };
  }
  if (format === 'alpaca') {
    return {
      instruction: sample.system,
      input: sample.user,
      output: sample.assistant,
    };
  }
  if (format === 'sharegpt') {
    return {
      conversations: [
        { from: 'system', value: sample.system },
        { from: 'human', value: sample.user },
        { from: 'gpt', value: sample.assistant },
      ],
    };
  }
  throw new Error(`不支持的格式：${format}（可用：${LORA_FORMATS.join(' / ')}）`);
}

/** 自动识别并解析 openai / alpaca / sharegpt 任意一行 JSON 为标准三元组。 */
function parseAnySample(obj) {
  if (!obj || typeof obj !== 'object') return null;

  // 1. OpenAI chat messages
  if (Array.isArray(obj.messages)) {
    const sys = obj.messages.find((m) => m?.role === 'system')?.content || '';
    const usr = obj.messages.find((m) => m?.role === 'user')?.content || '';
    const ast = obj.messages.find((m) => m?.role === 'assistant')?.content || '';
    if (usr && ast) return { system: String(sys), user: String(usr), assistant: String(ast) };
  }

  // 2. Alpaca
  if (typeof obj.instruction === 'string' && typeof obj.output === 'string') {
    const sys = obj.input ? obj.instruction : '';
    const usr = obj.input ? String(obj.input) : obj.instruction;
    if (usr && obj.output) return { system: String(sys), user: String(usr), assistant: String(obj.output) };
  }

  // 3. ShareGPT
  if (Array.isArray(obj.conversations)) {
    const getVal = (roles) => obj.conversations.find((c) => roles.includes(String(c?.from || '').toLowerCase()))?.value || '';
    const sys = getVal(['system']);
    const usr = getVal(['human', 'user']);
    const ast = getVal(['gpt', 'assistant', 'model']);
    if (usr && ast) return { system: String(sys), user: String(usr), assistant: String(ast) };
  }

  return null;
}

function atomicWrite(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * 从当前记忆库自动合成标准 LoRA 微调样本（支持 followup 二次补缺追问 & expand 扩词），
 * 并按 openai / alpaca / sharegpt 格式输出 JSONL。
 */
export function exportLoraDataset(root, opts = {}) {
  const format = String(opts.format || 'openai').trim().toLowerCase();
  if (!LORA_FORMATS.includes(format)) {
    return { ok: false, error: `不支持的输出格式：${format}（可用：${LORA_FORMATS.join(' / ')}）` };
  }
  const task = String(opts.task || 'all').trim().toLowerCase();
  if (!LORA_TASKS.includes(task)) {
    return { ok: false, error: `不支持的 task：${task}（可用：${LORA_TASKS.join(' / ')}）` };
  }

  const redact = opts.redact !== false;
  const maxSamples = Math.max(1, Math.min(2000, Number(opts.maxSamples) || 200));
  const cleanText = (s) => (redact ? redactSensitive(s) : String(s ?? ''));

  const lib = loadLibrary(root);
  if (lib.error) return { ok: false, error: `读取记忆库失败：${lib.error}` };
  const alive = (lib.items || []).filter((it) => it && !it.dead && it.text);
  const bySeq = new Map();
  for (const it of alive) {
    const s = seqOf(it.id);
    if (s) bySeq.set(s, it);
  }

  const samples = [];

  // 1. 合成「二级补缺追问 (followup)」样本：利用低频实体共现对构造天然 2-hop 样本
  if (task === 'followup' || task === 'all') {
    const entIdx = buildEntityIndex(alive, { maxDfRatio: 0.08, maxDfCap: 16 });
    const usedPairs = new Set();
    for (const [bridgeEnt, seqSet] of entIdx.postings) {
      if (samples.length >= maxSamples) break;
      const arr = [...seqSet];
      if (arr.length < 2) continue;
      const a = bySeq.get(arr[0]);
      const b = bySeq.get(arr[1]);
      if (!a || !b) continue;
      const pairKey = `${arr[0]}:${arr[1]}`;
      if (usedPairs.has(pairKey)) continue;
      usedPairs.add(pairKey);

      const entsA = extractEntities(a.text, a.tags).filter((e) => e !== bridgeEnt);
      const entsB = extractEntities(b.text, b.tags).filter((e) => e !== bridgeEnt && !entsA.includes(e));
      if (!entsB.length) continue;

      const anchorA = entsA[0] || bridgeEnt;
      const targetQuery = `${bridgeEnt} ${entsB[0]}`.trim();
      const userPrompt =
        `用户问题：${cleanText(`核对关于「${anchorA}」相关的完整细节与后续安排`)}\n` +
        `第一轮已召回记忆：\n1. ${clip(cleanText(a.text), 150)}`;
      samples.push({
        system: FOLLOWUP_SYSTEM,
        user: userPrompt,
        assistant: JSON.stringify([cleanText(targetQuery)]),
      });
    }
  }

  // 2. 合成「检索扩词 (expand)」样本：基于带 tags / 多实体的高质量节点构造扩词对
  if ((task === 'expand' || task === 'all') && samples.length < maxSamples) {
    for (const it of alive) {
      if (samples.length >= maxSamples) break;
      const ents = extractEntities(it.text, it.tags);
      if (ents.length < 3) continue;
      const head = cleanText(ents[0]);
      const expands = ents.slice(1, 5).map(cleanText).filter(Boolean);
      if (!head || !expands.length) continue;
      samples.push({
        system: EXPAND_SYSTEM,
        user: `用户查询：${head}`,
        assistant: JSON.stringify(expands),
      });
    }
  }

  const lines = samples.map((s) => JSON.stringify(formatSample(s, format)));
  const outPath = opts.outPath ? String(opts.outPath).trim() : '';
  if (outPath) {
    atomicWrite(outPath, lines.length ? `${lines.join('\n')}\n` : '');
  }

  return {
    ok: true,
    format,
    task,
    redact,
    count: samples.length,
    outPath: outPath || null,
    preview: lines.slice(0, 2).map((l) => JSON.parse(l)),
  };
}

/**
 * 三大主流微调格式无损互转（openai ↔ alpaca ↔ sharegpt）。
 */
export function convertLoraDataset(inputPath, outPath, opts = {}) {
  const toFormat = String(opts.toFormat || '').trim().toLowerCase();
  if (!LORA_FORMATS.includes(toFormat)) {
    return { ok: false, error: `目标格式不合法：${toFormat}（可用：${LORA_FORMATS.join(' / ')}）` };
  }
  if (!inputPath || !existsSync(inputPath)) {
    return { ok: false, error: `找不到输入数据集文件：${inputPath}` };
  }
  if (!outPath) return { ok: false, error: '必须指定输出文件路径 outPath' };

  const rawLines = readFileSync(inputPath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const converted = [];
  let skipped = 0;
  for (const line of rawLines) {
    try {
      const obj = JSON.parse(line);
      const norm = parseAnySample(obj);
      if (!norm) {
        skipped += 1;
        continue;
      }
      converted.push(JSON.stringify(formatSample(norm, toFormat)));
    } catch {
      skipped += 1;
    }
  }

  atomicWrite(outPath, converted.length ? `${converted.join('\n')}\n` : '');
  return {
    ok: true,
    inputPath,
    outPath,
    toFormat,
    converted: converted.length,
    skipped,
  };
}

function readRawCfgFile(root) {
  const p = join(String(root), 'config.json');
  if (!existsSync(p)) return { path: p, raw: {} };
  return { path: p, raw: parseConfig(readFileSync(p, 'utf8')) };
}

/** 查看当前档 B / LoRA 推理接口状态（本地 / 云端 / 关闭）。 */
export function inspectLoraConfig(root) {
  const { path, raw } = readRawCfgFile(root);
  const cfg = mergeConfig(raw);
  const fq = cfg.retrieve?.deepRecall?.llmFollowup || {};
  const exp = cfg.enhancer?.expand || {};
  const endpoint = String(fq.endpoint || '').trim();
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(endpoint);
  const backendMode = !fq.enabled ? 'off' : isLocal ? 'local' : 'cloud';
  return {
    ok: true,
    configPath: path,
    mode: backendMode,
    deepRecallEnabled: cfg.retrieve?.deepRecall?.enabled !== false,
    llmFollowup: {
      enabled: Boolean(fq.enabled),
      endpoint,
      model: String(fq.model || ''),
      apiKeyEnv: String(fq.apiKeyEnv || ''),
      timeoutMs: Number(fq.timeoutMs || 3500),
      maxFollowups: Number(fq.maxFollowups || 2),
    },
    expandSynced: Boolean(exp.enabled && exp.endpoint && exp.endpoint === endpoint),
  };
}

/**
 * 一键切换档 B / LoRA 推理接口（local / cloud / off），自动原子写回 config.json。
 * 密钥仅写入 apiKeyEnv 环境变量名，绝不落盘明文 API Key。
 */
export function configureLoraBackend(root, opts = {}) {
  const mode = String(opts.mode || '').trim().toLowerCase();
  if (!['local', 'cloud', 'off'].includes(mode)) {
    return { ok: false, error: `mode 必须是 local / cloud / off 之一，收到：${mode}` };
  }

  const { path, raw } = readRawCfgFile(root);
  const nextRaw = structuredClone(raw && typeof raw === 'object' ? raw : {});
  nextRaw.retrieve = nextRaw.retrieve && typeof nextRaw.retrieve === 'object' ? nextRaw.retrieve : {};
  nextRaw.retrieve.deepRecall =
    nextRaw.retrieve.deepRecall && typeof nextRaw.retrieve.deepRecall === 'object' ? nextRaw.retrieve.deepRecall : {};
  const prevFq =
    nextRaw.retrieve.deepRecall.llmFollowup && typeof nextRaw.retrieve.deepRecall.llmFollowup === 'object'
      ? nextRaw.retrieve.deepRecall.llmFollowup
      : {};

  if (mode === 'off') {
    nextRaw.retrieve.deepRecall.llmFollowup = { ...prevFq, enabled: false };
  } else {
    const defaultEndpoint = mode === 'local' ? 'http://127.0.0.1:8083/v1' : '';
    const endpoint = String(opts.endpoint ?? prevFq.endpoint ?? defaultEndpoint).trim();
    const model = String(opts.model ?? prevFq.model ?? (mode === 'local' ? 'qwen2.5-1.5b-lora' : '')).trim();
    if (!endpoint) return { ok: false, error: '云端模式必须提供 --endpoint（OpenAI 兼容 API 基址）' };
    if (!model) return { ok: false, error: '必须提供 --model（云端 LoRA 模型 ID 或本地别名）' };
    const apiKeyEnv = String(opts.apiKeyEnv ?? prevFq.apiKeyEnv ?? '').trim();
    if (/^sk-[A-Za-z0-9]{12,}$/.test(apiKeyEnv)) {
      return { ok: false, error: 'apiKeyEnv 只填环境变量名（如 DASHSCOPE_API_KEY），禁止写明文 API Key' };
    }
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs))
      ? Number(opts.timeoutMs)
      : mode === 'local'
        ? 1500
        : 4500;
    nextRaw.retrieve.deepRecall.enabled = true;
    nextRaw.retrieve.deepRecall.llmFollowup = {
      ...prevFq,
      enabled: true,
      endpoint,
      model,
      apiKeyEnv,
      timeoutMs,
      maxFollowups: Number(opts.maxFollowups || prevFq.maxFollowups || 2),
    };

    // 可选同步给 A1 扩词，让同一个 LoRA 端点一鱼两吃
    if (opts.alsoExpand === true) {
      nextRaw.enhancer = nextRaw.enhancer && typeof nextRaw.enhancer === 'object' ? nextRaw.enhancer : {};
      nextRaw.enhancer.enabled = true;
      nextRaw.enhancer.expand = {
        ...(nextRaw.enhancer.expand || {}),
        enabled: true,
        endpoint,
        model,
        apiKeyEnv,
        timeoutMs: Math.min(timeoutMs, 1500),
      };
    }
  }

  // 走一遍 mergeConfig 严格校验，绝不写出坏配置
  const validated = mergeConfig(nextRaw);
  atomicWrite(path, serializeConfig(validated));
  return {
    ok: true,
    ...inspectLoraConfig(root),
  };
}
