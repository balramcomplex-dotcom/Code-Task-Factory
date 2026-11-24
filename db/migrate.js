const fs = require('node:fs');
const path = require('node:path');
const { query, close } = require('../src/db');

async function main() {
  const root = path.join(__dirname);
  await query(fs.readFileSync(path.join(root, 'schema.sql'), 'utf8'));
  await query(fs.readFileSync(path.join(root, 'seed.sql'), 'utf8'));
  console.log('FORGE database schema and seed applied');
}

main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(close);
