const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const ARTIFACT_ROOT = path.join(ROOT, 'data', 'artifacts');
const PACKAGE_ROOT = path.join(ROOT, 'data', 'packages');
fs.mkdirSync(ARTIFACT_ROOT, { recursive: true });
fs.mkdirSync(PACKAGE_ROOT, { recursive: true });

function checksum(contents) { return `sha256:${crypto.createHash('sha256').update(contents).digest('hex')}`; }
function write(file, contents) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents); return { path: file, checksum: checksum(contents) }; }

function addedFilePatch(fileName, contents) {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return [`--- /dev/null`, `+++ b/${fileName}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => `+${line}`), ''].join('\n');
}

function buildTaskArtifacts(run, task) {
  const dir = path.join(ARTIFACT_ROOT, run.id, task.id.toLowerCase());
  const instruction = { taskId: task.id, title: task.title, family: task.family, difficulty: task.difficulty, requirements: task.requirements || [task.summary], acceptanceCriteria: task.checks, sourceCommit: run.repository.sourceCommit };
  const solutionPath = path.join(ROOT, task.solutionPath);
  const testPath = path.join(ROOT, task.testPath);
  const solution = fs.readFileSync(solutionPath, 'utf8');
  const tests = fs.readFileSync(testPath, 'utf8');
  const files = [
    { kind: 'task-specification', name: 'task.json', contents: JSON.stringify(instruction, null, 2) },
    { kind: 'reference-solution', name: 'reference-solution.js', contents: solution },
    { kind: 'reference-patch', name: 'reference.patch', contents: addedFilePatch(task.solutionPath, solution) },
    { kind: 'test-suite', name: 'tests.js', contents: tests }
  ];
  return files.map(file => { const result = write(path.join(dir, file.name), file.contents); return { taskId: task.id, kind: file.kind, path: result.path, checksum: result.checksum }; });
}

function buildPackage(run, tasks) {
  const packageDir = path.join(PACKAGE_ROOT, run.id); fs.mkdirSync(packageDir, { recursive: true });
  const taskPackages = tasks.map(task => {
    const taskDir = path.join(packageDir, 'tasks', task.id);
    fs.mkdirSync(taskDir, { recursive: true });
    const files = (task.artifacts || []).filter(artifact => fs.existsSync(artifact.path)).map(artifact => {
      const target = path.join(taskDir, path.basename(artifact.path));
      fs.copyFileSync(artifact.path, target);
      return { kind: artifact.kind, path: target, checksum: checksum(fs.readFileSync(target)) };
    });
    const taskManifest = write(path.join(taskDir, 'manifest.json'), JSON.stringify({ schemaVersion: 'harbor.task/v1', taskId: task.id, sourceCommit: run.repository.sourceCommit, files }, null, 2));
    return { taskId: task.id, packagePath: taskDir, manifest: taskManifest, files };
  });
  const manifest = { format: 'harbor', runId: run.id, sourceCommit: run.repository.sourceCommit, validationProfile: run.validationProfile, tasks: tasks.map(task => ({ taskId: task.id, title: task.title, difficulty: task.difficulty, status: task.status, packagePath: `tasks/${task.id}`, manifestChecksum: taskPackages.find(item => item.taskId === task.id)?.manifest.checksum })) };
  const manifestFile = write(path.join(packageDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const evidence = write(path.join(packageDir, 'validation-evidence.json'), JSON.stringify(tasks.map(task => ({ taskId: task.id, validation: task.validation })), null, 2));
  return { format: 'harbor', path: packageDir, manifest: manifestFile, evidence, taskPackages, checksum: checksum(JSON.stringify(manifest)) };
}

module.exports = { buildTaskArtifacts, buildPackage };
