import type { MessageKey } from './i18n.js';

export const THEME_STORAGE_KEY = 'noship-theme';

/** 皮肤清单：顺序即菜单顺序。除 system 外，每个 id 在 styles.css 里都有 [data-theme='<id>'] 原色定义 */
export const THEMES = ['system', 'dark', 'light', 'ginkgo', 'hall', 'leaf', 'epinephrine'] as const;
export type ThemePref = (typeof THEMES)[number];
export type SkinId = Exclude<ThemePref, 'system'>;
export type Tone = 'dark' | 'light';

export const THEME_LABEL_KEYS: Record<ThemePref, MessageKey> = {
  system: 'theme.system',
  dark: 'theme.dark',
  light: 'theme.light',
  ginkgo: 'theme.ginkgo',
  hall: 'theme.hall',
  leaf: 'theme.leaf',
  epinephrine: 'theme.epinephrine',
};

/** 每个皮肤的明暗基调，决定 color-scheme、状态色与终端 ANSI 色板 */
export const THEME_TONES: Record<SkinId, Tone> = {
  dark: 'dark',
  light: 'light',
  ginkgo: 'light',
  hall: 'light',
  leaf: 'light',
  epinephrine: 'dark',
};

/** 读取已保存的皮肤；旧值（system / dark / light）继续有效，未知值回退为跟随系统 */
export function parseTheme(raw: string | null | undefined): ThemePref {
  return (THEMES as readonly string[]).includes(raw ?? '') ? (raw as ThemePref) : 'system';
}

/** 把偏好解析成实际生效的皮肤：跟随系统时按系统明暗选 dark / light */
export function resolveSkin(pref: ThemePref, systemPrefersLight: boolean): SkinId {
  if (pref === 'system') return systemPrefersLight ? 'light' : 'dark';
  return pref;
}
