import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface AppPaths {
  /** 网页端静态资源目录（index.html / app.js / styles.css ...） */
  rendererDir: string;
  /** 金库与数据目录 */
  dataDir: string;
  /** 是否运行在 macOS .app 包内（可执行文件位于 .app/Contents/MacOS/ 下） */
  insideAppBundle: boolean;
}

/**
 * 是否运行在 bun build --compile 产出的独立二进制里。
 * 此时 process.execPath 是二进制真实路径，而 import.meta.url / argv[1] 指向 bun 的虚拟文件系统：
 * macOS / Linux 是 /$bunfs/root/...，Windows 是 B:\~BUN\root\...
 * （注意：虚拟路径下的 fs.existsSync 也返回 true，不能用"目录不存在"来判断。）
 * 首选 Bun.isStandaloneExecutable；老版本 bun 没有这个标记时按虚拟路径特征兜底。
 */
export function isStandaloneExecutable(
  argv: readonly string[] = process.argv,
  versions: { bun?: string } = process.versions,
  bunGlobal: { isStandaloneExecutable?: boolean } | null = (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun
): boolean {
  if (!versions.bun) return false;
  // 传 null 表示"没有 Bun 全局对象可读"，用于验证虚拟路径兜底逻辑
  if (bunGlobal && typeof bunGlobal.isStandaloneExecutable === 'boolean') return bunGlobal.isStandaloneExecutable;
  const entry = String(argv[1] ?? '');
  return entry.includes('$bunfs') || /[\\/]~BUN[\\/]/i.test(entry);
}

/**
 * 解析运行期路径。兼容三种形态：
 * 1. 开发 / 普通 Node、bun run：按源码布局（moduleDir 在磁盘上）推导。
 * 2. bun build --compile 出的独立二进制：改按真实可执行文件位置推导——
 *    .app 包内取 Resources 里的载荷；其余先找可执行文件旁边的 renderer/（便携布局），再找上一级（仓库 dist 布局）。
 * 3. macOS .app 包内：数据目录固定放 Application Support/No-Ship。
 */
export function resolveAppPaths(opts: {
  /** 真实可执行文件路径（process.execPath） */
  execPath: string;
  /** import.meta.url 所在目录 */
  moduleDir: string;
  /** isStandaloneExecutable() 的结果 */
  standalone: boolean;
  homedir?: string;
  env?: { NOSHIP_DATA_DIR?: string; NOSHIP_RENDERER_DIR?: string };
}): AppPaths {
  const homedir = opts.homedir ?? os.homedir();
  const env = opts.env ?? process.env;
  const execDir = path.dirname(opts.execPath);
  const insideAppBundle = opts.execPath.includes('.app/Contents/MacOS/');

  let rendererDir: string;
  if (env.NOSHIP_RENDERER_DIR) {
    rendererDir = env.NOSHIP_RENDERER_DIR;
  } else if (opts.standalone) {
    if (insideAppBundle) {
      rendererDir = path.resolve(execDir, '../Resources/app/renderer');
    } else {
      // 先找可执行文件旁边的 renderer/（便携布局），再找其上一级（仓库 dist 布局：dist/bin/noship + dist/renderer）
      rendererDir =
        (fs.existsSync(path.resolve(execDir, 'renderer')) && path.resolve(execDir, 'renderer')) ||
        path.resolve(execDir, '../renderer');
    }
  } else {
    rendererDir = path.resolve(opts.moduleDir, '../renderer');
  }

  let dataDir: string;
  if (env.NOSHIP_DATA_DIR) {
    dataDir = env.NOSHIP_DATA_DIR;
  } else if (insideAppBundle) {
    dataDir = path.join(homedir, 'Library', 'Application Support', 'No-Ship');
  } else if (opts.standalone) {
    dataDir = path.resolve(execDir, '.noship-chamber');
  } else {
    dataDir = path.resolve(opts.moduleDir, '../../.noship-chamber');
  }

  return { rendererDir, dataDir, insideAppBundle };
}
