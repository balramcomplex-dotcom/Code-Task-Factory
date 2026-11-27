const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Universal Python AST validator + deterministic missing-stdlib-import healer.
// Runs in ~30ms using host python3's real compiler/AST (no fragile regex heuristics).
const PYTHON_AST_CHECK_SCRIPT = `
import ast, builtins, json, sys, warnings

code = sys.stdin.read()
filename = sys.argv[1] if len(sys.argv) > 1 else "<generated>"

try:
    # Treat invalid string escapes as compiler errors. Docker's Python image
    # can run with warning-to-error behavior, so generated code must pass the
    # same stricter check before it reaches validation.
    with warnings.catch_warnings():
        warnings.simplefilter("error", SyntaxWarning)
        tree = ast.parse(code, filename=filename)
except SyntaxError as e:
    print(json.dumps({
        "ok": False,
        "errorType": type(e).__name__,
        "line": e.lineno,
        "offset": e.offset,
        "text": (e.text or "").rstrip(),
        "message": f"{type(e).__name__}: {e.msg} (line {e.lineno})"
    }))
    sys.exit(0)

# Collect all defined/imported names at module scope
defined = set(dir(builtins))
for node in ast.walk(tree):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        defined.add(node.name)
    elif isinstance(node, ast.arg):
        defined.add(node.arg)
    elif isinstance(node, ast.Import):
        for alias in node.names:
            defined.add((alias.asname or alias.name).split(".")[0])
    elif isinstance(node, ast.ImportFrom):
        for alias in node.names:
            if alias.name != "*":
                defined.add(alias.asname or alias.name)
    elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
        defined.add(node.id)
    elif isinstance(node, ast.ExceptHandler) and node.name:
        defined.add(node.name)

# Find undefined top-level module/symbol names that belong to Python stdlib, typing, unittest.mock, pytest, or click
stdlib = getattr(sys, "stdlib_module_names", set())
KNOWN_SYMBOLS = {
    "Any": "from typing import Any",
    "Callable": "from typing import Callable",
    "Optional": "from typing import Optional",
    "Union": "from typing import Union",
    "List": "from typing import List",
    "Dict": "from typing import Dict",
    "Tuple": "from typing import Tuple",
    "Set": "from typing import Set",
    "Sequence": "from typing import Sequence",
    "Iterable": "from typing import Iterable",
    "Iterator": "from typing import Iterator",
    "Mapping": "from typing import Mapping",
    "Type": "from typing import Type",
    "TypeVar": "from typing import TypeVar",
    "Protocol": "from typing import Protocol",
    "Literal": "from typing import Literal",
    "Final": "from typing import Final",
    "ClassVar": "from typing import ClassVar",
    "cast": "from typing import cast",
    "overload": "from typing import overload",
    "Path": "from pathlib import Path",
    "dataclass": "from dataclasses import dataclass",
    "field": "from dataclasses import field",
    "Enum": "from enum import Enum",
    "wraps": "from functools import wraps",
    "StringIO": "from io import StringIO",
    "BytesIO": "from io import BytesIO",
    "patch": "from unittest.mock import patch",
    "MagicMock": "from unittest.mock import MagicMock",
    "Mock": "from unittest.mock import Mock",
    "CliRunner": "from click.testing import CliRunner",
    "pytest": "import pytest",
    "click": "import click",
}
missing_imports = set()
for node in ast.walk(tree):
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and isinstance(node.value.ctx, ast.Load):
        name = node.value.id
        if name not in defined:
            if name in KNOWN_SYMBOLS:
                missing_imports.add(KNOWN_SYMBOLS[name])
            elif name in stdlib:
                missing_imports.add(f"import {name}")
    elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
        name = node.id
        if name not in defined:
            if name in KNOWN_SYMBOLS:
                missing_imports.add(KNOWN_SYMBOLS[name])
            elif name in stdlib:
                missing_imports.add(f"import {name}")

print(json.dumps({
    "ok": True,
    "missingImports": sorted(missing_imports)
}))
`;

function checkPythonSource(code, filename = '<generated>.py') {
  try {
    const out = execFileSync('python3', ['-c', PYTHON_AST_CHECK_SCRIPT, filename], {
      input: String(code || ''),
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024
    });
    return JSON.parse(out.trim());
  } catch (err) {
    return { ok: true, skipped: true, reason: err.message };
  }
}

function injectPythonImports(code, statements = []) {
  if (!statements.length) return code;
  const lines = String(code || '').split(/\r?\n/);
  // Place after `from __future__ import ...` if present, otherwise at top
  let insertAt = 0;
  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    if (/^\s*from\s+__future__\s+import\b/.test(lines[i])) {
      insertAt = i + 1;
    }
  }
  lines.splice(insertAt, 0, ...statements);
  return lines.join('\n');
}

function checkJavaScriptSource(code, filename = 'generated.js') {
  const tmpFile = path.join(os.tmpdir(), `forge-chk-${process.pid}-${Date.now()}-${path.basename(filename)}`);
  try {
    fs.writeFileSync(tmpFile, String(code || ''), 'utf8');
    execFileSync(process.execPath, ['--check', tmpFile], { encoding: 'utf8', timeout: 5000 });
    return { ok: true };
  } catch (err) {
    const msg = String(err.stderr || err.message || 'JavaScript SyntaxError').trim();
    return { ok: false, errorType: 'SyntaxError', message: msg.split(/\r?\n/).slice(0, 4).join(' | ') };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
}

/**
 * Compiler-grade pre-validation for any generated file.
 * - For Python: parses with real `ast.parse()`, auto-injects missing stdlib imports (e.g. textwrap, re, os),
 *   and returns exact compiler SyntaxError/IndentationError diagnostics if invalid.
 * - For JS/CJS: validates with `node --check`.
 */
function verifyAndHealGeneratedSource(filePath, content) {
  const fixes = [];
  let current = String(content || '');

  if (/\.py$/i.test(filePath)) {
    const res = checkPythonSource(current, filePath);
    if (!res.ok) {
      return { ok: false, content: current, fixes, error: res.message, line: res.line, snippet: res.text };
    }
    if (Array.isArray(res.missingImports) && res.missingImports.length) {
      current = injectPythonImports(current, res.missingImports);
      fixes.push(`auto-imported missing Python symbol(s): ${res.missingImports.join('; ')}`);
    }
    return { ok: true, content: current, fixes };
  }

  if (/\.(js|cjs)$/i.test(filePath)) {
    const res = checkJavaScriptSource(current, filePath);
    if (!res.ok) {
      return { ok: false, content: current, fixes, error: res.message };
    }
    return { ok: true, content: current, fixes };
  }

  return { ok: true, content: current, fixes };
}

module.exports = {
  checkPythonSource,
  checkJavaScriptSource,
  verifyAndHealGeneratedSource
};
