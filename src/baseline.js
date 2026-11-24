const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

async function runBaseline(repository) {
  const command = repository.testCommands?.[0];
  const started = Date.now();

  // Never fall back to `npm test` blindly: npm walks UP parent directories and would run an unrelated package.json
  if (!command) {
    return {
      status: 'FAIL',
      command: '(none detected)',
      exitCode: 127,
      stdout: '',
      stderr: `No supported test runner detected for this repository (language: ${repository.language || 'unknown'}). FORGE supports Node.js repositories (package.json) and Python repositories (pytest) at intake.`,
      durationMs: 0,
      environmentDigest: 'n/a'
    };
  }
  if (command.startsWith('npm') && !fs.existsSync(path.join(repository.path, 'package.json'))) {
    return {
      status: 'FAIL', command, exitCode: 254, stdout: '',
      stderr: `package.json not found in ${repository.path}; refusing to run npm (it would resolve a parent project).`,
      durationMs: 0, environmentDigest: 'n/a'
    };
  }

  const [file, ...args] = command.split(' ');
  try {
    const result = await exec(file, args, { cwd: repository.path, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    return { status: 'PASS', command, exitCode: 0, stdout: result.stdout, stderr: result.stderr, durationMs: Date.now() - started, environmentDigest: `${repository.language || 'node'}-local` };
  } catch (error) {
    return { status: 'FAIL', command, exitCode: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout || '', stderr: error.stderr || error.message, durationMs: Date.now() - started, environmentDigest: `${repository.language || 'node'}-local` };
  }
}

module.exports = { runBaseline };
