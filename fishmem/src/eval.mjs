// memorycore/src/eval.mjs —— 合成语料评测（F）
//
// 规格：M1c 施工规格 §6，判词 Q3。
//
// 三条纪律，比实现本身重要：
//
//   1. **合成集永不用于标定。** minScore / noiseMargin / strongScore 只认真实标注（E）。
//      拿合成集调出来的阈值会精确地只适合合成集 —— 那是最难发现的一种过拟合。
//   2. **必须带对抗变体。** 用「按分词器规则生成的查询」去测「同一套分词器建的索引」，
//      recall 恒等于 1.0，什么都证明不了。所以查询写成**人真正会说的样子**：
//      大写、粘连、语序倒过来、口语前缀 —— 这些都不是分词器自己会生成的。
//   3. **负例是唯一造不了假的资产。** 「问库里没有的事，必须返回空」不依赖任何标注质量，
//      也没法靠调阈值凑过去。所以负例是**硬断言**，正例的 recall 只报告、不设线。

import { retrieve } from './retrieve.mjs';
import { DEFAULTS } from './config.mjs';

/** 合成库：话题取自 M0 的真实使用痕迹（不是随机字符串），但整体是造的 */
export const CORPUS = [
  { id: 'n1', text: '本地出图保形用 img2img，denoise 取 0.60 左右，太高就变糊', kind: 'skill', tags: ['出图'] },
  { id: 'n2', text: 'denoise 调到 0.75 之后背景会糊，人物轮廓也会崩', kind: 'skill', tags: ['出图'] },
  { id: 'n3', text: 'B站视频转写用 yt-dlp 拿音频再走 faster-whisper，别用在线接口', kind: 'skill' },
  { id: 'n4', text: 'curl 下载大文件要加 --retry 3 --continue-at -，断了能续', kind: 'skill' },
  { id: 'n5', text: '注入预算：日志 ≤1000 字符 ≤8 条，任务卡独立 ≤400 字符', kind: 'work', tags: ['记忆核'] },
  { id: 'n6', text: '倒排索引落盘用 tmp + rename，别原地覆写，断电会留半个文件', kind: 'work', tags: ['记忆核'] },
  { id: 'n7', text: '锁目录重试 50ms 到 5 秒超时，退出码 4；跨主机永不判过期', kind: 'work', tags: ['记忆核'] },
  { id: 'n8', text: 'BM25 的 k1=1.5、b=0.75，IDF 用加一形式，否则常见词会扣分', kind: 'work' },
  { id: 'n9', text: '她喜欢结论在前、分歧保持可见，不要绕弯子', kind: 'life', tags: ['沟通'] },
  { id: 'n10', text: 'python3 在这台机器上是 WindowsApps 的空壳，静默失败且退出 0', kind: 'life', tags: ['环境'] },
  { id: 'n11', text: '晚上十一点之后别再提开工的事，那会儿只想收尾', kind: 'life' },
  { id: 'n12', text: 'README 用大白话写，别写给评审看', kind: 'style' },

  // ---- 干扰项：真正让 recall / MRR 有意义的那些条目 ----
  // 没有它们，12 条库 + top-8 会让 recall 恒等于 1.0 —— 那是最像"通过"的无效评测。
  // 这些条目刻意与正例共享话题词（denoise、转写、锁、预算），但**不回答**那些问题。
  { id: 'n13', text: 'denoise 低于 0.4 基本没变化，不如直接调 prompt', kind: 'skill', tags: ['出图'] },
  { id: 'n14', text: 'img2img 的 strength 和 denoise 在 A1111 里是同一个东西的两个名字', kind: 'skill', tags: ['出图'] },
  { id: 'n15', text: '出图糊还有一个原因：放大模型选错，用 4x-UltraSharp 会锐过头', kind: 'skill', tags: ['出图'] },
  { id: 'n16', text: 'seed 固定之后换 prompt 也会变构图，别以为 seed 是全部变量', kind: 'skill', tags: ['出图'] },
  { id: 'n17', text: 'LoRA 叠三个以上就开始互相污染，宁可训一个合并的', kind: 'skill', tags: ['出图'] },
  { id: 'n18', text: 'ControlNet 的 canny 阈值调低会把纹理也当边缘，线稿会脏', kind: 'skill', tags: ['出图'] },
  { id: 'n19', text: '出图队列一次别超过 8 张，显存不够会掉到 CPU 上跑', kind: 'skill', tags: ['出图'] },
  { id: 'n20', text: '负向提示词加太多反而出塑料感，三个够了', kind: 'skill', tags: ['出图'] },

  { id: 'n21', text: 'yt-dlp 下 B站 要带 cookie，否则 1080p 只给 480p', kind: 'skill', tags: ['视频'] },
  { id: 'n22', text: 'faster-whisper 的 large-v3 在 8G 显存上要 int8，否则 OOM', kind: 'skill', tags: ['视频'] },
  { id: 'n23', text: '字幕断句按标点切比按字数切准，但标点在 ASR 里经常没有', kind: 'skill', tags: ['视频'] },
  { id: 'n24', text: 'ffmpeg 抽帧用 -vf fps=1 比 -r 稳，后者会重复帧', kind: 'skill', tags: ['视频'] },
  { id: 'n25', text: 'B站 的 AI 字幕经常是音译错字，专有名词一律要人看一遍', kind: 'skill', tags: ['视频'] },
  { id: 'n26', text: '视频转写之后再让模型总结，比直接喂视频便宜两个数量级', kind: 'skill', tags: ['视频'] },
  { id: 'n27', text: '长视频分段转写要重叠 2 秒，不然句子会在接缝处断开', kind: 'skill', tags: ['视频'] },

  { id: 'n28', text: 'curl 加 -L 才会跟重定向，B站 短链不加就拿到 302 的空体', kind: 'skill', tags: ['下载'] },
  { id: 'n29', text: '断点续传的前提是服务端支持 Range，不支持就只能从头来', kind: 'skill', tags: ['下载'] },
  { id: 'n30', text: 'aria2c 多线程对小文件反而更慢，握手开销占大头', kind: 'skill', tags: ['下载'] },
  { id: 'n31', text: '下载完先校验 sha256，别信文件大小对了就是对的', kind: 'skill', tags: ['下载'] },

  { id: 'n32', text: '注入块的顺序：任务卡在最前，然后按分数降序，尾部是提示行', kind: 'work', tags: ['记忆核'] },
  { id: 'n33', text: '预算超了要按字符截断，不许把一条记忆切成半句话', kind: 'work', tags: ['记忆核'] },
  { id: 'n34', text: '低置信度时宁可不注入，注入错的比不注入坏得多', kind: 'work', tags: ['记忆核'] },
  { id: 'n35', text: '任务卡五行固定字段，下一步永远不许留空', kind: 'work', tags: ['记忆核'] },
  { id: 'n36', text: '日志按月切文件，一行一个紧凑 JSON，别 prettify', kind: 'work', tags: ['记忆核'] },
  { id: 'n37', text: '检索的候选准入不看 topK 也不看 minScore，那是后面才过滤的', kind: 'work', tags: ['记忆核'] },
  { id: 'n38', text: '置信度是三档读数，不是分数旋钮，别拿它当质量指标', kind: 'work', tags: ['记忆核'] },
  { id: 'n39', text: '同分时按输入顺序稳定排序，否则每次跑结果都不一样', kind: 'work', tags: ['记忆核'] },

  { id: 'n40', text: '锁是目录不是文件，因为 mkdir 在 POSIX 和 Windows 上都是原子的', kind: 'work', tags: ['记忆核'] },
  { id: 'n41', text: '持锁期间只做追加，不做重建 —— 重建要读全库，会拖长持锁时间', kind: 'work', tags: ['记忆核'] },
  { id: 'n42', text: '过期锁的判定要三个条件同时满足：够老、同主机、进程已死', kind: 'work', tags: ['记忆核'] },
  { id: 'n43', text: '锁争用退出码是 4，别和参数错误混用', kind: 'work', tags: ['记忆核'] },

  { id: 'n44', text: 'BM25 的 avgdl 只统计活条目，死条目留在 posting 里但不进统计', kind: 'work', tags: ['记忆核'] },
  { id: 'n45', text: 'IDF 用经典形式在 df 超过 N/2 时会给负分，所以必须加一', kind: 'work', tags: ['记忆核'] },
  { id: 'n46', text: 'k1 和饱和常数数值上都是 1.5，纯属巧合，必须是两个符号', kind: 'work', tags: ['记忆核'] },
  { id: 'n47', text: 'BM25F-lite 的做法是 tag 里的词频乘 2，不是单独算一路分数', kind: 'work', tags: ['记忆核'] },
  { id: 'n48', text: '分词之后再 2-gram 是为了 CJK，纯英文会翻倍词表，得靠归一化压住', kind: 'work', tags: ['记忆核'] },

  { id: 'n49', text: '这台机器的 bash 里 node 是可靠的，python 不是', kind: 'life', tags: ['环境'] },
  { id: 'n50', text: 'Windows 的路径反斜杠在 bash 里要写成斜杠，否则被当转义', kind: 'life', tags: ['环境'] },
  { id: 'n51', text: '临时目录在 AppData\\Local\\Temp，不是 /tmp 那个真路径', kind: 'life', tags: ['环境'] },
  { id: 'n52', text: 'grep 没匹配会退出 1，接在 && 后面会把整条命令截断', kind: 'life', tags: ['环境'] },
  { id: 'n53', text: 'node --test 接 grep 会掩盖失败，必须看 ℹ fail 那一行', kind: 'life', tags: ['环境'] },

  { id: 'n54', text: '她讨厌"应该没问题"这种话，要报就报实测值', kind: 'life', tags: ['沟通'] },
  { id: 'n55', text: '她会让两个 AI 互评，自己当传声筒，所以分歧要写在明面上', kind: 'life', tags: ['沟通'] },
  { id: 'n56', text: '她要求卡住就立刻说，不许硬上绕过去', kind: 'life', tags: ['沟通'] },
  { id: 'n57', text: '她看东西很快，长句子会被跳过，结论要放第一行', kind: 'life', tags: ['沟通'] },

  { id: 'n58', text: '代码注释写"为什么"，不写"是什么"，变量名已经说了是什么', kind: 'style' },
  { id: 'n59', text: '文档按"哪里容易看起来对"组织，不按文件目录组织', kind: 'style' },
  { id: 'n60', text: '宁可留一处诚实的洞并标出来，不要写一句圆过去的假话', kind: 'style' },
];

