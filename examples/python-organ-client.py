#!/usr/bin/env python3
"""
MemoryCore 跨语言外部器官接入示例（零第三方依赖，纯 Python 标准库）

演示任意外部语言（Python / Go / Rust 等）如何完全不接触 Node.js 内部源码，
仅通过冻结的 `/api/v1/organ/*` 本地 HTTP 契约与 MemoryCore-Suite 协同工作：
  1. GET  /api/v1/organ/meta      —— 校验协议版本与能力声明
  2. GET  /api/v1/organ/personas  —— 读取可用角色卡清单
  3. POST /api/v1/organ/remember  —— 分别写入主库全局事实与物理独立隔离空间事实
  4. POST /api/v1/organ/recall    —— 双向零串味断言（主库 ↔ 物理隔离空间互不泄漏）

用法：
  python examples/python-organ-client.py --base-url http://127.0.0.1:3737
"""

import argparse
import json
import sys
import urllib.error
import urllib.request


# 本机环回直连，不走系统 HTTP 代理
NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_json(method: str, url: str, payload=None):
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with NO_PROXY_OPENER.open(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw)
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {err.code} on {method} {url}: {raw}") from err


def main() -> int:
    parser = argparse.ArgumentParser(description="MemoryCore Python Organ HTTP Client Smoke Test")
    parser.add_argument("--base-url", default="http://127.0.0.1:3737", help="MemoryCore Studio HTTP base URL")
    args = parser.parse_args()
    base = args.base_url.rstrip("/")

    # 1. 协议握手
    status, meta = http_json("GET", f"{base}/api/v1/organ/meta")
    assert status == 200 and meta.get("ok") is True, f"meta failed: {meta}"

    # 2. 读取角色清单
    status, personas = http_json("GET", f"{base}/api/v1/organ/personas")
    assert status == 200 and personas.get("ok") is True, f"personas failed: {personas}"

    global_canary = "PY_GLOBAL_CANARY_8848"
    isolated_secret = "PY_ISOLATED_SECRET_4242"
    iso_persona = "py-external-organ-iso"

    # 3a. 写入主库全局事实
    status, w_global = http_json(
        "POST",
        f"{base}/api/v1/organ/remember",
        {
            "text": f"Python 外部器官写入主库事实：{global_canary} 部署于本机环回接口",
            "kind": "work",
            "stability": "stable",
            "organ": "python-channel-organ",
        },
    )
    assert status == 200 and w_global.get("ok") is True, f"global remember failed: {w_global}"

    # 3b. 写入物理独立隔离空间（memory/isolated/py-external-organ-iso/）
    status, w_iso = http_json(
        "POST",
        f"{base}/api/v1/organ/remember",
        {
            "text": f"物理隔离角色私密约定：{isolated_secret} 绝不共享到主库",
            "kind": "work",
            "stability": "stable",
            "personaId": iso_persona,
            "isolated": True,
            "organ": "python-channel-organ",
        },
    )
    assert status == 200 and w_iso.get("ok") is True, f"isolated remember failed: {w_iso}"

    # 4a. 主库召回：应命中 global_canary，且绝不泄漏 isolated_secret
    _, r_main_hit = http_json("POST", f"{base}/api/v1/organ/recall", {"query": global_canary})
    assert any(global_canary in str(it.get("text", "")) for it in r_main_hit.get("items", [])), (
        f"main recall missed global canary: {r_main_hit}"
    )

    _, r_main_leak = http_json("POST", f"{base}/api/v1/organ/recall", {"query": isolated_secret})
    assert not any(isolated_secret in str(it.get("text", "")) for it in r_main_leak.get("items", [])), (
        f"main recall leaked isolated secret: {r_main_leak}"
    )

    # 4b. 隔离空间召回：应命中 isolated_secret，且绝不泄漏 global_canary
    _, r_iso_hit = http_json(
        "POST",
        f"{base}/api/v1/organ/recall",
        {"query": isolated_secret, "personaId": iso_persona, "isolated": True},
    )
    assert any(isolated_secret in str(it.get("text", "")) for it in r_iso_hit.get("items", [])), (
        f"isolated recall missed secret: {r_iso_hit}"
    )

    _, r_iso_leak = http_json(
        "POST",
        f"{base}/api/v1/organ/recall",
        {"query": global_canary, "personaId": iso_persona, "isolated": True},
    )
    assert not any(global_canary in str(it.get("text", "")) for it in r_iso_leak.get("items", [])), (
        f"isolated recall leaked global canary: {r_iso_leak}"
    )

    summary = {
        "ok": True,
        "apiVersion": meta.get("apiVersion"),
        "personasCount": len(personas.get("items", [])),
        "globalHit": True,
        "isolatedHit": True,
        "bidirectionalZeroLeak": True,
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
