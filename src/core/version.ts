// Версія сервісу, напр. 1.0.13+b836dc9: номер ведеться автоматично - deploy.sh рахує його з git (MAJOR.MINOR з
// package.json, PATCH = кількість комітів), додає хеш коміту (і -dirty, якщо деплоїли незакомічені зміни) та час
// збірки і пише в src/build-info.json (не в git). Без цього файлу (локальний запуск, тести) - номер з package.json.
import { readFileSync } from 'node:fs';

type BuildInfo = { version: string; commit: string; dirty: boolean; builtAt: string };

const readJson = (relativePath: string): unknown =>
  JSON.parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8'));

const isBuildInfo = (value: unknown): value is BuildInfo => {
  const info = value as Partial<BuildInfo> | null;
  const textFields = [info?.version, info?.commit, info?.builtAt];
  return textFields.every((field) => typeof field === 'string') && typeof info?.dirty === 'boolean';
};

const readBuildInfo = (): BuildInfo | null => {
  try {
    const info = readJson('../build-info.json');
    return isBuildInfo(info) ? info : null;
  } catch {
    return null;
  }
};

const packageVersion = (readJson('../../package.json') as { version: string }).version;
const buildInfo = readBuildInfo();
const buildVersion = buildInfo ? `${buildInfo.version}+${buildInfo.commit}${buildInfo.dirty ? '-dirty' : ''}` : null;

export const appVersion = {
  version: buildVersion ?? packageVersion,
  commit: buildInfo?.commit ?? null,
  builtAt: buildInfo?.builtAt ?? null,
};
