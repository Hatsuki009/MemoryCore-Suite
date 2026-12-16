"""
examples/organ_client.py —— Python 零外部依赖接入 MemoryCore Organ HTTP Protocol v1.0 示例

运行前先启动本地记忆核心服务（默认监听 http://127.0.0.1:3737）：
    npx memory-core
"""

import json
import urllib.request


class MemoryOrganClient:
    def __init__(self, base_url: str = "http://127.0.0.1:3737"):
        self.base = base_url.rstrip("/")

    def _req(self, method: str, path: str, payload=None):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(
            f"{self.base}{path}",
            data=data,
            method=method,
            headers={"Content-Type": "application/json"} if data else {},
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def meta(self):
        return self._req("GET", "/api/v1/organ/meta")

    def remember(self, text: str, kind: str = "work", tags=None, organ: str = "python-organ"):
        return self._req(
            "POST",
            "/api/v1/organ/remember",
            {"text": text, "kind": kind, "tags": tags or [], "organ": organ},
        )

    def recall(self, query: str, since: str = "7d", min_score: float = 0.25, order_by: str = "time_desc", fidelity: str = "balanced"):
        return self._req(
            "POST",
            "/api/v1/organ/recall",
            {
                "query": query,
                "since": since,
                "minScore": min_score,
                "orderBy": order_by,
                "fidelity": fidelity,
            },
        )

    def set_salience(self, node_id: str, salience, note: str = "", organ: str = "python-organ"):
        return self._req(
            "POST",
            "/api/v1/organ/salience",
            {"id": node_id, "salience": salience, "note": note, "organ": organ},
        )


if __name__ == "__main__":
    client = MemoryOrganClient()
    print("Organ Meta:", client.meta())
