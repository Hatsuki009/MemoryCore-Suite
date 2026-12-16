// dsh-memorycore / client.js —— 会话窗口上的两个开关（采集 / 注入）
//
// ── 这是什么格式 ──
//
//   宿主浏览器那一半从 `window.__ModuleLoader__.load({id, factory})` 取模块，
//   id 必须**等于包名**（dsh-memorycore），factory 里自己 require('react')。
//   这是宿主官方的客户端模块格式，**手写就行，不需要打包**：
//   Xsdsh-purge 的 client.js（1 MB）也是这个形状，它只是把 TSX 编出来的片段拼在一起。
//   所以这一份零依赖、零构建，改完重启 DSH 就生效。
//
// ── 挂在哪 ──
//
//   `conversation.input.right`：composer 工具行里、提交按钮左边的紧凑控件位
//   （conversation 包的 SlotMap：`{kind:'list', scope:'session'}`）。
//   它 per-session 渲染，`inject: (sessionId) => ({sessionId})` 直接把当前会话 id 递进来 ——
//   这正是"会话级开关"需要的东西。同一排上 purge 的回退/清洗按钮就在这儿，形状照它。
//
// ── 状态从哪来、写回哪去 ──
//
//   读写都打本机宿主的 `/memorycore/session-flags`（plugin/lib/flags-http.js），
//   端点背后是 `memory/session-flags.json` —— 和 Host 侧注入闸、memorycore_session_flags 工具
//   读的是**同一份文件**，所以界面显示的开/关就是实际生效的值，不存在第二份状态。
//   不经过 QQ 桥接、不经过 SnowLuma、也不经过任何远程服务。
//
// ── 交互口径（照宿主同类控件的做法）──
//
//   · role="switch" + aria-checked（宿主自己的开关都这么标）
//   · 点击后**乐观更新**，POST 回来后以**服务端回读的值**为准；失败回滚成旧值并提示
//     （不能让"看起来点成功了、其实没存上"这种事发生 —— 这套开关最怕静默不一致）
//   · 读取失败时按钮禁用并显示原因，而不是假装是开
//   · 外面包一层错误边界：这个控件崩了只能是它自己不显示，不能把整个 slot 弄白

