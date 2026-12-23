// memorycore/src/personas.mjs —— 多角色人格分区 + 可定义活人感（P4-1，2026-12-03）
//
// 为什么要有这一层：
//   在此之前这个库只有「一个人」：永久档固定 `<库根>/00-永久.md`，言行示范固定
//   `<库根>/persona/exemplars.jsonl`，说法口气固定写在 exemplars.mjs 的 RHYTHM 常量里。
//   想换一个角色（直球代码搭子 / 独立写作搭档），只能整库复制一份 —— 事实也跟着复制，
//   于是「同一件事记了两遍，改了一边另一边就陈旧」。这一层只做一件事：
//   把「人格」（称呼、口气、永久档、示范锚点）从「事实」里切出来，按 id 分目录存。
//
// 三个刻意的取舍：
//   ① **default 角色不搬家**。它的永久档仍然是 `<库根>/00-永久.md`，示范锚点仍然是
//      `<库根>/persona/exemplars.jsonl`。老库（以及 plugin/lib/pinned.js 这个唯一正本读取器）
//      一行都不用改就能继续跑；新建角色才用 `<库根>/personas/<id>/` 这套新目录。
//      永久档尤其不能有第二份正本 —— 两份正本迟早会不一致，而不一致时没人知道该信哪份。
//   ② **id 是目录名，所以 id 必须先洗干净**。normalizePersonaId 只放行
//      `[a-z0-9][a-z0-9_-]{0,39}`，`..`、`/`、反斜杠、中文、超长一律返回 `''`。
//      这里不是「宽容解析」的地方：一个能穿出库根的 id 就等于任意文件写。
//   ③ **旁路永不抛**。读/写/删都在注入热路径旁边调用，一个坏 profile.json 不能让聊天起不来
//      （与 exemplars.mjs、narrative.mjs、usegate.mjs 同一条纪律）。
//      写失败返回 `{ ok: false, error }`，读失败返回默认角色或 null。
//
// 活人感（rhythmHint）为什么要拆成「预设 + 自定义」：
//   盲评里 density 扣分（话多、助手腔、分点清单）几乎全来自「没有长度与口气的约束」。
//   预设是四套**已经调过**的口气基线（即时打字 / 松弛深聊 / 直球搭子 / 沉浸叙事），
//   自定义 rhythmHint 是给这套基线开的一个口子：某个角色有更具体的写法，就直接盖掉预设。
//   resolveVoiceHint 是这两者的唯一出口，注入侧只认它 —— 免得每个调用点各自拼一遍字符串。

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PINNED_HEADER,
  PINNED_MAX_CHARS,
  dedupePinnedLines,
  splitPinnedByMode,
  truncatePinned,
} from '../plugin/lib/pinned.js';
import { DISTILL_MODES, normalizeDistillMode } from '../plugin/lib/extract.js';

/** 默认角色 id。老库的全部行为都挂在这个 id 上，不能改名。 */
export const DEFAULT_PERSONA_ID = 'default';

/** 角色 id 的形状：小写字母数字开头，其余允许 `_` `-`，总长 ≤ 40。 */
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** 角色目录相对库根的位置：`<库根>/personas/<id>/`。 */
const DIR_REL = 'personas';

/** 每个角色的画像文件名（与 pinned.md 分开存：画像是结构化字段，永久档是自由文本）。 */
const PROFILE_FILE = 'profile.json';
const PINNED_FILE = 'pinned.md';

/**
 * 默认角色的永久档正本 —— **与 plugin/lib/pinned.js 是同一个文件**。
 * 这不是巧合，是纪律：永久档只允许一处正本，多一份就多一次「该信哪份」的争执。
 */
const DEFAULT_PINNED_REL = '00-永久.md';

/** 四套活人感预设。id 是稳定的外部契约（CLI/MCP/Studio 都按它选）。 */
export const VOICE_PRESETS = [
  {
    id: 'chat-short',
    label: '即时打字流',
    desc: '聊天框里的短句节奏：一句顶一句，能停就停',
    rhythmHint: '日常短句像打字，一两句够就停，不写长段解释、不背规条',
    antiAiRules: ['不写括号动作戏', '不列分点清单'],
  },
  {
    id: 'deep-chat',
    label: '松弛深聊流',
    desc: '有来有回地聊开，允许分段，但不许端着',
    rhythmHint: '像熟悉的朋友松弛唠嗑，可自然分段展开，禁用客服套话与强行给建议',
    antiAiRules: ['禁用客服套话', '不强行给建议'],
  },
  {
    id: 'direct-partner',
    label: '直球搭子流',
    desc: '先给结论，敢反驳，不讨好',
    rhythmHint: '结论先行、有立场敢反驳，不客套不讨好，废话尽量少',
    antiAiRules: ['结论先行', '禁用空洞夸奖'],
  },
  {
    id: 'immersive',
    label: '沉浸叙事流',
    desc: '写东西时的口气：画面感和情绪张力优先，克制留白',
    rhythmHint: '保留克制画面感与情绪张力，拒绝油腻套路与说教',
    antiAiRules: ['拒绝油腻套路', '不说教'],
  },
];