/**
 * 查询集。
 * - `expect` 非空 = 正例（至少要召回它们中的一个）
 * - `expect: []` = **负例**：库里确实没有这件事，正确答案是「空」
 * - `variants` 是**人工写的变形**，不是程序生成的 —— 程序生成的变形会跟着分词器一起错
 */
export const QUERIES = [
  { q: 'denoise 取多少', expect: ['n1', 'n2'], variants: ['Denoise 取多少', 'DENOISE 取多少', 'denoise0.6 会怎样', '多少 denoise 取'] },
  { q: '出图保形用什么', expect: ['n1'], variants: ['上次那个出图保形用啥', '保形 出图 用什么'] },
  { q: 'B站视频怎么转写', expect: ['n3'], variants: ['b站视频怎么转写', '转写 B站 视频 方法'] },
  { q: '大文件下载断了怎么续', expect: ['n4'], variants: ['curl 断了怎么续', '下载 断了 续传'] },
  { q: '注入预算多少条', expect: ['n5'], variants: ['注入预算 几条', '预算 注入 条数'] },
  { q: '索引怎么落盘', expect: ['n6'], variants: ['索引 落盘 怎么做', 'tmp rename 落盘'] },
  { q: '锁超时退出码是几', expect: ['n7'], variants: ['锁 超时 退出码', '退出码 4 锁'] },
  { q: 'BM25 参数', expect: ['n8'], variants: ['bm25 k1 b 取值', 'BM25参数是多少'] },
  { q: '她喜欢什么沟通方式', expect: ['n9'], variants: ['沟通 偏好 结论在前', '她 喜欢 怎么说话'] },
  { q: 'python3 能用吗', expect: ['n10'], variants: ['python 是空壳吗', 'Python3 静默失败'] },

  // ---- 负例：库里没有这些事 ----
  { q: 'Rust 的 borrow checker 怎么绕过去', expect: [], why: '整套语料没有 Rust' },
  { q: 'Kubernetes 集群怎么扩容', expect: [], why: '没有容器编排' },
  { q: '蛋糕烤多少度', expect: [], why: '没有任何烹饪内容' },
  { q: '去年冬天的滑雪场', expect: [], why: '没有旅行记录' },
  { q: '税务申报截止日期', expect: [], why: '没有财务内容' },
  { q: 'quantum entanglement 论文', expect: [], why: '纯英文物理，且库里没有' },
];

