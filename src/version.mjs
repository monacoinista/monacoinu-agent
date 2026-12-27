import fs from 'node:fs';

const pkg = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
);

export const AGENT_VERSION = String(pkg.version || '2.0.0');
export const MODEL_ID = 'monacoinu-2.0';
export const MODEL_DISPLAY_NAME = 'モナコイヌ 2.0';
