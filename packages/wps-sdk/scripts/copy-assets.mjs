import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
fs.mkdirSync(path.join(pkg, 'dist/generated'), { recursive: true });
fs.copyFileSync(path.join(pkg, 'src/generated/openapi.json'), path.join(pkg, 'dist/generated/openapi.json'));
