// memorycore/src/exemplars.mjs —— 言行示范锚点层（P1-3，2026-12-02）
//
// 为什么要有这一层：
//   事实库回答「参数是多少」，叙事库回答「我们之前做到哪了」，但两者都答不了
//   「这种场合该用什么口气说话」。评测里最刺眼的退化不是记错事实，是**脱卡** ——
//   记忆都注进来了，模型却用助手腔把内容复述一遍。所以这里存的是最小样本对
//   「场景 → 对方原话 → 我那次的回法」，注入时只摆几条【说话的样子】当语气锚点，
//   而不是给一段「你性格温柔」的自我描述 —— 描述会被忽略，例子不会。
//
// 为什么单独一个文件（<库根>/persona/exemplars.jsonl）而不是塞进 nodes.jsonl：
//   ① 示范对不是「知识」：它没有 id 段位、没有墓碑、不会被 archive。混进 nodes
//      会把 usegate 的有用率统计带偏 —— 示范永远不可能被「引用」，白占一个分母。
//   ② 它是纯 append 语料，读侧只要「按场景检索 + 最近几条兜底」，
//      不需要 retrieve.mjs 那一整套门槛/主题筛/配额，独立文件最省也最不容易漂。
//
// 为什么检索不另写一套打分：
//   BM25、分词、idf 都在 src/bm25.mjs + src/index.mjs。这个项目最怕的就是
//   两套打分各自调参后慢慢不一致（narrative.mjs 开头同一条理由）。
//   这里只做「读文件 → buildIndex → scoreFromIndex → 排序 → 裁字 → 拼块」。
//
// ⚠ 铁律：**旁路永不抛**。写/读/召回三个入口都在注入热路径旁边跑，
//   文件抖一下不能让聊天起不来（与 narrative.mjs、usegate.mjs 同一纪律）。

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { buildIndex, scoreFromIndex } from './index.mjs';
import { DEFAULT_PERSONA_ID, normalizePersonaId } from './personas.mjs';
import { seqOf } from './store.mjs';
import { localIso } from './time.mjs';

/** 示范库相对库根的路径。目录名与 config/README 里的口径一致。 */
const DIR_REL = 'persona';
const FILE_NAME = 'exemplars.jsonl';

/**
 * 多角色分区（P4-2，2026-12-03）—— 自定义角色的示范库放在 `<库根>/personas/<id>/`。
 *
 * 为什么 default 仍然留在老位置 `<库根>/persona/exemplars.jsonl`：
 *   老库、老备份、老文档（bin/mem.mjs 的提示语里写着这个路径）都指着它。
 *   为了「结构统一」把这些全搬一遍，收益是好看，代价是所有老库第一次启动都要迁移一次，
 *   而迁移失败的表现是「示范锚点全丢」—— 语气锚点丢了不会报错，只会让模型慢慢变回助手腔。
 *   所以新角色用新目录，老角色一动不动。
 */
const PERSONAS_DIR_REL = 'personas';

/** 发号格式：e0001 —— 与 nodes 的 n<seq> 段位刻意错开，两套 id 不会互相冒充 */
const ID_RE = /^e(\d+)$/;
const HEAD = '【说话的样子】'

/**
 * 紧跟在块头后面的**节奏约束**（P2-1c，2026-12-02）。
 *
 * ── 为什么加这一行 ──
 *
 *   盲评里 `v1_pro_mem_only` 的 **10/16 扣分全在 `density`**（话多啰嗦）：示范摆得对，
 *   模型照着"内容"学了，却没学到"长度"。纠这个偏最有效的不是再写一段道理
 *   （"请简洁一点"本身就是一段啰嗦），而是**把规矩写在示范的第一行**、
 *   让它被读成"这一块就是这么说话的"。
 *
 * ── 为什么是这一句 ──
 *
 *   三个动作，每个都对着一个具体的扣分点：
 *     · 「像打字」→ 别用书面语、别分点、别起标题
 *     · 「一两句够就停」→ 给长度上限，直接压 density
 *     · 「不写长段解释、不背规条」→ 别把示范复述成说明书（评测里最常见的退化形态）
 *
 * ── 预算 ──
 *
 *   它**计入 maxChars 总预算**：recallExemplars 的逐行累加从 `HEAD + RHYTHM` 起算，
 *   末尾还有一次 `clip(out, maxChars)` 兜底。所以加完这一行，整块码点数仍 ≤ maxChars，
 *   代价是少装半条示范 —— 这一行比那半条更值。
 */
const RHYTHM = '\n（日常短句像打字，一两句够就停，不写长段解释、不背规条）';
const EMPTY = { block: '', ids: [], count: 0 };

/**
 * 示范库文件路径（P4-2 导出版）。
 *
 * 口径：`!personaId || personaId === 'default'` → 老路径；否则 → `<库根>/personas/<id>/exemplars.jsonl`。
 * 非法 id（`../`、大写、空）经 normalizePersonaId 洗成 `''` 后落回 default ——
 * 这里宁可把「不认识的 id」读成默认角色，也不要拼出一个能穿出库根的路径。
 *
 * @param {string} root 库根
 * @param {string} [personaId]
 * @returns {string}
 */