const PRESET_BY_ID = new Map(VOICE_PRESETS.map((p) => [p.id, p]));
const PRESET_IDS = new Set(PRESET_BY_ID.keys());
const DISTILL_MODE_IDS = new Set(DISTILL_MODES);
const FALLBACK_PRESET_ID = 'chat-short';

/** 提示行长度上限（码点）。注入块头只有一行，超过这个长度就没有「一口气」的节奏了。 */
const HINT_MAX_CHARS = 80;

/** 默认角色的画像（老库没有 personas/ 目录时读出来的就是这个）。 */
const DEFAULT_PROFILE = {
  id: DEFAULT_PERSONA_ID,
  name: '默认角色',
  userTitle: '用户',
  assistantTitle: '助手',
  shareFacts: true,
  voicePreset: FALLBACK_PRESET_ID,
  rhythmHint: '',
  antiAiRules: [],
  distillMode: 'strict',
};

/** 画像里允许外部改写的字段 —— 白名单，防止 profile.json 被塞进任意键。 */
const TEXT_FIELDS = ['name', 'userTitle', 'assistantTitle', 'voicePreset', 'rhythmHint', 'distillMode'];

const personasDir = (root) => join(String(root ?? ''), DIR_REL);
const personaDirOf = (root, id) => join(personasDir(root), id);
const profilePathOf = (root, id) => join(personaDirOf(root, id), PROFILE_FILE);

/**
 * 把任意输入洗成合法角色 id。非法返回 `''`（调用方自己决定「回退 default」还是「报错」）。
 * @param {unknown} id
 * @returns {string}
 */
export function normalizePersonaId(id) {
  const s = typeof id === 'string' ? id.trim().toLowerCase() : '';
  return ID_RE.test(s) ? s : '';
}

/**
 * 角色对应的记忆标签。共用事实时靠它区分「谁的性格」。
 * 非法 id 落回 default 的标签 —— 宁可退化成默认角色，也不要造出一个没有归属的标签。
 * @param {unknown} personaId
 * @returns {string}
 */
export function personaTagOf(personaId) {
  return `persona:${normalizePersonaId(personaId) || DEFAULT_PERSONA_ID}`;
}

/** 取一套预设的 rhythmHint（找不到按 chat-short 回落）。 */
function presetHintOf(voicePreset) {
  const id = typeof voicePreset === 'string' ? voicePreset.trim() : '';
  return (PRESET_BY_ID.get(id) ?? PRESET_BY_ID.get(FALLBACK_PRESET_ID)).rhythmHint;
}

/**
 * 把磁盘上（或调用方传进来的）一份画像收敛成完整且类型正确的对象。
 * 缺字段补默认，类型不对回默认 —— 一个手改坏的 profile.json 不该让整块注入炸掉。
 * @param {string} id 已经 normalize 过的 id
 * @param {object} src
 * @returns {object}
 */
