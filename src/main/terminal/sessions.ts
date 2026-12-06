import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SshTarget } from '../net/remote.js';

export interface TerminalSize {
  cols: number;
  rows: number;
}

/** 终端进程抽象：默认是系统 ssh，测试里换成假进程 */
export interface TerminalProcess {
  write(data: Buffer): void;
  onData(cb: (chunk: Buffer) => void): void;
  onExit(cb: (code: number) => void): void;
  kill(): void;
}

export type TerminalSpawner = (target: SshTarget, size: TerminalSize) => TerminalProcess;

const HOST_RE = /^[0-9A-Za-z.:_-]{1,253}$/;
const USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

export function clampSize(cols: unknown, rows: unknown): TerminalSize {
  const c = Math.floor(Number(cols));
  const r = Math.floor(Number(rows));
  return {
    cols: Number.isFinite(c) ? Math.min(300, Math.max(20, c)) : 100,
    rows: Number.isFinite(r) ? Math.min(100, Math.max(5, r)) : 30,
  };
}

/**
 * ssh -tt 在本机没有 tty 时也会强制在远端分配 pty，因此不需要本地 pty (macOS 的 script 在管道下不可用)。
 * 窗口大小通过远端 stty 一次性设置。主机与用户名先做白名单校验，避免被当成 ssh 选项。
 */
export function buildTerminalSshArgs(keyPath: string, knownHosts: string, target: Omit<SshTarget, 'privateKey'>, size: TerminalSize): string[] {
  if (!HOST_RE.test(target.host) || target.host.startsWith('-')) throw new Error('节点地址不合法，无法打开终端');
  if (!USER_RE.test(target.user)) throw new Error('节点 SSH 用户名不合法，无法打开终端');
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw new Error('节点 SSH 端口不合法');
  const { cols, rows } = clampSize(size.cols, size.rows);
  return [
    '-tt',
    '-i', keyPath,
    '-p', String(target.port),
    '-o', 'BatchMode=yes',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', `UserKnownHostsFile=${knownHosts}`,
    '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=15',
    '-o', 'LogLevel=ERROR',
    `${target.user}@${target.host}`,
    `stty cols ${cols} rows ${rows} 2>/dev/null; exec "\${SHELL:-/bin/bash}" -l`,
  ];
}

/** 默认实现：系统 ssh。私钥只在会话期间存在于 0600 临时文件，结束后覆写并删除 */
export const spawnSshTerminal: TerminalSpawner = (target, size) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noship-term-'));
  const keyPath = path.join(dir, 'id');
  const cleanup = (): void => {
    try {
      const n = fs.statSync(keyPath).size;
      fs.writeFileSync(keyPath, crypto.randomBytes(n));
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    fs.writeFileSync(keyPath, target.privateKey, { mode: 0o600 });
    const args = buildTerminalSshArgs(keyPath, path.join(dir, 'known_hosts'), target, size);
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, TERM: 'xterm-256color' } });
    const dataCbs: Array<(c: Buffer) => void> = [];
    const exitCbs: Array<(code: number) => void> = [];
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      cleanup();
      for (const cb of exitCbs) cb(code);
    };
    child.stdout.on('data', (d: Buffer) => dataCbs.forEach((cb) => cb(d)));
    // -tt 下远端 stderr 已并入 pty；这里主要是本地 ssh 自身的错误信息
    child.stderr.on('data', (d: Buffer) => dataCbs.forEach((cb) => cb(d)));
    child.on('error', (err) => {
      dataCbs.forEach((cb) => cb(Buffer.from(`\r\n无法启动系统 ssh 客户端: ${err.message}\r\n`)));
      finish(127);
    });
    child.on('close', (code) => finish(code ?? -1));
    child.stdin.on('error', () => undefined);
    return {
      write: (data) => {
        if (!done) child.stdin.write(data);
      },
      onData: (cb) => void dataCbs.push(cb),
      onExit: (cb) => void exitCbs.push(cb),
      kill: () => {
        if (!done) child.kill('SIGHUP');
      },
    };
  } catch (err) {
    cleanup();
    throw err;
  }
};

export type TerminalEvent = { type: 'data'; data: Buffer } | { type: 'exit'; code: number };

interface Session {
  id: string;
  token: string;
  nodeId: string;
  nodeName: string;
  proc: TerminalProcess;
  chunks: Buffer[];
  bytes: number;
  subscribers: Set<(ev: TerminalEvent) => void>;
  exitCode: number | null;
  idleTimer: NodeJS.Timeout | null;
}

