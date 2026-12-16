// memorycore/src/export-md.mjs —— 只读导出成 Obsidian 能直接打开的 Markdown 视图（P7-4）
//
// 为什么要有这一层：
//   记忆库的正本是 `nodes/nodes.jsonl`（追加式、带墓碑），它对人不好读：要 jq，
//   还看不见「哪些已经死了」。而人在做「整理」这件事时最需要的恰恰是**通读一遍**：
//   看见重复、看见过期、看见该合并的两条。所以这里只做一件很窄的事 ——
//   把活节点摊成一组 `.md`，让人在自己熟悉的编辑器（Obsidian）里看、连、挑。
//
// 三条刻意的取舍：
//   ① **纯只读，一个字节都不往回写**。`nodes.jsonl` 是正本，导出是派生视图；
//      派生视图一旦能被编辑并影响正本，就会长出第二份正本 —— 而两份正本迟早不一致，
//      不一致时没人知道该信哪份（与 personas.mjs 里「永久档不能有第二份正本」同一条纪律）。
//      所以：视图目录里写什么都可以被下次导出覆盖，正本永远不会因为这个模块改变。
//   ② **死节点（含被取代的）绝不导出**。墓碑是说「这条已经不算数了」，
//      把它摊进视图等于让人重新读一遍已经被否定的东西 —— 那不是视图，那是噪音。
//   ③ **空分类不落文件**。四个 kind 里常常只有一两个有内容；为空的分类也落一个空文件，
//      Obsidian 的双链面板里就会长期挂着几个永远点不开的链接，人会以为导出坏了。
//      所以：有内容才建文件，README 里则始终列全四类（带条数），人一眼知道"现在有什么"。
//
// 与「导出即备份」的区别：这里**不是备份**。备份要可回灌（layers / snapshot），
// 这里要的是**可读**：标题、日期、标签双链。所以别拿视图目录去恢复数据。

import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { KINDS, loadLibrary } from './store.mjs';
import { DEFAULT_PERSONA_ID, filterByPersonaScope, readPersona, readPersonaPinned } from './personas.mjs';
import { localIso } from './time.mjs';

/** 导出目录的缺省名（相对库根）：`<库根>/export-md/`。 */
const DEFAULT_OUT_NAME = 'export-md';

/** 永久档在视图里的文件名（与库根那份 `00-永久.md` 区分开，免得人以为改这里就是改正本）。 */
const PINNED_VIEW_FILE = 'pinned.md';

/** 四个分类的中文标题与一句话说明 —— README 里列给人看的。 */
const KIND_LABELS = Object.freeze({
  work: { title: '工作', desc: '项目、参数、路径与决定' },
  life: { title: '生活', desc: '日常与关系' },
  style: { title: '表达', desc: '说话风格与喜好' },
  skill: { title: '做法', desc: '可复用的做法' },
});

/**
 * 一个标签变成 Obsidian 双链。
 *
 * 必须洗掉 `[` `]` `|` `#` `^` 这几个字符：它们在 `[[...]]` 里是语法
 * （`#` 是标题锚点、`|` 是别名分隔、`^` 是块引用），出现在标签里会让整条链解析歪掉，
 * 而歪掉的链在 Obsidian 里**不报错**，只是默默指向一个不存在的文件 —— 最难发现的那种坏。
 *
 * @param {unknown} tag
 * @returns {string} 清洗后的标签；空串表示这个标签不该出现在视图里
 */
