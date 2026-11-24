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
      stderr: `No supported test runner detected for this repository (language: ${repository.language || 'unknown'}). FORGE supports Node.js, Python, and CMake/Meson repositories at intake.`,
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

  const steps = command.split(/\s*&&\s*/).map(step => step.trim()).filter(Boolean);
  let stdout = '';
  let stderr = '';
  try {
    for (const step of steps) {
      const [file, ...args] = step.split(/\s+/);
      const result = await exec(file, args, { cwd: repository.path, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
      stdout += result.stdout || '';
      stderr += result.stderr || '';
    }
    return { status: 'PASS', command, exitCode: 0, stdout, stderr, durationMs: Date.now() - started, environmentDigest: `${repository.language || 'node'}-local` };
  } catch (error) {
    return { status: 'FAIL', command, exitCode: typeof error.code === 'number' ? error.code : 1, stdout: `${stdout}${error.stdout || ''}`, stderr: `${stderr}${error.stderr || error.message}`, durationMs: Date.now() - started, environmentDigest: `${repository.language || 'node'}-local` };
  }
}

module.exports = { runBaseline };