export function exemplarFileOf(root, personaId) {
  const r = String(root ?? '');
  const raw = typeof personaId === 'string' ? personaId.trim() : '';
  if (!raw || raw === DEFAULT_PERSONA_ID) return join(r, DIR_REL, FILE_NAME);
  const id = normalizePersonaId(raw);
  if (!id || id === DEFAULT_PERSONA_ID) return join(r, DIR_REL, FILE_NAME);
  return join(r, PERSONAS_DIR_REL, id, FILE_NAME);
}

/**
 * 从 entry / opts 任一处取 personaId。
 * 为什么两处都认：`appendExemplar(root, entry, opts)` 的新写法把角色放 opts，
 * 但工具侧（seed 脚本、批量导入）更自然的是把 personaId 写进每一条 entry 里。
 * 两处都支持就不会出现「同一批数据得拆成两次调用」。
 */
function personaIdFrom(entry, opts) {
  const a = typeof opts?.personaId === 'string' ? opts.personaId : '';
  if (a) return a;
  const b = typeof entry?.personaId === 'string' ? entry.personaId : '';
  return b;
}

/**
 * 扫已有文件，返回下一个可用序号（最大 + 1）。
 *
 * **为什么不是「行数 + 1」**：文件可能被手删过中间几条，行数会回退 → 重号 →
 * 后来追加的那条覆盖不了前者（纯 append 不会覆盖，但读侧按 id 去重时会把新的吞掉）。
 * 扫最大值只往前不往回退，和 store.mjs 的 readMeta 同一条纪律。
 */
function nextSeq(p) {
  if (!existsSync(p)) return 1;
  let max = 0;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const m = ID_RE.exec(String(JSON.parse(s)?.id ?? ''));
      if (!m) continue;
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > max) max = n;
    } catch {
      /* 坏行不影响发号 —— 它本来就没资格占号 */
    }
  }
  return max + 1;
}

/**
 * 追加一条示范锚点。**永不抛**。
 *
 * @param {string} root 库根
 * @param {{scene?:string, user:string, reply:string, tags?:string[], personaId?:string}} entry
 * @param {{personaId?:string}} [opts] 角色分区（P4-2）；省略 = default，行为与 P4-2 之前逐字节一致
 * @returns {{ok:true, id:string, path:string} | {ok:false, error:string}}
 */
