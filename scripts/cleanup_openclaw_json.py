#!/usr/bin/env python3
"""
清理 openclaw.json 中不适用于 FAQ-V2 容器环境的字段。

适用场景：
  - 从宿主机直接迁移过来的 openclaw.json 含有大量飞书账号、ollama
    引用、Chrome 路径等，与容器化部署不匹配，需要按"FAQ-V2 容器最小配置"
    原则清理。

用法：
    ssh root@<host> python3 - < scripts/cleanup_openclaw_json.py
  或拷贝到目标机后：
    python3 scripts/cleanup_openclaw_json.py [path]

修复项（共 8 个）：
  S1 删除 channels.feishu              （含 14 个账号 + appSecret，密钥泄露风险）
  S2 删除 models.providers.ollama      （容器内无 ollama 服务）
  S3 删除 agents.defaults.memorySearch （依赖 ollama bge-m3）
  S4 browser.enabled = false           （容器内无 Chrome）
  S5 memory-core.dreaming.enabled=false（容器无需凌晨 cron）
  M1 plugins.entries.ollama.enabled=false + plugins.allow 移除 ollama
  M2 plugins.entries.browser.enabled=false + plugins.allow 移除 browser
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path
from datetime import datetime


def _detect_container_uid_gid() -> str:
    """从 Dockerfile.v2 自动检测容器 USER 的 uid:gid"""
    import os
    dockerfile = Path(__file__).resolve().parent.parent / "Dockerfile.v2"
    if dockerfile.exists():
        for line in dockerfile.read_text().splitlines():
            if line.startswith("USER "):
                user = line.split()[1]
                try:
                    import pwd, grp
                    pw = pwd.getpwnam(user)
                    gr = grp.getgrgid(pw.pw_gid)
                    return f"{pw.pw_uid}:{gr.gr_gid}"
                except (ImportError, KeyError):
                    pass
    return "1000:1000"


def cleanup(path: Path, *, owner_uid_gid: str | None = None) -> None:
    if owner_uid_gid is None:
        owner_uid_gid = _detect_container_uid_gid()
    backup = path.with_name(
        f"{path.name}.before-cleanup-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
    )
    shutil.copy2(path, backup)
    print(f"[INFO] 备份: {backup}")

    d = json.loads(path.read_text())

    # S1 - 移除飞书 channels（含敏感密钥）
    channels = d.get("channels", {})
    if "feishu" in channels:
        n = len(channels["feishu"].get("accounts", {}))
        del channels["feishu"]
        print(f"[FIX S1] channels.feishu 删除（含 {n} 个账号 + 密钥）")
    if "channels" in d and not d["channels"]:
        del d["channels"]
        print("[FIX S1] channels 为空，整段删除")

    # S2 - 移除 ollama provider
    providers = d.get("models", {}).get("providers", {})
    if "ollama" in providers:
        del providers["ollama"]
        print("[FIX S2] models.providers.ollama 删除")

    # S3 - 删除 memorySearch（依赖 ollama bge-m3）
    defaults = d.get("agents", {}).get("defaults", {})
    if "memorySearch" in defaults:
        del defaults["memorySearch"]
        print("[FIX S3] agents.defaults.memorySearch 删除")

    # S4 - 关闭 browser（容器内无 Chrome）
    if "browser" in d:
        d["browser"]["enabled"] = False
        print("[FIX S4] browser.enabled=false")

    # S5/M1/M2 - 关闭无用 plugin
    entries = d.get("plugins", {}).get("entries", {})
    mc_dreaming = entries.get("memory-core", {}).get("config", {}).get("dreaming")
    if mc_dreaming is not None:
        mc_dreaming["enabled"] = False
        print("[FIX S5] memory-core.dreaming.enabled=false")
    if "ollama" in entries:
        entries["ollama"]["enabled"] = False
        print("[FIX M1] plugins.entries.ollama.enabled=false")
    if "browser" in entries:
        entries["browser"]["enabled"] = False
        print("[FIX M2] plugins.entries.browser.enabled=false")

    # 同步 plugins.allow
    allow = d.get("plugins", {}).get("allow")
    if isinstance(allow, list):
        before = list(allow)
        d["plugins"]["allow"] = [p for p in before if p not in ("ollama", "browser")]
        removed = [p for p in before if p not in d["plugins"]["allow"]]
        if removed:
            print(f"[FIX M1/M2] plugins.allow 移除: {removed}")

    path.write_text(json.dumps(d, indent=2, ensure_ascii=False))

    if owner_uid_gid:
        try:
            subprocess.run(["chown", owner_uid_gid, str(path)], check=True)
        except (subprocess.CalledProcessError, FileNotFoundError):
            print(f"[WARN] chown {owner_uid_gid} 失败，请手动修正属主")

    print(f"[INFO] OK 完成 size={path.stat().st_size} bytes")


if __name__ == "__main__":
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(
        "/usrdata/faq-v2/openclaw-data/openclaw.json"
    )
    if not target.exists():
        print(f"[ERR] 文件不存在: {target}", file=sys.stderr)
        sys.exit(1)
    cleanup(target)