/**
 * 跑一次评测（纯内存，不碰用户数据）。
 * @param {{k?:number, mode?:'lexical'|'full', cfg?:object, now?:number}} [opts]
 */
export function runEval(opts = {}) {
  const cfg = opts.cfg ?? { ...DEFAULTS };
  const k = opts.k ?? 8;
  const mode = opts.mode ?? 'lexical';
  const now = opts.now ?? Date.parse('2026-11-11T12:00:00+08:00'); // 钉住时钟：浮点分数不能带漂移

  const items = CORPUS.map((it) => ({ ...it }));

  const cases = [];
  let negTotal = 0;
  let negPass = 0;
  let posTotal = 0;
  let posHit = 0;
  let rrSum = 0;

  for (const c of QUERIES) {
    const forms = c.variants?.length ? [c.q, ...c.variants] : [c.q];
    for (const form of forms) {
      const r = retrieve(items, form, cfg, { k, mode, now });
      const got = r.items.map((it) => it.id);

      if (c.expect.length === 0) {
        negTotal += 1;
        // 负例的判据是**端到端行为**，不是「retrieve 返回空数组」：
        // 真实路径上 inject 会把 low 档当空处理（§5.1），所以「有候选但判 low」也是正确答案。
        // 只按 items.length 判，会把一个其实不会注入任何东西的检索算成失败。
        const ok = got.length === 0 || r.confidence === 'low';
        if (ok) negPass += 1;
        else cases.push({ q: form, kind: 'negative', ok, got, confidence: r.confidence, why: c.why });
        continue;
      }

      posTotal += 1;
      const hitAt = got.findIndex((id) => c.expect.includes(id));
      const ok = hitAt >= 0;
      if (ok) {
        posHit += 1;
        rrSum += 1 / (hitAt + 1);
      } else {
        cases.push({ q: form, kind: 'positive', ok, got, expect: c.expect });
      }
    }
  }

  return {
    k,
    mode,
    positives: { total: posTotal, hit: posHit, recall: posTotal ? posHit / posTotal : 0, mrr: posTotal ? rrSum / posTotal : 0 },
    negatives: { total: negTotal, passed: negPass },
    failures: cases,
  };
}

/** 一行摘要（CLI 默认输出）。刻意**不打印阈值达标与否** —— 合成集不配给阈值判合格。 */
export function formatReport(r) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  return [
    `合成语料：${CORPUS.length} 条 / 查询 ${QUERIES.length} 组`,
    `正例 recall@${r.k} ${pct(r.positives.recall)}（${r.positives.hit}/${r.positives.total}）· MRR ${r.positives.mrr.toFixed(3)}`,
    `负例（库里没有的事 → 必须空）${r.negatives.passed}/${r.negatives.total} 通过`,
    r.failures.length ? `未通过 ${r.failures.length} 例（详见 --json）` : '全部通过',
    '注意：这是合成集，只用来防退化。**阈值不许拿它标定** —— 标定只认真实标注（E）。',
  ].join('\n');
}
