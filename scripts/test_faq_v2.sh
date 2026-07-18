#!/usr/bin/env bash
# P0 修改的 mock 单元测试（不碰 docker/容器，纯文件 + stub）
set +eu
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

# ---- 全局 stub + 加载被测库 ----
CONTAINER_NAME=test PROJECT_DIR=/tmp COMPOSE_FILE_NAME=x ENV_FILE_NAME=y \
  LOG_FILE=/dev/null RUN_ID=test IMAGE_REPO=x
info(){ :; }; ok(){ :; }; warn(){ echo "WARN: $*" >&2; }; fail(){ :; }
die(){ echo "DIE: $*" >&2; exit 1; }; section(){ :; }; on_error(){ :; }
# 静默加载（docker-helpers.sh 可能 source common.sh，忽略其副作用）
source lib/docker-helpers.sh 2>/dev/null
set +eu
# re-stub（防止 common.sh 覆盖 die/info 等）
info(){ :; }; ok(){ :; }; warn(){ echo "WARN: $*" >&2; }; fail(){ :; }
die(){ echo "DIE: $*" >&2; exit 1; }; section(){ :; }
# override docker 依赖
container_is_running(){ return 1; }
backup_data_volumes(){ return 0; }
_detect_container_uid(){ echo 1000; }
_detect_container_gid(){ echo 1000; }

pass=0; failc=0
check(){ if [ "$1" = "$2" ]; then echo "  PASS: $3"; pass=$((pass+1)); else echo "  FAIL: $3 (got=[$1] want=[$2])"; failc=$((failc+1)); fi; }

echo "===== TEST 1: compose_update_build_version (无引号) ====="
D=$(mktemp -d)
printf 'services:\n  x:\n    build:\n      args:\n        OPENCLAW_VERSION: 2026.6.9-beta.1\n' > "$D/docker-compose.v2.yml"
PROJECT_DIR="$D" COMPOSE_FILE_NAME="docker-compose.v2.yml" RUN_ID=t1 LOG_FILE=/dev/null \
  compose_update_build_version "2026.7.1"