function coerceProfile(id, src) {
  const s = src && typeof src === 'object' && !Array.isArray(src) ? src : {};
  const str = (v, fb) => (typeof v === 'string' ? v.trim() : fb);
  const preset = str(s.voicePreset, '');
  const isolated = id !== DEFAULT_PERSONA_ID && s.isolated === true;
  return {
    id,
    name: str(s.name, '') || (id === DEFAULT_PERSONA_ID ? DEFAULT_PROFILE.name : id),
    userTitle: str(s.userTitle, '') || DEFAULT_PROFILE.userTitle,
    assistantTitle: str(s.assistantTitle, '') || DEFAULT_PROFILE.assistantTitle,
    // 只有显式 false 或完全隔离模式才算独立；缺字段/脏值一律按共享事实处理（老库默认行为）
    shareFacts: isolated ? false : (s.shareFacts === false ? false : true),
    isolated,
    voicePreset: PRESET_IDS.has(preset) ? preset : FALLBACK_PRESET_ID,
    rhythmHint: typeof s.rhythmHint === 'string' ? s.rhythmHint.trim() : '',
    antiAiRules: Array.isArray(s.antiAiRules)
      ? s.antiAiRules.map((r) => String(r).trim()).filter(Boolean)
      : [],
    // 蒸馏粒度：strict（严格事实，默认）| narrative（叙事事件）| verbatim（原话留痕）
    distillMode: normalizeDistillMode(s.distillMode),
    // 默认挂载的专业皮层 / 专属世界观（如 ["world-cyber2099"]），切角色即自动带上，无需手动 /skill
    defaultSkills: Array.isArray(s.defaultSkills)
      ? [...new Set(s.defaultSkills.map((k) => String(k).trim().toLowerCase()).filter((k) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(k)))]
      : typeof s.defaultSkills === 'string' && s.defaultSkills.trim()
        ? [...new Set(s.defaultSkills.split(/[+,，\s]+/).map((k) => k.trim().toLowerCase()).filter((k) => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(k)))]
        : [],
  };
}

/** 读一份画像文件；不存在/坏 JSON 返回 null。 */
function readProfileFile(root, id) {
  const p = profilePathOf(root, id);
  if (!existsSync(p)) return null;
  const o = JSON.parse(readFileSync(p, 'utf8'));
  return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
}

/** 原子写：先写 `.tmp-<pid>` 再 rename（与 session-flags.mjs 同一套，崩在中途也不会留半个文件）。 */
function writeFileAtomic(p, body) {
  const tmp = `${p}.tmp-${process.pid}`;
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(tmp, body, 'utf8');
    renameSync(tmp, p);
    return { ok: true };
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* 清不掉临时文件不值得再抛一次 */
    }
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** 某个角色的永久档路径：default 是唯一正本，其余各回各家。 */
function pinnedPathOf(root, id) {
  const r = String(root ?? '');
  return id === DEFAULT_PERSONA_ID
    ? join(r, DEFAULT_PINNED_REL)
    : join(personaDirOf(r, id), PINNED_FILE);
}

/**
 * 列全部角色。**永远返回数组**，default 排第一，其余按 id 升序。
 * 老库没有 personas/ 目录时返回的就是只有 default 的一项 —— 界面因此不需要判空分支。
 * @param {string} root
 * @returns {Array<object>}
 */