window.__ModuleLoader__.load({
  id: 'dsh-memorycore',
  // ── 导出形状（2026-12-01 照 dsh-fish-memory 改）──
  //   fish-memory 是同一台机器上跑得好好的那一份，它的半边是**玩具 CJS**：
  //     var module = { exports: {} } / var exports = module.exports / … / exports.apply = apply /
  //     return module.exports
  //   改前我们是 `return { name, inject, apply }` 字面量 —— 语义上等价（宿主只认 `.apply` 是函数），
  //   但两种写法在多一层包装/互操作处理上不是同一条路；照着能跑的改，少一种变量。
  //
  //   ⚠ 顺带收掉一处**真会让整包不激活**的东西：`inject` 里原来写着 'locale'。
  //   cordis-client-runner 的 fiber 对未满足的 inject 声明会**挂起**（它的 load 结果里
  //   专门有 `waitingFor: Object.keys(fiber.inject).filter(...)` 这一项）—— 也就是说
  //   locale 服务晚一步/不在，这两个开关就永远不会 render，而且不报错。
  //   locale 只是**字典**（组件里本来就有中文兜底），用 `ctx.get('locale')` 可选取，
  //   取不到就不翻译 —— 和 fish-memory 的 `inject = ['slots']` 一个口径。
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')

    const h = React.createElement
    const NS = 'memorycore'
    /** 只依赖 slots：没有它就没地方挂；locale 走可选查表（见 apply）。 */
    const inject = ['slots']
    /** 与 plugin/lib/flags-http.js 的 SESSION_FLAGS_PATH 必须一致。 */
    const API = '/memorycore/session-flags'

    /** 文案。走宿主 locale 服务；注册失败时退回中文常量（界面不能因为缺字典变空白）。 */
    const DICT = {
      zh: {
        collect: '采集',
        inject: '注入',
        collectTitle: '采集：这个会话的内容能不能被 memorycore 读取、抽取、进库',
        injectTitle: '注入：memorycore 能不能在这个会话里自动注入回忆（任务卡 + 记忆块）',
        on: '开',
        off: '关',
        saving: '保存中…',
        loadFailed: '读不到开关状态',
        saveFailed: '没存上，已退回原样',
        retry: '重试',
      },
      en: {
        collect: 'Capture',
        inject: 'Inject',
        collectTitle: 'Capture: whether this session\'s content may be read, extracted and stored',
        injectTitle: 'Inject: whether memorycore may inject memories into this session',
        on: 'on',
        off: 'off',
        saving: 'saving…',
        loadFailed: 'cannot read switch state',
        saveFailed: 'not saved, reverted',
        retry: 'retry',
      },
    }

    const STYLE_ID = 'dsh-memorycore-switches'

    /** 组件内联样式：卸载即随元素消失，不往 document.head 里塞东西。 */
    function StyleTag() {
      return h(
        'style',
        { 'data-dsh-memorycore': STYLE_ID },
        `
.dsh-memorycore-sw { display:inline-flex; align-items:center; gap:2px; }
.dsh-memorycore-sw button {
  font: inherit; font-size: 11px; line-height: 1;
  display: inline-flex; align-items: center; gap: 4px;
  padding: 5px 8px; border-radius: 999px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-subtle, rgba(128,128,128,.35));
  background: transparent;
  color: var(--dsw-alias-text-secondary, inherit);
  transition: background-color .12s ease, border-color .12s ease, color .12s ease;
}
.dsh-memorycore-sw button:hover:not(:disabled) { background: var(--dsw-alias-bg-hover, rgba(128,128,128,.12)); }
.dsh-memorycore-sw button:disabled { opacity: .55; cursor: default; }
.dsh-memorycore-sw button[aria-checked="true"] {
  border-color: var(--dsw-alias-accent, #247bbf);
  color: var(--dsw-alias-accent, #247bbf);
}
.dsh-memorycore-sw .dot {
  width: 6px; height: 6px; border-radius: 50%;
  background: currentColor; opacity: .35;
}
.dsh-memorycore-sw button[aria-checked="true"] .dot { opacity: 1; }
.dsh-memorycore-sw .err { font-size: 11px; color: var(--dsw-alias-status-danger, #d9534f); margin-left: 6px; }
.dsh-memorycore-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
        `,
      )
    }

    /** 一次 GET：拿当前会话的两个开关。 */
    async function loadFlags(sessionId, signal) {
      const url = `${API}?sessionId=${encodeURIComponent(sessionId)}`
      const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (!data || data.ok !== true) throw new Error(String(data?.error ?? 'bad payload'))
      return data
    }

    /** 一次 POST：改一个开关，返回服务端回读的完整状态。 */
    async function saveFlag(sessionId, patch) {
      const response = await fetch(API, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, ...patch }),
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || !data || data.ok !== true) throw new Error(String(data?.error ?? `HTTP ${response.status}`))
      return data
    }

    function SwitchGroup(props) {
      const sessionId = props.sessionId
      const t = typeof props.t === 'function' ? props.t : (key) => DICT.zh[key] ?? key
      const [state, setState] = React.useState(null) // {collect, inject} | null
      const [busy, setBusy] = React.useState('')
      const [err, setErr] = React.useState('')
      const aliveRef = React.useRef(true)

      const sync = React.useCallback(
        (signal) => {
          if (!sessionId) return
          loadFlags(sessionId, signal).then(
            (data) => {
              if (!aliveRef.current) return
              setState({ collect: data.collect !== false, inject: data.inject !== false })
              setErr('')
            },
            (e) => {
              if (!aliveRef.current) return
              if (e && (e.name === 'AbortError' || String(e.message).includes('aborted'))) return
              setState(null)
              setErr(`${t('loadFailed')}（${String(e?.message ?? e)}）`)
            },
          )
        },
        [sessionId, t],
      )

      React.useEffect(() => {
        aliveRef.current = true
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null
        sync(ctrl ? ctrl.signal : undefined)
        return () => {
          aliveRef.current = false
          try { ctrl && ctrl.abort() } catch { /* ignore */ }
        }
      }, [sync])

      if (!sessionId) return null

      const toggle = (key) => {
        if (!state || busy) return
        const prev = state
        const want = !state[key]
        setState({ ...state, [key]: want }) // 乐观更新
        setBusy(key)
        setErr('')
        saveFlag(sessionId, { [key]: want }).then(
          (data) => {
            if (!aliveRef.current) return
            // 以服务端回读为准：不做"我以为成功了"的推测。
            setState({ collect: data.collect !== false, inject: data.inject !== false })
            setBusy('')
          },
          (e) => {
            if (!aliveRef.current) return
            setState(prev) // 回滚
            setBusy('')
            setErr(`${t('saveFailed')}（${String(e?.message ?? e)}）`)
          },
        )
      }

      const label = (key) => t(key)
      const titleFor = (key) => t(`${key}Title`)

      const item = (key) =>
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': state ? (state[key] ? 'true' : 'false') : 'false',
            'aria-label': `${label(key)}：${state ? (state[key] ? t('on') : t('off')) : t('loadFailed')}`,
            title: titleFor(key),
            disabled: !state || Boolean(busy) || Boolean(err && !state),
            onClick: () => toggle(key),
          },
          h('span', { className: 'dot', 'aria-hidden': true }),
          h('span', null, label(key)),
          h('span', { className: 'dsh-memorycore-sr' }, busy === key ? t('saving') : state && state[key] ? t('on') : t('off')),
        )

      return h(
        React.Fragment,
        null,
        h(StyleTag),
        h(
          'span',
          { className: 'dsh-memorycore-sw', 'data-dsh-memorycore-switches': '1' },
          item('collect'),
          item('inject'),
          // 读不到状态时给一次重试 + 原因；状态正常时不占位。
          !state ? h('button', { type: 'button', onClick: () => sync(), title: err || t('retry') }, t('retry')) : null,
          err
            ? h('span', { className: 'err', role: 'alert' }, err)
            : h('span', { className: 'dsh-memorycore-sr', role: 'status', 'aria-live': 'polite' },
                state ? `${label('collect')}${state.collect ? t('on') : t('off')}，${label('inject')}${state.inject ? t('on') : t('off')}` : ''),
        ),
      )
    }

    /**
     * 错误边界：控件崩了只让这一格不显示，别把 slot 弄白。
     * 宿主界面对 slot 组件抛错的处理是打一行 `slot entry crashed in '<slot>'` 然后整格空掉，
     * 用户看到的就是"按钮没了"，没有任何线索。
     */
    class SwitchBoundary extends React.Component {
      constructor(p) {
        super(p)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      componentDidCatch(error) {
        try { console.error('[dsh-memorycore] session switch slot:', error) } catch { /* ignore */ }
      }
      render() {
        if (this.state.failed) return null
        return h(SwitchGroup, this.props)
      }
    }

    function apply(ctx) {
      // 字典：拿不到 locale 服务就跳过，组件里已有中文兜底。
      // 用 ctx.get 而不是 ctx.locale —— 后者是"服务属性读"，只有写进 inject 才允许；
      // 而 inject 里不能再放 locale（会挂起，见文件头），所以这里必须走可选查表。
      let translate = null
      try {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : null
        if (locale && typeof locale.register === 'function') {
          ctx.effect(() => locale.register(NS, DICT), 'dsh-memorycore: dictionaries')
          translate = typeof locale.bind === 'function' ? locale.bind(NS) : null
        }
      } catch (e) {
        try { console.warn('[dsh-memorycore] locale unavailable:', e) } catch { /* ignore */ }
      }

      // 两个开关排在一起，order 30/31（purge 用的是 20/22，留出空档不抢它的位置）。
      ctx.slots.inject('conversation.input.right', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.right',
            id: 'dsh-memorycore-switches',
            order: 30,
            // inject 回调拿到的是**当前会话 id**：会话级开关靠它分流，不靠猜。
            inject: (sessionId) => ({ sessionId, ...(translate ? { t: translate } : {}) }),
          },
          // 传函数组件而不是 class：宿主对这个参数的口径是"组件"，
          // purge 那边传的也是 `() => h(...)` 这种函数。
          (props) => h(SwitchBoundary, props),
        ),
      )
    }

    // 与 dsh-fish-memory 完全同形：往 module.exports 上挂，再把 module.exports 返回。
    // （宿主两边的读法都是"返回对象上有没有 apply 函数"，这样写只是跟那份能跑的对齐。）
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
