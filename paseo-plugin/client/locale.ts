import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";

export const titles = defineTranslations({
  resources: {
    en: { settings: "cli-remote · Connection settings", dashboard: "cli-remote · Dashboard", agent: "cli-remote · Session connection" },
    zh: { settings: "cli-remote · 连接设置", dashboard: "cli-remote · 控制面板", agent: "cli-remote · 会话连接" },
  },
});

export function useWords() {
  const { locale } = useTranslation(titles);
  return (en: string, zh: string) => /^zh/i.test(locale) ? zh : en;
}