export function appendExemplar(root, entry = {}, opts = {}) {
  try {
    const r = String(root ?? '').trim();
    if (!r) return { ok: false, error: 'root 为空' };

    const user = typeof entry?.user === 'string' ? entry.user.trim() : '';
    const reply = typeof entry?.reply === 'string' ? entry.reply.trim() : '';
    if (!user) return { ok: false, error: 'entry.user 为空' };
    if (!reply) return { ok: false, error: 'entry.reply 为空' };

    // 目录可能不存在（新库、或第一次用这一层）—— recursive 一次建好，
    // 不要求调用方先跑 init，否则「想记一条示范」就得额外学会一个前置步骤。
    // P4-2：自定义角色的目录同样 recursive 建好（`<库根>/personas/<id>/`）。
    const p = exemplarFileOf(r, personaIdFrom(entry, opts));
    mkdirSync(dirname(p), { recursive: true });

    const id = `e${String(nextSeq(p)).padStart(4, '0')}`;
    const row = {
      v: 1,
      id,
      scene: typeof entry?.scene === 'string' ? entry.scene.trim() : '',
      user,
      reply,
      tags: Array.isArray(entry?.tags) ? entry.tags.map((t) => String(t)).filter(Boolean) : [],
      // 带偏移的本地 ISO：读的人不用在脑子里做 +08:00 换算（time.mjs 开头那条理由）
      created: localIso(),
    };

    // 纯 append，一行紧凑 JSON。不做回读校验 —— 与 nodes.jsonl 不同，
    // 示范库丢一行的代价是「少一个语气样本」，不值得为它挡掉整轮对话。
    appendFileSync(p, `${JSON.stringify(row)}\n`, { encoding: 'utf8' });
    return { ok: true, id, path: p };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 读出全部示范锚点（按写入顺序）。坏行跳过，文件不存在返回 `[]`。**永不抛**。
 * @param {string} root
 * @param {{personaId?:string}} [opts] 角色分区（P4-2）；省略 = default，行为与之前逐字节一致
 * @returns {Array<object>}
 */
export function listExemplars(root, opts = {}) {
  try {
    const p = exemplarFileOf(root, personaIdFrom(null, opts));
    if (!existsSync(p)) return [];
    const out = [];
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const o = JSON.parse(s);
        // 只收对象：数组/标量是脏数据，收进来会让后面的字段访问处处要防
        if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o);
      } catch {
        /* 坏行跳过 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 整块裁到 maxChars 个码点以内 —— 用展开而不是 .slice，避免把 emoji 劈成半个 */
const clip = (s, maxChars) => {
  const chars = [...String(s ?? '')];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : chars.join('');
};

/**
 * 按场景召回几条【说话的样子】。
 *
 * 口径：
 *   · 检索文本 = `scene + ' ' + user + ' ' + reply`，tags 一并进索引（tagTfWeight 加成）
 *   · 只留 `score > 0`（scoreFromIndex 是 OR 语义：任一 token 命中即入选），按分降序取 topK
 *   · `fallbackRecent === true` 且**零命中**时，兜底取文件末尾最近 min(2, topK) 条 ——
 *     脱卡恰恰发生在「这句话跟历史示范没有词面重叠」的时候，正是最需要锚点的时刻
 *   · 整块按 Unicode 码点裁到 maxChars 以内
 *   · **块头与节奏约束计入同一份预算**（P2-1c）：输出的形状是
 *     `【说话的样子】` + 一行短句节奏提示 + 若干条 `- 场景：…｜对方：…｜回：…`
 *     预算极紧时先保证块头与这一行，后面的示范按整条装、装不下就停，
 *     最后由 `clip` 兜底 —— 任何情况下整块码点数都 ≤ maxChars。
 *
 * @param {string} root 库根
 * @param {string} query
 * @param {{topK?:number, maxChars?:number, fallbackRecent?:boolean, personaId?:string, rhythmHint?:string}} [opts]
 *   · `personaId`（P4-2）—— 只在该角色的示范库里检索，跨角色彻底隔离
 *   · `rhythmHint`（P4-2）—— 非空时替换块头第二行那套固定节奏约束
 * @returns {{block:string, ids:string[], count:number}}
 */
export function recallExemplars(root, query, opts = {}) {
  try {
    const rows = listExemplars(root, opts);
    if (!rows.length) return { ...EMPTY };

    const topK = Number.isFinite(opts.topK) && opts.topK > 0 ? Math.floor(opts.topK) : 3;
    const maxChars = Number.isFinite(opts.maxChars) && opts.maxChars > 0 ? Math.floor(opts.maxChars) : 450;
    const fallbackRecent = opts.fallbackRecent === true;

    // ⚠ 内部序号刻意用 n1、n2…：buildIndex/scoreFromIndex 只认 store 的 `^n(\d+)$` 段位，
    //   把 e0001 直接丢进去会 seqOf() = 0 → 整条不进索引 → 永远零命中且不报错。
    //   外部 id（e0001）留在 rows 里，最终 block/ids 用的仍是它。
    const items = rows.map((r, i) => ({
      id: `n${i + 1}`,
      text: `${String(r.scene ?? '')} ${String(r.user ?? '')} ${String(r.reply ?? '')}`.trim(),
      tags: r.tags,
    }));

    const bySeq = new Map();
    for (const it of items) {
      const seq = seqOf(it.id);
      if (seq) bySeq.set(seq, rows[seq - 1]);
    }

    let picked = [];
    try {
      const index = buildIndex(items, {});
      if (index.N) {
        const scores = scoreFromIndex(index, String(query ?? ''), {});
        if (scores.size) {
          picked = [...scores.entries()]
            .filter(([, s]) => s > 0)
            .sort((a, b) => b[1] - a[1])
            .slice(0, topK)
            .map(([seq]) => bySeq.get(seq))
            .filter(Boolean);
        }
      }
    } catch {
      // 索引/打分炸了就当没命中，交给下面的兜底 —— 不能因为一条示范召回失败而空手
      picked = [];
    }

    if (!picked.length && fallbackRecent) {
      // 文件是 append 顺序 = 时间顺序，末尾那几条就是「最近说过的样子」。
      // 倒过来给（新的在前）：真正脱卡时，最近的口气比最早的口气更像现在的她。
      picked = rows.slice(-Math.min(2, topK)).reverse();
    }
    if (!picked.length) return { ...EMPTY };

    const lines = [];
    const ids = [];
    // 块头 + 节奏约束（P2-1c）从这里起算 —— 它们与示范行**共用同一份 maxChars 预算**，
    // 不额外加额度（加额度就等于让整块变大，而那正是盲评 `density` 扣分的方向）。
    //
    // P4-2：调用方给了非空 rhythmHint 就用它替换固定那一行（多角色各自的口气/篇幅规矩）。
    // 没给（老调用点全部如此）时仍用 RHYTHM 常量，**逐字节不变** —— p2 契约对此有锚定正则。
    const customHint = typeof opts.rhythmHint === 'string' ? opts.rhythmHint.trim() : '';
    let out = HEAD + (customHint ? `\n（${customHint}）` : RHYTHM);
    for (const r of picked) {
      const line = `\n- 场景：${String(r.scene ?? '') || '未标注'}｜对方：${String(r.user ?? '')}｜回：${String(r.reply ?? '')}`;
      // 逐行累加，装不下就停 —— 比「先拼满再硬裁」好，不会出现半条示范
      if ([...out].length + [...line].length > maxChars && lines.length) break;
      out += line;
      lines.push(line);
      ids.push(String(r.id ?? ''));
      if ([...out].length >= maxChars) break;
    }
    if (!lines.length) return { ...EMPTY };

    return { block: clip(out, maxChars), ids, count: lines.length };
  } catch {
    // 旁路永不抛：召回失败 = 这一轮没有语气锚点，记忆注入照常
    return { ...EMPTY };
  }
}
