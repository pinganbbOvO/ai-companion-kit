#!/usr/bin/env python3
"""macOS 登录后的 QQ 服务守护；仅检查本机进程/API，不调用语言模型。"""
import argparse
import fcntl
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import subprocess
import time
import threading
import urllib.request

QQ = '/Applications/QQ.app/Contents/MacOS/QQ'
LABEL = 'local.steve.ai-companion'
# 连续这么多次（约 10 秒一轮）探不到网关就主动退出，交给 launchd 重新拉起。
# 退出并由 launchd 重启是唯一可靠的自愈方式：进程内的连接状态无法自行清理。
GATEWAY_FAILURE_LIMIT = 30


class Service:
    def __init__(self, config, node, runtime):
        self.config = Path(config).resolve()
        self.entry = self.config.parent / 'src/index.js'
        self.node = node
        self.runtime = Path(runtime)
        self.runtime.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.paused = self.runtime / 'paused'
        self.failures = 0
        self.last_error = ''
        self.last_restart = 0
        self.chat_started = 0
        self.children = []
        self.last_status = None
        self.desktop_helper = self.runtime / 'activate-qq'
        self.desktop_pending = threading.Event()
        bridge = self.runtime / 'desktop-entry.json'
        self.desktop_config = json.loads(bridge.read_text()) if bridge.exists() else None

    def start_desktop_listener(self):
        if not self.desktop_config:
            return None
        service = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                expected = 'Bearer ' + service.desktop_config['token']
                if self.path != '/open-qq' or not hmac.compare_digest(self.headers.get('Authorization', ''), expected):
                    self.send_response(403)
                    self.end_headers()
                    return
                # 请求只表示“打开正常 QQ”，不接收路径、命令或其他任意动作。
                service.desktop_pending.set()
                self.send_response(202)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', self.desktop_config['port']), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server

    def poll_desktop(self):
        if not self.desktop_pending.is_set():
            return
        self.desktop_pending.clear()
        rows = self.processes()
        desktops = [pid for pid, args in rows if args == QQ]
        pid = max(desktops) if desktops else self.launch([QQ], 'desktop.log')
        self.launch([str(self.desktop_helper), str(pid)], 'desktop.log')
        status = self.runtime / 'desktop-status.json'
        status.write_text(json.dumps({'desktopPid': pid,
                                     'phase': 'activating' if desktops else 'opening', 'at': time.time()}))
        status.chmod(0o600)
        print('[DesktopQQ] 已处理用户的 QQ 打开请求', flush=True)

    def status(self, value):
        temp = self.runtime / 'status.tmp'
        payload = {'state': value, 'updatedAt': time.time(), 'pid': os.getpid()}
        if self.failures:
            payload['failures'] = self.failures
        if self.last_error:
            payload['lastError'] = self.last_error
        temp.write_text(json.dumps(payload))
        temp.chmod(0o600)
        temp.replace(self.runtime / 'status.json')
        if value != self.last_status:
            print('[service] ' + value, flush=True)
            self.last_status = value

    def processes(self):
        raw = subprocess.check_output(['/bin/ps', '-axo', 'pid=,args='], text=True, timeout=5)
        rows = []
        for line in raw.splitlines():
            parts = line.strip().split(None, 1)
            if len(parts) == 2:
                rows.append((int(parts[0]), parts[1]))
        return rows

    def chat_pids(self, rows):
        command = f'{self.node} {self.entry} --config {self.config}'
        return [pid for pid, args in rows if args == command]

    def stop_chat(self, rows):
        for pid in self.chat_pids(rows):
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass

    def launch(self, args, log_name):
        with open(self.runtime / log_name, 'ab', buffering=0) as log:
            child = subprocess.Popen(args, cwd=self.config.parent, stdin=subprocess.DEVNULL,
                                     stdout=log, stderr=log, start_new_session=True)
        self.children.append(child)
        return child.pid

    def api(self, cfg, action):
        request = urllib.request.Request(cfg['onebot']['httpUrl'].rstrip('/') + '/' + action,
            data=b'{}', headers={'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + cfg['onebot'].get('accessToken', '')})
        with urllib.request.urlopen(request, timeout=5) as response:
            value = json.load(response)
        if value.get('retcode') != 0:
            raise ValueError('OneBot request failed')
        return value.get('data') or {}

    def step(self):
        self.children = [p for p in self.children if p.poll() is None]
        for name in ['gateway.log', 'companion.log', 'service.log', 'service-error.log']:
            log = self.runtime / name
            if log.exists() and log.stat().st_size > 8 * 1024 * 1024:
                # 保留原 inode，子进程持有的追加日志句柄继续有效。
                with log.open('r+b') as stream:
                    stream.truncate(0)
        cfg = json.loads(self.config.read_text())
        bot_id = str(cfg['botQQ'])
        if not bot_id.isdigit():
            raise ValueError('Invalid bot account')
        rows = self.processes()
        if self.paused.exists():
            self.stop_chat(rows)
            self.status('paused')
            return
        qq = [(pid, args) for pid, args in rows if args == QQ or args.startswith(QQ + ' ')]
        expected = f'{QQ} --no-sandbox -q {bot_id}'
        owned = [pid for pid, args in qq if args == expected]
        # 普通桌面 QQ（主号）不提供 OneBot，不能视作机器人网关。
        # NapCat 的无界面入口可与桌面 QQ 共存；只拉起缺失的指定机器人进程。
        if not owned and not cfg.get('onebotExternal'):
            self.launch([QQ, '--no-sandbox', '-q', bot_id], 'gateway.log')
            self.failures = 0
            self.status('starting-qq')
            return
        try:
            login = self.api(cfg, 'get_login_info')
            status = self.api(cfg, 'get_status')
        except Exception as error:
            self.failures += 1
            self.last_error = f'{type(error).__name__}: {error}'
            self.stop_chat(rows)
            # 只记首轮和每 30 轮，避免日志被刷爆，同时保留可诊断的异常原文。
            if self.failures == 1 or self.failures % 30 == 0:
                print(f'[service] gateway 检查失败 {self.failures} 次：{self.last_error}', flush=True)
            # 只恢复本服务以指定账号启动的 QQ，不关闭其他方式打开的 QQ。
            if owned and self.failures >= 3 and time.time() - self.last_restart >= 120:
                for pid in owned:
                    try:
                        os.kill(pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                self.last_restart = time.time()
                self.failures = 0
                self.status('restarting-unresponsive-gateway')
            elif self.failures >= GATEWAY_FAILURE_LIMIT:
                # onebotExternal（网关在 Docker 里）时 owned 恒为空，上面那条永远不成立。
                # 进程内的重试已经无法恢复，退出让 launchd 用干净状态重来。
                print('[service] 网关连续不可用，退出由 launchd 重启', flush=True)
                raise SystemExit(1)
            else:
                self.status('waiting-for-gateway')
            return
        self.failures = 0
        self.last_error = ''
        if str(login.get('user_id')) != bot_id or status.get('online') is not True:
            self.stop_chat(rows)
            self.status('waiting-for-qq-login')
            return
        pids = self.chat_pids(rows)
        if not pids:
            self.launch([self.node, str(self.entry), '--config', str(self.config)], 'companion.log')
            self.chat_started = time.time()
            self.status('starting-companion')
            return
        if len(pids) > 1:
            self.status('duplicate-companion-processes')
            return
        data_dir = self.config.parent / cfg.get('dataDir', 'data')
        try:
            health = json.loads((data_dir / 'runtime-health.json').read_text())
        except (OSError, ValueError):
            health = {}
        recent = time.time() * 1000 - health.get('updatedAt', 0) < 90000
        if health.get('pid') == pids[0] and recent and health.get('connected') and str(health.get('selfId')) == bot_id:
            self.status('healthy')
        elif time.time() - self.chat_started > 90:
            self.stop_chat(rows)
            self.chat_started = time.time()
            self.status('recovering-companion-connection')
        else:
            self.status('waiting-for-companion-connection')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--node', required=True)
    parser.add_argument('--runtime', required=True)
    parser.add_argument('--action', choices=['run', 'pause', 'resume', 'status'], default='run')
    args = parser.parse_args()
    os.umask(0o077)
    service = Service(args.config, args.node, args.runtime)
    domain = f'gui/{os.getuid()}/{LABEL}'
    if args.action == 'pause':
        service.paused.touch(mode=0o600)
        service.stop_chat(service.processes())
        print('自动回复已暂停，QQ 网关保持运行；开机也保留暂停状态。')
        return
    if args.action == 'resume':
        service.paused.unlink(missing_ok=True)
        agent = Path.home() / 'Library/LaunchAgents' / (LABEL + '.plist')
        loaded = subprocess.run(['/bin/launchctl', 'print', domain], capture_output=True).returncode == 0
        if not loaded:
            subprocess.run(['/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', str(agent)], check=True)
        else:
            subprocess.run(['/bin/launchctl', 'kickstart', domain], capture_output=True)
        print('自启动服务已启用；通常 30 秒内确认 QQ 登录并恢复聊天。')
        return
    if args.action == 'status':
        file = service.runtime / 'status.json'
        if not file.exists():
            print('尚无运行状态。')
            return
        state = json.loads(file.read_text())
        labels = {'healthy': '运行正常，QQ 已连接', 'paused': '已手动暂停',
            'starting-qq': '正在启动 QQ', 'starting-companion': '正在启动聊天程序',
            'waiting-for-gateway': '正在等待 QQ 网关', 'waiting-for-qq-login': '需要在 QQ 完成登录',
            'waiting-for-companion-connection': '正在等待聊天连接',
            'recovering-companion-connection': '正在恢复聊天连接',
            'restarting-unresponsive-gateway': '正在恢复 QQ 网关'}
        print('状态：' + labels.get(state['state'], state['state']))
        print('上次检查：' + time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(state['updatedAt'])))
        print('手动暂停：' + ('是' if service.paused.exists() else '否'))
        return
    with open(service.runtime / 'supervisor.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        next_check = 0
        desktop_server = service.start_desktop_listener()
        while True:
            try:
                service.poll_desktop()
                if time.monotonic() >= next_check:
                    service.step()
                    next_check = time.monotonic() + 10
            except Exception as error:
                service.status('check-failed-' + type(error).__name__)
            time.sleep(0.5)


if __name__ == '__main__':
    main()