export function listPersonas(root) {
  try {
    const def = readPersona(root, DEFAULT_PERSONA_ID);
    const out = [{ ...def, pinnedChars: charLen(readPersonaPinned(root, DEFAULT_PERSONA_ID)) }];

    let names = [];
    try {
      names = readdirSync(personasDir(root), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      // 目录不存在 = 还没建过自定义角色，不是错误
      return out;
    }

    const rest = [];
    for (const name of names) {
      const id = normalizePersonaId(name);
      if (!id || id === DEFAULT_PERSONA_ID) continue;
      const p = readPersona(root, id);
      if (!p) continue; // 目录在但 profile.json 不在/读不出：当作没有这个角色
      rest.push({ ...p, pinnedChars: charLen(readPersonaPinned(root, id)) });
    }
    rest.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return [...out, ...rest];
  } catch {
    return [{ ...DEFAULT_PROFILE, antiAiRules: [], pinnedChars: 0 }];
  }
}

/** 码点数（不是字节数）—— 中文一个字算一个，预算口径全程统一。 */
function charLen(s) {
  return typeof s === 'string' ? [...s].length : 0;
}

/**
 * 读一个角色的画像。
 * · default 缺失 → 返回默认对象（老库兼容的核心：没建过 roles 也照样能跑）
 * · 非 default 缺失 → `null`（调用方据此判断「这个角色不存在」）
 * @param {string} root
 * @param {string} [personaId]
 * @returns {object | null}
 */
export function readPersona(root, personaId = DEFAULT_PERSONA_ID) {
  const id = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  try {
    const raw = readProfileFile(root, id);
    if (raw) return coerceProfile(id, raw);
    return id === DEFAULT_PERSONA_ID ? coerceProfile(id, DEFAULT_PROFILE) : null;
  } catch {
    // 坏 JSON 不抛：default 退默认对象，其余当不存在
    return id === DEFAULT_PERSONA_ID ? coerceProfile(id, DEFAULT_PROFILE) : null;
  }
}

/**
 * 新建/更新一个角色。字段做白名单合并（已有值 → 默认值 → 本次传入）。
 * `profile.pinnedText` 是字符串时会一并落永久档（**不写进 profile.json**：
 * 永久档是自由文本，混进结构化画像会让 JSON 里出现一大段换行文本，人也没法改）。
 * @param {string} root
 * @param {object} [profile]
 * @returns {{ok:true, persona:object} | {ok:false, error:string}}
 */
export function savePersona(root, profile = {}) {
  try {
    const r = String(root ?? '').trim();
    if (!r) return { ok: false, error: 'root 为空' };

    const p = profile && typeof profile === 'object' && !Array.isArray(profile) ? profile : {};
    const id = normalizePersonaId(p.id);
    if (!id) return { ok: false, error: '角色 id 不合法：只允许小写字母数字开头，含 _ - ，最长 40 位' };

    const patch = {};
    for (const k of TEXT_FIELDS) {
      if (typeof p[k] !== 'string') continue;
      // voicePreset / distillMode 只认已登记的枚举值，写错的拼写不要盖掉原来那套
      if (k === 'voicePreset' && !PRESET_IDS.has(p[k].trim())) continue;
      if (k === 'distillMode' && !DISTILL_MODE_IDS.has(p[k].trim().toLowerCase())) continue;
      patch[k] = k === 'distillMode' ? p[k].trim().toLowerCase() : p[k];
    }
    if (typeof p.shareFacts === 'boolean') patch.shareFacts = p.shareFacts;
    if (typeof p.isolated === 'boolean') {
      patch.isolated = id !== DEFAULT_PERSONA_ID && p.isolated;
      if (patch.isolated) patch.shareFacts = false;
    }
    if (Array.isArray(p.antiAiRules)) patch.antiAiRules = p.antiAiRules;
    if (Array.isArray(p.defaultSkills) || typeof p.defaultSkills === 'string') patch.defaultSkills = p.defaultSkills;

    const prev = readPersona(r, id);
    const base = prev ?? { ...DEFAULT_PROFILE, name: id };
    const persona = coerceProfile(id, { ...base, ...patch });

    const wr = writeFileAtomic(profilePathOf(r, id), `${JSON.stringify(persona, null, 2)}\n`);
    if (!wr.ok) return { ok: false, error: `写不进 ${profilePathOf(r, id)}：${wr.error}` };

    if (persona.isolated) {
      ensureIsolatedMemoryRoot(r, id);
    }

    if (typeof p.pinnedText === 'string') {
      const pr = writePersonaPinned(r, id, p.pinnedText);
      if (!pr.ok) return { ok: false, error: `画像已保存，但永久档没写进去：${pr.error}` };
    }
    return { ok: true, persona };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 删一个角色（连它的 pinned.md 与 exemplars.jsonl 一起）。default 永远不许删。
 * @param {string} root
 * @param {string} personaId
 * @returns {{ok:true, id:string, removed:boolean} | {ok:false, error:string}}
 */
export function deletePersona(root, personaId) {
  try {
    const r = String(root ?? '').trim();
    if (!r) return { ok: false, error: 'root 为空' };
    const id = normalizePersonaId(personaId);
    if (!id || id === DEFAULT_PERSONA_ID) return { ok: false, error: '不能删除默认角色' };

    const dir = personaDirOf(r, id);
    if (!existsSync(dir)) return { ok: true, id, removed: false };
    rmSync(dir, { recursive: true, force: true });
    return { ok: true, id, removed: true };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 读一个角色的永久档（原文，换行归一成 `\n`）。
 * · default：先 `<库根>/00-永久.md`（唯一正本），再退到 `<库根>/personas/default/pinned.md`
 *   （有人按新目录结构手写过一份时的兜底）；都没有 → `''`
 * · 非 default：`<库根>/personas/<id>/pinned.md`，彻底隔离 —— 这是「换角色就换一套永久档」的落点
 * @param {string} root
 * @param {string} [personaId]
 * @returns {string}
 */
export function readPersonaPinned(root, personaId = DEFAULT_PERSONA_ID) {
  const id = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  try {
    const candidates =
      id === DEFAULT_PERSONA_ID
        ? [pinnedPathOf(root, id), join(personaDirOf(String(root ?? ''), id), PINNED_FILE)]
        : [pinnedPathOf(root, id)];
    for (const p of candidates) {
      if (!existsSync(p)) continue;
      return readFileSync(p, 'utf8').replace(/\r\n/g, '\n').trim();
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * 写一个角色的永久档（原子写）。
 * default 直接覆盖 `<库根>/00-永久.md` —— 与 plugin/lib/pinned.js 同一份正本，绝不另存一份。
 * @param {string} root
 * @param {string} personaId
 * @param {string} text
 * @returns {{ok:true, path:string, chars:number} | {ok:false, error:string}}
 */
export function writePersonaPinned(root, personaId, text) {
  try {
    const r = String(root ?? '').trim();
    if (!r) return { ok: false, error: 'root 为空' };
    const id = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
    const body = typeof text === 'string' ? text : String(text ?? '');
    // 不做长度截断：截断是**读侧**的事（注入预算由调用方按 PINNED_MAX_CHARS 决定），
    // 写侧截一次就再也拿不回原文了。
    const p = pinnedPathOf(r, id);
    const wr = writeFileAtomic(p, body);
    if (!wr.ok) return { ok: false, error: wr.error };
    return { ok: true, path: p, chars: charLen(body) };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 一个角色的口气提示行 —— 注入块头第二行就写它。
 * 取值顺序：自定义 `rhythmHint` → 预设的 `rhythmHint`（按下 `voicePreset`）→ `chat-short`。
 * `antiAiRules` 里**还没被这句话覆盖**的条目会轻巧拼在末尾括号里（放不下就不拼，不自作主张裁半句）。
 * @param {object} [persona]
 * @returns {string} 干净单行，≤ 80 码点，永不为空
 */
export function resolveVoiceHint(persona) {
  try {
    const p = persona && typeof persona === 'object' && !Array.isArray(persona) ? persona : {};
    const own = typeof p.rhythmHint === 'string' ? p.rhythmHint.trim() : '';
    let base = own || presetHintOf(p.voicePreset) || presetHintOf(FALLBACK_PRESET_ID);

    const rules = Array.isArray(p.antiAiRules)
      ? p.antiAiRules.map((r) => String(r).trim()).filter(Boolean)
      : [];
    const extra = rules.filter((r) => !base.includes(r));
    const tail = extra.length ? `（${extra.join('、')}）` : '';
    if (tail && charLen(base) + charLen(tail) <= HINT_MAX_CHARS) base += tail;
    return charLen(base) > HINT_MAX_CHARS ? [...base].slice(0, HINT_MAX_CHARS).join('') : base;
  } catch {
    return presetHintOf(FALLBACK_PRESET_ID);
  }
}

/**
 * 记忆隔离过滤（单源真源，Studio 与 MCP 共同复用）：
 * · `shareFacts !== false`（共享客观事实）：放行无 `persona:` 标签的全局事实 + 自己的 `persona:<id>`，拦掉他人的专属条目。
 * · `shareFacts === false`（完全独立）：只放行带 `persona:<id>` 的自己专属条目，连全局事实也隔离。
 * · `default` 角色走完全同一套规则：无标签老记忆照常放行，他人专属 `persona:<other>` 一律隔离。
 *
 * @param {Array<object>} items
 * @param {string} personaId
 * @param {{shareFacts?: boolean}} [persona]
 * @returns {Array<object>}
 */
export function filterByPersonaScope(items, personaId, persona) {
  const list = Array.isArray(items) ? items : [];
  const pid = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  const mine = personaTagOf(pid);
  let share = true;
  try {
    share = persona?.shareFacts !== false;
  } catch {
    share = true;
  }
  return list.filter((it) => {
    const tags = Array.isArray(it?.tags) ? it.tags : [];
    const pTags = tags.filter((t) => typeof t === 'string' && t.toLowerCase().startsWith('persona:'));
    if (share) {
      if (pTags.length > 0 && !pTags.includes(mine)) return false;
      // 历史无标签的 kind==='style' 属于 default 角色的性格表达，非默认角色共享客观事实时隔离之
      if (pid !== DEFAULT_PERSONA_ID && it?.kind === 'style' && !pTags.includes(mine)) return false;
      return true;
    }
    return pTags.includes(mine);
  });
}

/**
 * 非默认角色的常驻块：读 `personas/<id>/pinned.md`，
 * 按 splitPinnedByMode → truncatePinned → dedupePinnedLines 组装成 `【永久档】` 块。
 * 行为对齐 buildPinnedBlock（同一顺序、同一上限），单源复用于 Studio 与 MCP。
 *
 * @param {string} root
 * @param {string} personaId
 * @param {{enabled?: boolean, maxChars?: number, memText?: string, turnMode?: 'chat'|'work'}} [opts]
 * @returns {string}
 */
export function buildPersonaPinnedBlock(root, personaId, opts = {}) {
  if (opts.enabled === false) return '';
  const raw = readPersonaPinned(root, personaId);
  if (!raw || !raw.trim()) return '';
  const cap = Number(opts.maxChars);
  const limit = Number.isFinite(cap) && cap > 0 ? cap : PINNED_MAX_CHARS;
  const modeText = splitPinnedByMode(raw, opts.turnMode ?? 'work');
  if (!modeText.trim()) return '';
  const cut = truncatePinned(modeText, limit);
  const deduped = dedupePinnedLines(cut.text, opts.memText);
  const body = deduped.text.replace(/^\s*#+\s*永久档\s*$/m, '').trim();
  if (!body) return '';
  return `${PINNED_HEADER}\n${body}`;
}

/**
 * 物理独立记忆空间路径：`<主库根>/isolated/<personaId>`（default 永不使用独立目录）。
 * @param {string} mainRoot
 * @param {string} personaId
 * @returns {string}
 */
export function isolatedMemoryRootOf(mainRoot, personaId) {
  const r = String(mainRoot ?? '').trim();
  const id = normalizePersonaId(personaId);
  if (!r || !id || id === DEFAULT_PERSONA_ID) return '';
  return join(r, 'isolated', id);
}

/**
 * 按需初始化物理独立记忆目录（仅建目录，不覆盖已有数据）。
 * @param {string} mainRoot
 * @param {string} personaId
 * @returns {string}
 */
export function ensureIsolatedMemoryRoot(mainRoot, personaId) {
  const isoRoot = isolatedMemoryRootOf(mainRoot, personaId);
  if (!isoRoot) return '';
  try {
    mkdirSync(isoRoot, { recursive: true });
    return isoRoot;
  } catch {
    return '';
  }
}

/**
 * 递归统计目录字节大小与记忆文件条数。
 * @param {string} dir
 */
function calcDirBytes(dir) {
  let bytes = 0;
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) bytes += calcDirBytes(full);
      else if (ent.isFile()) bytes += statSync(full).size;
    }
  } catch { /* ignore */ }
  return bytes;
}

/**
 * 读取指定隔离角色的独立记忆统计（条数与字节数）。
 * @param {string} mainRoot
 * @param {string} personaId
 */
export function getIsolatedPersonaStats(mainRoot, personaId) {
  const isoRoot = isolatedMemoryRootOf(mainRoot, personaId);
  if (!isoRoot || !existsSync(isoRoot)) {
    return { exists: false, count: 0, bytes: 0, dir: isoRoot };
  }
  let count = 0;
  try {
    const jsonl = join(isoRoot, 'memories.jsonl');
    if (existsSync(jsonl)) {
      const lines = readFileSync(jsonl, 'utf8').split(/\r?\n/).filter(Boolean);
      const alive = new Set();
      for (const ln of lines) {
        try {
          const obj = JSON.parse(ln);
          if (obj?.id) {
            if (obj.dead || obj.deleted || obj.op === 'delete') alive.delete(obj.id);
            else alive.add(obj.id);
          }
        } catch { /* ignore */ }
      }
      count = alive.size;
    }
  } catch { /* ignore */ }
  return { exists: true, count, bytes: calcDirBytes(isoRoot), dir: isoRoot };
}

/**
 * 安全清空指定隔离角色的物理独立记忆空间（保留主库全部数据，也保留该角色卡本身设定）。
 * @param {string} mainRoot
 * @param {string} personaId
 * @returns {{ ok: true, personaId: string, clearedBytes: number, isolatedRoot: string } | { ok: false, error: string }}
 */
export function clearIsolatedPersonaMemory(mainRoot, personaId) {
  const id = normalizePersonaId(personaId);
  if (!id || id === DEFAULT_PERSONA_ID) {
    return { ok: false, error: '不能清空默认角色或非法角色 ID 的记忆空间' };
  }
  const isoRoot = isolatedMemoryRootOf(mainRoot, id);
  if (!isoRoot) return { ok: false, error: '无法解析隔离目录' };
  try {
    const clearedBytes = existsSync(isoRoot) ? calcDirBytes(isoRoot) : 0;
    if (existsSync(isoRoot)) {
      rmSync(isoRoot, { recursive: true, force: true });
    }
    mkdirSync(isoRoot, { recursive: true });
    return { ok: true, personaId: id, clearedBytes, isolatedRoot: isoRoot };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}
