// dsh-memorycore / session-flags.js —— 薄转发层，实现已下沉至内核 ../../src/session-flags.mjs
//
// 为什么保留此文件并 100% re-export：
//   DSH 插件、MCP Server（bin/mem-mcp.mjs）、CLI（bin/mem.mjs）与独立 Web 工作台（mem-ui）
//   共用同一份内核实现与 `<库根>/session-flags.json`，同时保持插件既有 import 路径零破坏。

export {
  FLAG_DEFAULTS,
  flagsPath,
  normalizeSessionId,
  getFlagDefaults,
  readAll,
  readSession,
  listSessions,
  setSession,
  clearSession,
  collectAllowed,
  injectAllowed,
  sessionIdOf,
} from '../../src/session-flags.mjs'