function wikilink(tag) {
  const s = typeof tag === 'string' ? tag.trim() : '';
  if (!s) return '';
  const clean = s.replace(/[[\]|#^]/g, '-').replace(/\s+/g, ' ').trim();
  return clean ? `[[${clean}]]` : '';
}

/**
 * 把节点正文压成一行短标题（视图里的 `##` 用）。
 *
 * 为什么不用全文当标题：一条记忆常常是三五句话，全文当 `##` 会让目录面板里全是折行的长标题，
 * 反而找不到东西。取第一句、按 40 字截断，够认人就行。
 *
 * @param {unknown} text
 * @returns {string}
 */
function titleOf(text) {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!s) return '(无正文)';
  const first = s.split(/(?<=[。！？!?；;])/)[0] || s;
  const chars = [...first];
  return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : first;
}

/**
 * 一条记忆 → 一段 Markdown。
 *
 * @param {object} it 节点（已确认非死）
 * @returns {string}
 */
function renderNode(it) {
  const id = typeof it?.id === 'string' ? it.id : '';
  const created = typeof it?.created === 'string' ? it.created.slice(0, 10) : '';
  const text = String(it?.text ?? '').trim();
  const title = titleOf(text);
  const facts = [`\`${id}\``];
  if (created) facts.push(created);
  const tags = (Array.isArray(it?.tags) ? it.tags : [])
    .filter((t) => typeof t === 'string' && !t.toLowerCase().startsWith('persona:'))
    .map(wikilink)
    .filter(Boolean);
  const lines = [`## ${title}`, '', facts.join(' · ')];
  // 短条目（正文本身就是那标题）不重复正文：同一句话紧挨着出现两遍，
  // 人第一反应是"导出重复了"，而不是"这条很短"。
  if (text !== title) lines.push('', text);
  if (tags.length) lines.push('', `标签：${tags.join(' ')}`);
  return `${lines.join('\n')}\n`;
}

/** 一段 YAML frontmatter（Obsidian 认，人也能一眼看懂这文件是哪来的）。 */
function frontmatter(pairs) {
  const rows = Object.entries(pairs).map(([k, v]) => `${k}: ${v}`);
  // 结尾不带换行：调用处是靠 join('\n') 拼的，这里再带一个就会多出一行空行，
  // 而 Obsidian 的属性面板上方空两行看着就像文件坏了。
  return `---\n${rows.join('\n')}\n---`;
}

/**
 * 只读导出：把库里的活节点摊成一组 Markdown（供 Obsidian 直接当 vault 打开）。
 *
 * @param {string} root 库根（由此读 `nodes/nodes.jsonl`）
 * @param {string} [outDir] 视图目录；缺省 `<库根>/export-md`
 * @param {{personaId?: string, now?: Date}} [opts]
 *   `personaId` 给了就按「角色隔离」过滤（复用 filterByPersonaScope，与注入侧同一套规则）；
 *   `now` 只影响 frontmatter 里的导出时间，方便测试固定。
 * @returns {{ok:true, outDir:string, exportedNodes:number, files:string[]}
 *          |{ok:false, error:string}}
 */
export function exportMarkdownView(root, outDir, opts = {}) {
  const r = typeof root === 'string' ? root.trim() : '';
  if (!r) return { ok: false, error: '库根为空' };
  const base = resolve(r);
  const viewDir = resolve(typeof outDir === 'string' && outDir.trim() ? outDir.trim() : join(base, DEFAULT_OUT_NAME));
  const now = opts?.now instanceof Date ? opts.now : new Date();

  let lib;
  try {
    lib = loadLibrary(base);
  } catch (e) {
    // 读不出来的库不该让导出崩在栈里：调用方要的是一句人话 + 失败状态。
    return { ok: false, error: `读库失败：${e?.message ?? e}` };
  }

  // 死节点（含被取代的）一律不出现在视图里 —— 视图的读者要的是"现在算数的那些"。
  let live = (Array.isArray(lib?.items) ? lib.items : []).filter((it) => it && !it.dead);

  const personaId = typeof opts?.personaId === 'string' && opts.personaId.trim() ? opts.personaId.trim() : '';
  if (personaId) {
    const persona = readPersona(base, personaId);
    live = filterByPersonaScope(live, personaId, persona);
  }

  const buckets = new Map(KINDS.map((k) => [k, []]));
  for (const it of live) {
    const k = buckets.has(it.kind) ? it.kind : 'work';
    buckets.get(k).push(it);
  }

  const files = [];
  try {
    mkdirSync(viewDir, { recursive: true });
  } catch (e) {
    return { ok: false, error: `建目录失败：${e?.message ?? e}` };
  }

  const stamp = localIso(now);
  const pid = personaId || DEFAULT_PERSONA_ID;
  const pinned = readPersonaPinned(base, pid);

  // ── 分类文件：有内容才落 ────────────────────────────────────
  for (const kind of KINDS) {
    const items = buckets.get(kind) ?? [];
    if (!items.length) continue;
    const label = KIND_LABELS[kind] ?? { title: kind, desc: '' };
    const body = [
      frontmatter({ memorycore: 'markdown-view', kind, activeNodes: items.length, generated: stamp }),
      '',
      `# ${label.title}（${items.length} 条）`,
      '',
      `> ${label.desc}`,
      '',
      ...items.map(renderNode),
    ].join('\n');
    try {
      writeFileSync(join(viewDir, `${kind}.md`), body, 'utf8');
      files.push(`${kind}.md`);
    } catch (e) {
      return { ok: false, error: `写 ${kind}.md 失败：${e?.message ?? e}` };
    }
  }

  // ── 永久档快照：只有真有内容才落，且明确标成"副本" ──────────
  if (pinned.trim()) {
    const body = [
      frontmatter({ memorycore: 'markdown-view', kind: 'pinned', character: pid, generated: stamp }),
      '',
      '# 永久档（视图副本）',
      '',
      '> 这是只读副本。要改请回 memorycore 主入口改正本，下次导出会覆盖这里。',
      '',
      pinned.trim(),
      '',
    ].join('\n');
    try {
      writeFileSync(join(viewDir, PINNED_VIEW_FILE), body, 'utf8');
      files.push(PINNED_VIEW_FILE);
    } catch (e) {
      return { ok: false, error: `写 ${PINNED_VIEW_FILE} 失败：${e?.message ?? e}` };
    }
  }

  // ── README：始终最后写，它列的是"已经落下去的那几个文件" ────
  const counts = KINDS.map((k) => ({ kind: k, n: (buckets.get(k) ?? []).length }));
  const links = counts.map(({ kind, n }) => {
    const label = KIND_LABELS[kind] ?? { title: kind, desc: '' };
    const tail = n > 0 ? `${n} 条` : '（空，本次未导出文件）';
    return `- [[${kind}]] ${label.title} · ${label.desc} —— ${tail}`;
  });
  const pinnedLine = pinned.trim() ? `- [[pinned]] 永久档（视图副本）` : '';
  const readme = [
    frontmatter({ memorycore: 'markdown-view', activeNodes: live.length, generated: stamp }),
    '',
    '# memorycore 记忆视图',
    '',
    '> 这是**导出视图**，不是正本。正本在 `nodes/nodes.jsonl`，本目录只读不写回。',
    '> 在这里改的字下次导出会被覆盖；要改记忆请回 memorycore 主入口。',
    '',
    `导出时间：${stamp}`,
    `活节点：${live.length} 条（死节点与墓碑不会出现在这份视图里）`,
    `角色：${pid}`,
    '',
    '## 分类',
    ...links,
    ...(pinnedLine ? ['', '## 常驻', pinnedLine] : []),
    '',
  ].join('\n');
  try {
    writeFileSync(join(viewDir, 'README.md'), readme, 'utf8');
    files.unshift('README.md');
  } catch (e) {
    return { ok: false, error: `写 README.md 失败：${e?.message ?? e}` };
  }

  // 上一次导出留下、这一次该消失的分类文件（例如这一类被清空了）要清掉：
  // 否则「视图里还挂着一条已经不存在的记忆」，人就会照着旧视图做决定。
  try {
    const keep = new Set(files);
    for (const f of readdirSync(viewDir)) {
      if (!f.endsWith('.md') || keep.has(f)) continue;
      if (!KINDS.includes(f.slice(0, -3)) && f !== PINNED_VIEW_FILE) continue;
      unlinkSync(join(viewDir, f));
    }
  } catch {
    // 清扫失败不影响本次导出结果（视图是派生物，留一个多余文件不致命）
  }

  return { ok: true, outDir: viewDir, exportedNodes: live.length, files };
}