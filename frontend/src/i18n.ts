export type AppLang = 'tr' | 'en';

const LANG_STORAGE_KEY = 'negischart_lang';

export function getLang(): AppLang {
  try {
    const raw = window.localStorage.getItem(LANG_STORAGE_KEY);
    if (raw === 'en' || raw === 'tr') {
      return raw;
    }
  } catch {
    // Ignore storage errors
  }
  return 'tr';
}

export function setLang(lang: AppLang): void {
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // Ignore storage errors
  }
}

export function L(tr: string, en: string): string {
  return getLang() === 'en' ? en : tr;
}
