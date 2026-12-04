#!/usr/bin/env bash
set -uo pipefail
mkdir -p /logs/verifier
cd /workspace
if [ -f "/tests/test_forge_interactive_choice.py" ]; then mkdir -p "/workspace/tests" && cp "/tests/test_forge_interactive_choice.py" "/workspace/tests/test_forge_interactive_choice.py"; fi
# 1. Regression suite: if any existing test fails, reward is strictly 0.0
if ! python -m pytest -x -q --ignore="tests/test_forge_interactive_choice.py"; then
  echo "0.0" > /logs/verifier/reward.txt
  exit 0
fi
# 2. Feature suite: compute 1.0 if all pass, 0.0 on collection/import failure, or fractional share passed
python -m pytest -q --junitxml=/tmp/forge_feature_junit.xml "tests/test_forge_interactive_choice.py" || true
python - <<'PY'
import xml.etree.ElementTree as ET
from pathlib import Path
reward = 0.0
xml_path = Path("/tmp/forge_feature_junit.xml")
if xml_path.exists():
    root = ET.parse(xml_path).getroot()
    suites = list(root.findall("testsuite")) if root.tag == "testsuites" else [root]
    tests = sum(int(s.attrib.get("tests", 0)) for s in suites)
    failures = sum(int(s.attrib.get("failures", 0)) for s in suites)
    errors = sum(int(s.attrib.get("errors", 0)) for s in suites)
    skipped = sum(int(s.attrib.get("skipped", 0)) for s in suites)
    effective = tests - skipped
    if errors > 0 or effective <= 0:
        reward = 0.0
    elif failures == 0:
        reward = 1.0
    else:
        reward = round(max(0.0, (effective - failures) / effective), 4)
Path("/logs/verifier/reward.txt").write_text(f"{reward}\n")
print(f"Harbor verifier reward: {reward}")
PY
