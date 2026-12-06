import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface SshTarget {
  host: string;
  port: number;
  user: string;
  /** OpenSSH 可读取的私钥文本 (OPENSSH / PEM)。调用方负责用完清零 */
  privateKey: Buffer;
}

export interface SshResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** 在远端执行一段 bash 脚本 (经 stdin 传入，不出现在进程参数里) */
export type SshRunner = (target: SshTarget, script: string, opts?: { timeoutMs?: number }) => Promise<SshResult>;

/**
 * 默认实现：调用系统自带的 OpenSSH 客户端 (macOS / Linux / Windows 10+ 均内置)。
 * 私钥只在执行期间写入 0600 临时文件，结束后覆写并删除。
 */
export const systemSshRunner: SshRunner = async (target, script, opts = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noship-ssh-'));
  const keyPath = path.join(dir, 'id');
  const knownHosts = path.join(dir, 'known_hosts');
  fs.writeFileSync(keyPath, target.privateKey, { mode: 0o600 });
  const args = [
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
    'bash -s',
  ];
  try {
    return await new Promise<SshResult>((resolve, reject) => {
      const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`SSH 执行超时 (${Math.round((opts.timeoutMs ?? 600000) / 1000)}s)`));
      }, opts.timeoutMs ?? 600000);
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`无法启动系统 ssh 客户端: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr });
      });
      child.stdin.end(script);
    });
  } finally {
    try {
      const size = fs.statSync(keyPath).size;
      fs.writeFileSync(keyPath, crypto.randomBytes(size));
    } catch {
      /* ignore */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** TCP 建连耗时 (ms)，不可达返回 null。仅用于本机到节点的真实延迟测量 */
export type TcpProber = (host: string, port: number, timeoutMs?: number) => Promise<number | null>;

export const probeTcp: TcpProber = (host, port, timeoutMs = 3000) =>
  new Promise((resolve) => {
    if (!host || !port) {
      resolve(null);
      return;
    }
    const started = process.hrtime.bigint();
    const sock = net.connect({ host, port });
    const done = (v: number | null): void => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => done(null));
    sock.once('error', () => done(null));
    sock.once('connect', () => done(Math.max(1, Math.round(Number(process.hrtime.bigint() - started) / 1e6))));
  });
