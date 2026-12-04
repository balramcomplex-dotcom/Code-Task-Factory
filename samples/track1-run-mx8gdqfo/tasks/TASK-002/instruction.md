# Add RegexOption validation constraint decorator

Introduce an option decorator or validation callback helper that automatically validates option string values against a regular expression pattern.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `easy`

## Public Interface

- **Target file to create/update:** `src/click/forge_regex_option.py`
- `regex_option(pattern: str, flags: int = 0, message: str | None = None) -> t.Callable`
- `RegexParamType`
- `class RegexParamType(click.ParamType) — methods: __init__(self, pattern: str, flags: int=0, message: str | None=None), convert(self, value: t.Any, param: click.Parameter | None=None, ctx: click.Context | None=None)`
- `def regex_option(pattern: str, flags: int=0, message: str | None=None, **kwargs: t.Any) -> t.Callable[..., t.Any]`

## Functional Requirements
- Implement a custom ParamType or option decorator in the target module that validates input string values against a regular expression pattern.
- Raise a click.BadParameter exception with a descriptive error message when the input value fails to match the regular expression.

## Acceptance Criteria
- Options configured with the regex decorator successfully accept and return inputs matching the pattern.
- Options configured with the regex decorator raise BadParameter when given inputs that do not match the pattern.
- Comprehensive unit tests are implemented in the specified test file using pytest.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Create a new standalone module src/click/forge_regex_option.py containing a ParamType subclass or decorator helper that leverages Python's re module and click's BadParameter exception, ensuring zero modifications to existing click source files.
