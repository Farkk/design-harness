import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const templates = fileURLToPath(new URL('./templates/', import.meta.url));

function getDefaultMode(folder, requested) {
  const passport = join(folder, 'project.md');
  if (existsSync(passport)) {
    const text = readFileSync(passport, 'utf8');
    const match = text.match(/^Основной режим — (HTML|Figma)[ \t]*$/mi);
    if (match) return match[1].toLowerCase();
  }
  if (existsSync(join(folder, 'handoff.md')) || existsSync(join(folder, 'design/index.html'))) {
    return 'html';
  }
  if (existsSync(join(folder, 'figma/handoff.md'))) return 'figma';
  return requested ?? 'html';
}

function openProject(folder, requested) {
  const defaultMode = getDefaultMode(folder, requested);
  const mode = requested ?? defaultMode;
  const journal = mode === 'html' ? 'handoff.md' : 'figma/handoff.md';
  const files = ['project.md', 'decisions.md', 'lessons.md', journal];
  const created = [];

  for (const file of files) {
    const target = join(folder, file);
    const template = readFileSync(join(templates, file), 'utf8');
    const content = template.replace('{{mode}}', defaultMode === 'html' ? 'HTML' : 'Figma');
    mkdirSync(dirname(target), { recursive: true });
    try {
      writeFileSync(target, content, { flag: 'wx' });
      created.push(file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (mode === 'figma') {
    for (const name of readdirSync(join(folder, 'figma'))) {
      if (/^[\w-]+\.(references|preferences)\.json$/.test(name)) files.push('figma/' + name);
    }
  }
  return { folder, mode, defaultMode, journal, files, created };
}

const [path, requested, ...extra] = process.argv.slice(2);
if (!path?.trim() || extra.length || (requested !== undefined && !['html', 'figma'].includes(requested))) {
  console.error('Укажи папку проекта и при необходимости режим html или figma.');
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(openProject(resolve(path), requested), null, 2));
}
