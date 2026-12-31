# 作用：通过 DT_Tools MCP 轮询对局并在存活黑方归零时触发白方胜利；不负责插件构建、MCP 服务端与游戏流程改动。
import argparse
import json
import time
import urllib.error
import urllib.request
from datetime import datetime

IN_GAME_STATES = ("Survive", "Detective", "Trial")
PROTOCOL_VERSION = "2025-06-18"


class McpError(Exception):
    pass


class CommandError(Exception):
    pass


class McpClient:
    def __init__(self, host, port, token, timeout):
        self.url = f"http://{host}:{port}/mcp"
        self.token = token
        self.timeout = timeout
        self._next_id = 0

    def _post(self, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = urllib.request.Request(self.url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return response.status, response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as ex:
            detail = ex.read().decode("utf-8", errors="replace")
            if ex.code == 401:
                raise McpError("鉴权失败（HTTP 401），请检查 --token") from ex
            if ex.code == 503:
                raise McpError("MCP 桥接未启用（HTTP 503），请在游戏内开启 MCP") from ex
            raise McpError(f"HTTP {ex.code}: {detail[:200]}") from ex
        except (urllib.error.URLError, OSError) as ex:
            reason = getattr(ex, "reason", ex)
            raise McpError(f"无法连接 {self.url}: {reason}") from ex

    def _rpc(self, method, params=None, notification=False):
        payload = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        if not notification:
            self._next_id += 1
            payload["id"] = self._next_id
        _, raw = self._post(payload)
        if notification:
            return None
        if not raw.strip():
            raise McpError(f"MCP {method} 返回空响应")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as ex:
            raise McpError(f"MCP {method} 响应不是合法 JSON: {raw[:200]}") from ex
        if isinstance(data, dict) and data.get("error"):
            error = data["error"]
            raise McpError(f"MCP {method} 错误: {error.get('message', error)}")
        return data.get("result") if isinstance(data, dict) else None

    def initialize(self):
        self._rpc(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "auto-white-win", "version": "1.0"},
            },
        )
        self._rpc("notifications/initialized", {}, notification=True)

    def run_command(self, command):
        result = self._rpc(
            "tools/call",
            {"name": "run_command", "arguments": {"command": command}},
        )
        if not isinstance(result, dict):
            raise McpError(f"run_command({command}) 返回结构异常")
        content = result.get("content") or []
        if not content:
            raise McpError(f"run_command({command}) 缺少 content")
        text = content[0].get("text") if isinstance(content[0], dict) else None
        if text is None:
            raise McpError(f"run_command({command}) 缺少文本结果")
        try:
            envelope = json.loads(text)
        except json.JSONDecodeError as ex:
            raise McpError(f"run_command({command}) 信封不是合法 JSON: {text[:200]}") from ex
        if not isinstance(envelope, dict):
            raise McpError(f"run_command({command}) 信封结构异常")
        return envelope


def run_command_ok(client, command):
    envelope = client.run_command(command)
    if not envelope.get("ok"):
        raise CommandError(f"命令 {command} 失败: {envelope.get('error') or 'unknown'}")
    data = envelope.get("data")
    return data if isinstance(data, dict) else {}


class Monitor:
    def __init__(self, client):
        self.client = client
        self.triggered = False

    @staticmethod
    def log(text):
        print(f"[{datetime.now():%H:%M:%S}] {text}", flush=True)

    def poll(self):
        try:
            self._poll()
        except CommandError as ex:
            self.log(str(ex))

    def _poll(self):
        game = run_command_ok(self.client, "game_state")
        state_name = str(game.get("state") or "Unknown")
        trial_state = game.get("trial_state")
        state_desc = state_name if not trial_state else f"{state_name}/{trial_state}"
        is_host = bool(game.get("is_host"))

        if state_name not in IN_GAME_STATES:
            self.triggered = False
            self.log(f"状态={state_desc} 非对局阶段 -> 继续监控")
            return

        if not is_host:
            self.triggered = False
            self.log(f"状态={state_desc} 当前不是房主 -> 无法触发 end_game，跳过")
            return

        alive = run_command_ok(self.client, "list_alive")
        black_alive = int(alive.get("black", 0) or 0)
        white_alive = int(alive.get("white", 0) or 0)
        dark_alive = int(alive.get("dark", 0) or 0)

        if black_alive > 0:
            self.triggered = False
            self.log(
                f"状态={state_desc} 存活黑方={black_alive} 白方={white_alive} 黑幕={dark_alive} -> 继续监控"
            )
            return

        if self.triggered:
            self.log(f"状态={state_desc} 存活黑方=0 -> 本局已触发过，等待结算")
            return

        blacks = run_command_ok(self.client, "list_black").get("black") or []
        if not blacks:
            self.log(f"状态={state_desc} 存活黑方=0 且本局无黑方角色 -> 跳过（阵营可能尚未分配）")
            return

        self.log(f"状态={state_desc} 存活黑方=0（本局黑方名单 {len(blacks)} 人） -> 触发 end_game white")
        end = run_command_ok(self.client, "end_game white")
        self.triggered = True
        self.log(f"已触发白方胜利: {json.dumps(end, ensure_ascii=False)}")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="通过 DT_Tools MCP 监控对局，存活黑方归零时自动触发白方胜利。"
    )
    parser.add_argument("--host", default="127.0.0.1", help="MCP 监听地址（默认 127.0.0.1）")
    parser.add_argument("--port", type=int, default=19452, help="MCP 端口（默认 19452）")
    parser.add_argument("--token", default="", help="MCP 密码；未设置密码时留空")
    parser.add_argument("--interval", type=float, default=20.0, help="轮询间隔秒数（默认 20）")
    parser.add_argument("--timeout", type=float, default=15.0, help="单次 HTTP 超时秒数（默认 15）")
    args = parser.parse_args(argv)
    if args.interval <= 0:
        parser.error("--interval 必须大于 0")
    if args.timeout <= 0:
        parser.error("--timeout 必须大于 0")
    return args


def main(argv=None):
    args = parse_args(argv)
    client = McpClient(args.host, args.port, args.token, args.timeout)
    monitor = Monitor(client)
    print(
        f"DT_Tools 自动白方胜利监控启动: {client.url}, 间隔 {args.interval:g} 秒, Ctrl+C 退出",
        flush=True,
    )
    initialized = False
    try:
        while True:
            started = time.monotonic()
            if not initialized:
                try:
                    client.initialize()
                    initialized = True
                    Monitor.log("MCP 握手成功")
                except McpError as ex:
                    Monitor.log(f"MCP 初始化失败: {ex} -> 下个周期重试")
                    initialized = False
            if initialized:
                try:
                    monitor.poll()
                except McpError as ex:
                    Monitor.log(f"MCP 调用失败: {ex} -> 下个周期重试")
                    initialized = False
            elapsed = time.monotonic() - started
            sleep_for = args.interval - elapsed
            if sleep_for > 0:
                time.sleep(sleep_for)
    except KeyboardInterrupt:
        print("\n已停止监控。", flush=True)
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
