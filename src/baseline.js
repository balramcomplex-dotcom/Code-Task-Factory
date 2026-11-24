const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);

async function runBaseline(repository) {
  const command = repository.testCommands[0] || 'npm test';
  const [file, ...args] = command.split(' ');
  const started = Date.now();
  try {
    const result = await exec(file, args, { cwd: repository.path, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    return { status: 'PASS', command, exitCode: 0, stdout: result.stdout, stderr: result.stderr, durationMs: Date.now() - started, environmentDigest: 'node-v22-local' };
  } catch (error) {
    return { status: 'FAIL', command, exitCode: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout || '', stderr: error.stderr || error.message, durationMs: Date.now() - started, environmentDigest: 'node-v22-local' };
  }
}

module.exports = { runBaseline };
