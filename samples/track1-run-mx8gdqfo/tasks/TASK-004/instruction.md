# Add Environment File Support to Context

Add built-in support for loading default option values from a .env configuration file into the Context or specific command options.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `hard`

## Public Interface

- **Target file to create/update:** `src/click/forge_env_support.py`
- `load_env_file(filepath: str) -> dict[str, str]`
- `EnvContextMixin`
- `def load_env_file(filepath: str) -> dict[str, str]`
- `class EnvContextMixin — methods: __init__(self, *args, env_file=None, **kwargs), lookup_default(self, name)`

## Functional Requirements
- Implement load_env_file to parse standard key-value environment files, ignoring comments and blank lines.
- Introduce EnvContextMixin or equivalent helper class/functions to merge env file values into context defaults without modifying existing core files.
- Ensure explicit command line inputs and higher-precedence sources override values loaded from the environment file.

## Acceptance Criteria
- load_env_file correctly parses key-value pairs from a given file path, handling quotes and whitespace.
- Context integration allows loading default option values from an environment file specified dynamically.
- Tests verify that explicit command-line flags override env file values, and precedence rules are strictly followed.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Create a standalone module src/click/forge_env_support.py containing all parsing logic and context extensions. Write comprehensive unit tests in tests/test_forge_env_support.py.
