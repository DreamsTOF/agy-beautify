#!/usr/bin/env bash
# AGY Beautify 一键安装脚本（macOS / Linux）
# 用法：
#   bash install.sh                         # 从 GitHub 克隆安装
#   bash install.sh <git-url|本地目录|zip>   # 指定来源
#   bash install.sh <来源> <目标目录>        # 自定义安装目录
set -euo pipefail

SOURCE="${1:-https://github.com/DreamsTOF/agy-beautify.git}"
TARGET="${2:-$HOME/.gemini/config/plugins/agy-beautify}"
BRANCH="${AGY_BRANCH:-main}"

mkdir -p "$(dirname "$TARGET")"
BACKUP=""
if [ -e "$TARGET" ]; then
  BACKUP_DIR="$(dirname "$TARGET")"
  BACKUP_ROOT="$(dirname "$BACKUP_DIR")/agy-beautify-backups"
  mkdir -p "$BACKUP_ROOT"
  BACKUP="$BACKUP_ROOT/agy-beautify.bak-$(date +%Y%m%d-%H%M%S)"
  echo "[AGY Beautify] 备份已有安装 -> $BACKUP"
  mv "$TARGET" "$BACKUP"
fi

# Migrate legacy backups left inside plugins/ (which Antigravity loads as duplicate plugins)
PARENT_DIR="$(dirname "$TARGET")"
BACKUP_ROOT="$(dirname "$PARENT_DIR")/agy-beautify-backups"
for lb in "$PARENT_DIR"/agy-beautify.bak-*; do
  if [ -d "$lb" ]; then
    mkdir -p "$BACKUP_ROOT"
    mv "$lb" "$BACKUP_ROOT/" 2>/dev/null && echo "[AGY Beautify] 已将 plugins 下的旧备份移至 $BACKUP_ROOT/" || true
  fi
done

TMP="$(mktemp -d 2>/dev/null || mktemp -d -t agy-beautify-install)"
cleanup() { rm -rf "$TMP"; }
restore() {
  if [ ! -e "$TARGET" ] && [ -n "$BACKUP" ] && [ -e "$BACKUP" ]; then
    mv "$BACKUP" "$TARGET"
    echo "[AGY Beautify] 已恢复原安装。"
  fi
}
trap 'cleanup' EXIT

has_manifest() { [ -f "$1/plugin.json" ] && grep -q '"name"[[:space:]]*:[[:space:]]*"agy-beautify"' "$1/plugin.json"; }

install_from_dir() {
  local src="$1"
  if has_manifest "$src"; then
    mkdir -p "$TARGET"
    tar -cf - -C "$src" --exclude=.git . | tar -xf - -C "$TARGET"
    return 0
  fi
  if has_manifest "$src/agy-beautify"; then
    mkdir -p "$TARGET"
    tar -cf - -C "$src/agy-beautify" --exclude=.git . | tar -xf - -C "$TARGET"
    return 0
  fi
  return 1
}

extract_zip() {
  local src="$1" dest="$2"
  mkdir -p "$dest"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q "$src" -d "$dest" >/dev/null 2>&1 || true
    if [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then return 0; fi
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "$src" "$dest" >/dev/null 2>&1 || true
    if [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then return 0; fi
  fi
  if tar -xf "$src" -C "$dest" >/dev/null 2>&1 || true; then
    if [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then return 0; fi
  fi
  return 1
}

INSTALLED=0
if [ -d "$SOURCE" ]; then
  if install_from_dir "$SOURCE"; then INSTALLED=1; fi
elif [ -f "$SOURCE" ] && [[ "$SOURCE" == *.zip ]]; then
  mkdir -p "$TMP/zip"
  if ! extract_zip "$SOURCE" "$TMP/zip"; then
    echo "[AGY Beautify] 无法解压 zip（缺少 unzip / python3 / bsdtar），请改用目录或 git 来源" >&2
    restore; exit 1
  fi
  if install_from_dir "$TMP/zip"; then INSTALLED=1; fi
fi

if [ "$INSTALLED" -ne 1 ]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "[AGY Beautify] 未找到 git，请先安装 git，或改用本地目录/zip 安装" >&2
    restore; exit 1
  fi
  echo "[AGY Beautify] git clone $SOURCE ($BRANCH) ..."
  if ! git clone --depth 1 --branch "$BRANCH" "$SOURCE" "$TARGET"; then
    rm -rf "$TARGET"
    git clone --depth 1 "$SOURCE" "$TARGET" || { echo "[AGY Beautify] git clone 失败" >&2; restore; exit 1; }
  fi
  INSTALLED=1
fi

if ! has_manifest "$TARGET"; then
  echo "[AGY Beautify] 安装失败：$TARGET 中缺少有效的 plugin.json" >&2
  rm -rf "$TARGET"
  restore
  exit 1
fi

echo "[AGY Beautify] 安装成功 -> $TARGET"
echo "下一步：关闭并重新启动 Antigravity；在侧栏 AGY Beautify -> 实时思维链翻译 中开启翻译。"
if [ -n "$BACKUP" ]; then echo "旧版本已备份到：$BACKUP"; fi
