# Add JSON Output Formatter and Serialization Support

Introduce a built-in JSON help and error formatter option or helper class to allow Click applications to easily serialize command output or error messages into structured JSON format.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_json_formatter.py`
- `JsonHelpFormatter(formatter: HelpFormatter = None)`
- `format_error_as_json(error: Exception) -> str`
- `json_output_option(f)`
- `class JsonHelpFormatter — methods: __init__(self, formatter: click.HelpFormatter | None=None), write_usage(self, prog: str, args: str='', prefix: str | None=None), write_heading(self, heading: str), write_text(self, text: str), write_dl(self, rows: t.Sequence[tuple[str, str]], col_max: int=30, col_spacing: int=2), getvalue(self)`
- `def format_error_as_json(error: Exception) -> str`
- `def json_output_option(f: t.Callable[..., t.Any]) -> t.Callable[..., t.Any]`

## Functional Requirements
- Create a JsonHelpFormatter class in targetModule to format command metadata and help into structured JSON.
- Implement format_error_as_json to serialize Click usage errors and exceptions into standard JSON containing error code, message, and details.
- Provide a json_output_option decorator to enable machine-readable JSON output handling in commands.

## Acceptance Criteria
- Passing the JSON flag or using json_output_option formats errors as valid JSON objects with error code, message, and parameter details.
- Unit tests verify correct JSON formatting for missing parameters and usage errors.
- Tests pass successfully using pytest and CliRunner.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement the feature completely within src/click/forge_json_formatter.py without modifying existing click source files to ensure regression safety.
