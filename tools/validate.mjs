#!/usr/bin/env node
// 校验 scripts.json 与 scripts/ 目录：文件是否存在、@name/@version/@description 是否齐全、slug 是否唯一。
// 用法：node tools/validate.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'scripts.json'), 'utf8'));

const errors = [];
const slugs = new Set();
const gfIds = new Set();

function readMeta(code) {
  const head = code.slice(0, 20000);
  const grab = (key) => {
    const m = head.match(new RegExp('^//\\s*@' + key + '\\s+(.+?)\\s*$', 'm'));
    return m ? m[1].trim() : null;
  };
  return { name: grab('name'), version: grab('version'), description: grab('description') };
}

if (!Array.isArray(manifest.scripts) || manifest.scripts.length === 0) {
  errors.push('scripts.json: "scripts" 为空');
}

for (const s of manifest.scripts || []) {
  const tag = s.slug || '(缺少 slug)';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s.slug || '')) errors.push(`${tag}: slug 只能用小写英文、数字和连字符`);
  if (slugs.has(s.slug)) errors.push(`${tag}: slug 重复`);
  slugs.add(s.slug);
  if (gfIds.has(s.greasyforkId)) errors.push(`${tag}: greasyforkId 重复 (${s.greasyforkId})`);
  gfIds.add(s.greasyforkId);

  const expectedScript = `scripts/${s.slug}/${s.slug}.user.js`;
  if (s.script !== expectedScript) errors.push(`${tag}: script 应为 ${expectedScript}`);
  if (!s.readme) errors.push(`${tag}: 缺少 readme 字段`);

  const scriptPath = path.join(root, s.script || expectedScript);
  if (!fs.existsSync(scriptPath)) {
    errors.push(`${tag}: 找不到脚本文件 ${s.script}`);
  } else {
    const code = fs.readFileSync(scriptPath, 'utf8');
    const meta = readMeta(code);
    if (!meta.name) errors.push(`${tag}: 脚本头缺少 @name`);
    if (!meta.version) errors.push(`${tag}: 脚本头缺少 @version`);
    if (!meta.description) console.log('WARN  ' + tag + ': 脚本头没有 @description（GreasyFork 会沿用已有描述）');
    if (meta.name && s.name && meta.name !== s.name) errors.push(`${tag}: @name "${meta.name}" 与 scripts.json 的 name "${s.name}" 不一致`);
    console.log(`OK  ${s.slug}  ${meta.name} v${meta.version}`);
  }

  const readmePath = path.join(root, s.readme || `scripts/${s.slug}/README.md`);
  if (!fs.existsSync(readmePath)) errors.push(`${tag}: 找不到说明文件 ${s.readme}`);
}

// scripts/ 下的目录都应该在 scripts.json 里登记过
const scriptsDir = path.join(root, 'scripts');
if (fs.existsSync(scriptsDir)) {
  for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && !slugs.has(entry.name)) errors.push(`scripts/${entry.name}: 目录没有在 scripts.json 里登记`);
  }
}

if (errors.length) {
  console.error('\n校验失败：');
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}
console.log(`\n全部通过：${manifest.scripts.length} 个脚本`);
