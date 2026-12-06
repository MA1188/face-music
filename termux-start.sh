#!/data/data/com.termux/files/usr/bin/sh
# 手机本地离线方案：在 Termux 里运行
#   1. 把所有文件放在手机存储里，例如 /sdcard/Download/face-music/
#   2. Termux 里执行： termux-setup-storage
#   3. 进入目录：     cd ~/storage/shared/Download/face-music
#   4. 启动：         sh termux-start.sh
#   5. Chrome 打开 http://localhost:8000

set -e

if ! command -v python >/dev/null 2>&1; then
  echo "首次运行，正在安装 Python ..."
  pkg update -y
  pkg install -y python
fi

cd "$(dirname "$0")"

# 防止切到 Chrome 后 Termux 被系统杀掉
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock

PORT=8000
IP=$(ip addr show wlan0 2>/dev/null | grep -o 'inet [0-9.]*' | head -1 | cut -d' ' -f2)

echo "=================================="
echo "  本机浏览器：  http://localhost:$PORT"
[ -n "$IP" ] && echo "  同一 Wi-Fi 下：http://$IP:$PORT"
echo "=================================="
echo "  保持 Termux 在后台，Ctrl+C 停止"
echo

exec python -m http.server "$PORT" --bind 0.0.0.0
