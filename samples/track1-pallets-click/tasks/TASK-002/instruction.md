# Automatic JSON Output Decorator

Add a decorator option that standardizes command results and error handling into JSON format when a standard global flag like --json is passed.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_json_output.py`
- `json_output(f: Callable[..., Any]) -> Callable[..., Any]`
- `def json_output(f: t.Callable[..., t.Any]) -> t.Callable[..., t.Any]`

## Functional Requirements
- Implement a json_output decorator in src/click/forge_json_output.py that adds a --json flag to a Click command.
- Intercept successful command returns and serialize them as valid JSON to stdout when the --json flag is passed.
- Intercept ClickException and UsageError, formatting them as structured JSON objects to stderr with appropriate exit codes when the --json flag is active.
- Ensure non-JSON execution flows normally without altering default behavior when --json is omitted.

## Acceptance Criteria
- Commands decorated with json_output output valid JSON to stdout when --json is specified.
- Exceptions are caught and serialized into standard JSON structures on stderr rather than plain text prints when --json is specified.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Create a standalone decorator in src/click/forge_json_output.py that wraps the underlying command function, adds the --json option via click.option, intercepts return values for JSON serialization, and catches ClickException and UsageError to emit structured JSON error payloads.