line=$(grep OPENCLAW_VERSION "$D/docker-compose.v2.yml")
echo "  result: [$line]"
echo "$line" | grep -qF 'OPENCLAW_VERSION: 2026.7.1' && check ok ok "无引号替换" || check bad ok "无引号替换"
ls "$D"/*.bak-ver-t1 >/dev/null 2>&1 && echo "  备份: 已生成" || echo "  备份: 缺失"
rm -rf "$D"

echo "===== TEST 2: compose_update_build_version (有引号 -> 去引号) ====="
D=$(mktemp -d)
printf 'services:\n  x:\n    build:\n      args:\n        OPENCLAW_VERSION: "2026.6.9-beta.1"\n' > "$D/docker-compose.v2.yml"
PROJECT_DIR="$D" COMPOSE_FILE_NAME="docker-compose.v2.yml" RUN_ID=t2 LOG_FILE=/dev/null \
  compose_update_build_version "2026.7.1"
line=$(grep OPENCLAW_VERSION "$D/docker-compose.v2.yml")
echo "  result: [$line]"
echo "$line" | grep -qF 'OPENCLAW_VERSION: 2026.7.1' && check ok ok "有引号替换" || check bad ok "有引号替换"
rm -rf "$D"

echo "===== TEST 3: dockerfile_update_version ====="
D=$(mktemp -d)
printf 'FROM node\nARG OPENCLAW_VERSION=2026.6.9-beta.1\nRUN echo hi\n' > "$D/Dockerfile.v2"
PROJECT_DIR="$D" RUN_ID=t3 LOG_FILE=/dev/null \
  dockerfile_update_version "2026.7.1"
line=$(grep '^ARG OPENCLAW_VERSION' "$D/Dockerfile.v2")
echo "  result: [$line]"
echo "$line" | grep -qF 'ARG OPENCLAW_VERSION=2026.7.1' && check ok ok "Dockerfile ARG 替换" || check bad ok "Dockerfile ARG 替换"
rm -rf "$D"

echo "===== TEST 4: restore_data_volumes happy path (新数据就位 + 无残留) ====="
D=$(mktemp -d); BK=$(mktemp -d); TN=$(mktemp -d)
mkdir -p "$D/openclaw-data"; echo "OLD" > "$D/openclaw-data/marker"
mkdir -p "$TN/openclaw-data"; echo "NEW" > "$TN/openclaw-data/marker"
tar -czf "$BK/openclaw-data.tgz" -C "$TN" openclaw-data
# 子 shell 隔离 die 的 exit
( PROJECT_DIR="$D" RUN_ID=t4 LOG_FILE=/dev/null restore_data_volumes "$BK" )
rc=$?
m=$(cat "$D/openclaw-data/marker" 2>/dev/null)
check "$m" "NEW" "happy: 新数据就位(marker=NEW)"
check "$rc" "0" "happy: rc=0"
if ls -d "$D"/.restore-* >/dev/null 2>&1; then check "leftover" "none" "happy: 无 staging/old 残留"; else check "none" "none" "happy: 无 staging/old 残留"; fi
rm -rf "$D" "$BK" "$TN"

echo "===== TEST 5: restore_data_volumes 损坏 tgz (旧数据未动 + die) ====="
D=$(mktemp -d); BK=$(mktemp -d)
mkdir -p "$D/openclaw-data"; echo "OLD" > "$D/openclaw-data/marker"
head -c 64 /dev/urandom > "$BK/openclaw-data.tgz"  # 损坏的 tgz
( PROJECT_DIR="$D" RUN_ID=t5 LOG_FILE=/dev/null restore_data_volumes "$BK" )
rc=$?
m=$(cat "$D/openclaw-data/marker" 2>/dev/null)
check "$m" "OLD" "损坏: 旧数据未动(marker=OLD)"
if [ "$rc" -ne 0 ]; then check "nonzero" "nonzero" "损坏: rc 非零(die 中止)"; else check "$rc" "nonzero" "损坏: rc 非零"; fi
if ls -d "$D"/.restore-* >/dev/null 2>&1; then check "leftover" "none" "损坏: staging 已清理"; else check "none" "none" "损坏: staging 已清理"; fi
rm -rf "$D" "$BK"

echo "===== TEST 6: restore_data_volumes 缺少 tgz 顶层目录 (旧数据未动) ====="
D=$(mktemp -d); BK=$(mktemp -d); TN=$(mktemp -d)
mkdir -p "$D/openclaw-data"; echo "OLD" > "$D/openclaw-data/marker"
# 故意打包成 wrong/ 而非 openclaw-data/
mkdir -p "$TN/wrong"; echo "X" > "$TN/wrong/marker"
tar -czf "$BK/openclaw-data.tgz" -C "$TN" wrong
( PROJECT_DIR="$D" RUN_ID=t6 LOG_FILE=/dev/null restore_data_volumes "$BK" )
rc=$?
m=$(cat "$D/openclaw-data/marker" 2>/dev/null)
check "$m" "OLD" "错顶层: 旧数据未动(marker=OLD)"
if [ "$rc" -ne 0 ]; then check "nonzero" "nonzero" "错顶层: rc 非零(die 中止)"; else check "$rc" "nonzero" "错顶层: rc"; fi
rm -rf "$D" "$BK" "$TN"

echo "===== TEST 7: compose_update_image_tag (原代码 sed，顺带验证) ====="
D=$(mktemp -d)
printf 'services:\n  x:\n    image: faq-v2-openclaw:2026.06.20-r25\n' > "$D/docker-compose.v2.yml"
( PROJECT_DIR="$D" COMPOSE_FILE_NAME="docker-compose.v2.yml" IMAGE_REPO="faq-v2-openclaw" RUN_ID=t7 LOG_FILE=/dev/null compose_update_image_tag "2026.07.01-r1" )
rc=$?
line=$(grep '^    image:' "$D/docker-compose.v2.yml")
echo "  result: [$line]"
echo "$line" | grep -qF 'image: faq-v2-openclaw:2026.07.01-r1' && check ok ok "image tag 替换" || check bad ok "image tag 替换"
check "$rc" "0" "image tag: rc=0"
[ ! -f "$D/docker-compose.v2.yml.bak" ] && check "clean" "clean" "sed .bak 已清理" || check "leftover" "clean" "sed .bak 已清理"
[ -f "$D/docker-compose.v2.yml.bak-t7" ] && check "exists" "exists" "cp 备份(.bak-t7) 保留" || check "missing" "exists" "cp 备份(.bak-t7) 保留"
rm -rf "$D"

echo
echo "===== SUMMARY: pass=$pass fail=$failc ====="
if [ "$failc" -eq 0 ]; then echo "ALL MOCK TESTS PASSED"; else echo "SOME TESTS FAILED"; fi