export interface TerminalSessionInfo {
  session_id: string;
  node_id: string;
  node_name: string;
}

const REPLAY_LIMIT = 256 * 1024;
const MAX_INPUT = 64 * 1024;

export interface TerminalManagerOptions {
  spawner?: TerminalSpawner;
  maxSessions?: number;
  idleMs?: number;
}

/**
 * 终端会话：每个会话对应一个 ssh 进程。会话令牌是随机的，后续读写必须携带；
 * 输出缓存最近 256KB 以便页面重新附着；空闲超时自动断开。
 */
export class TerminalSessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly spawner: TerminalSpawner;
  private readonly maxSessions: number;
  private readonly idleMs: number;

  constructor(opts: TerminalManagerOptions = {}) {
    this.spawner = opts.spawner ?? spawnSshTerminal;
    this.maxSessions = opts.maxSessions ?? 5;
    this.idleMs = opts.idleMs ?? 15 * 60 * 1000;
  }

  open(target: SshTarget, meta: { nodeId: string; nodeName: string }, size: TerminalSize): { id: string; token: string } {
    if (this.sessions.size >= this.maxSessions) throw new Error(`终端会话已达上限 (${this.maxSessions})，请先关闭不用的会话`);
    const proc = this.spawner(target, clampSize(size.cols, size.rows));
    const s: Session = {
      id: crypto.randomBytes(8).toString('hex'),
      token: crypto.randomBytes(32).toString('base64url'),
      nodeId: meta.nodeId,
      nodeName: meta.nodeName,
      proc,
      chunks: [],
      bytes: 0,
      subscribers: new Set(),
      exitCode: null,
      idleTimer: null,
    };
    proc.onData((chunk) => {
      s.chunks.push(chunk);
      s.bytes += chunk.length;
      while (s.bytes > REPLAY_LIMIT && s.chunks.length > 1) s.bytes -= s.chunks.shift()!.length;
      for (const cb of s.subscribers) cb({ type: 'data', data: chunk });
    });
    proc.onExit((code) => {
      s.exitCode = code;
      if (s.idleTimer) clearTimeout(s.idleTimer);
      for (const cb of s.subscribers) cb({ type: 'exit', code });
      // 保留一小段时间让页面读到退出事件，然后清理
      setTimeout(() => this.sessions.delete(s.id), 30000).unref?.();
    });
    this.sessions.set(s.id, s);
    this.touch(s);
    return { id: s.id, token: s.token };
  }

  private get(id: string, token: string): Session {
    const s = this.sessions.get(id);
    const a = Buffer.from(token || '');
    const b = Buffer.from(s?.token ?? '');
    if (!s || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('终端会话不存在或令牌无效');
    return s;
  }

  private touch(s: Session): void {
    if (s.idleTimer) clearTimeout(s.idleTimer);
    if (s.exitCode !== null) return;
    s.idleTimer = setTimeout(() => {
      for (const cb of s.subscribers) cb({ type: 'data', data: Buffer.from('\r\n[No-Ship] 长时间无操作，终端已断开\r\n') });
      s.proc.kill();
    }, this.idleMs);
    s.idleTimer.unref?.();
  }

  input(id: string, token: string, data: Buffer): void {
    const s = this.get(id, token);
    if (s.exitCode !== null) throw new Error('终端已退出');
    if (data.length > MAX_INPUT) throw new Error('单次输入过大');
    this.touch(s);
    s.proc.write(data);
  }

  /** 订阅输出：先回放缓存，再接实时数据；返回取消订阅函数 */
  subscribe(id: string, token: string, cb: (ev: TerminalEvent) => void): () => void {
    const s = this.get(id, token);
    if (s.chunks.length) cb({ type: 'data', data: Buffer.concat(s.chunks) });
    if (s.exitCode !== null) {
      cb({ type: 'exit', code: s.exitCode });
      return () => undefined;
    }
    s.subscribers.add(cb);
    return () => void s.subscribers.delete(cb);
  }

  close(id: string, token: string): void {
    const s = this.get(id, token);
    s.proc.kill();
  }

  closeForNode(nodeId: string): void {
    for (const s of this.sessions.values()) if (s.nodeId === nodeId) s.proc.kill();
  }

  closeAll(): void {
    for (const s of this.sessions.values()) {
      if (s.idleTimer) clearTimeout(s.idleTimer);
      s.proc.kill();
    }
    this.sessions.clear();
  }

  info(id: string, token: string): TerminalSessionInfo {
    const s = this.get(id, token);
    return { session_id: s.id, node_id: s.nodeId, node_name: s.nodeName };
  }
}
