# Environment File Option Decorator

Provide a built-in option decorator (@env_file_option) that automatically parses and loads key-value pairs from a .env configuration file into os.environ before option parsing.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_env_file.py`
- `env_file_option(*args, **kwargs)`
- `def env_file_option(*args, **kwargs)`

## Functional Requirements
- Implement env_file_option as a standalone decorator in src/click/forge_env_file.py.
- Parse KEY=VALUE formatted configuration files safely without requiring external third-party libraries, supporting comments (#) and surrounding whitespace stripping.
- Inject loaded key-value pairs into os.environ during the option callback execution.
- Create comprehensive unit tests in tests/test_forge_env_file.py verifying correct file parsing, os.environ injection, and option integration.

## Acceptance Criteria
- Using the @env_file_option decorator successfully adds a --env-file option to the click command line interface.
- Environment variables defined within the specified configuration file are correctly made available in os.environ during command execution.
- Malformed lines or missing files are handled gracefully with appropriate Click exceptions.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement the feature completely within src/click/forge_env_file.py by leveraging click.option and a custom callback that reads the target file, parses lines matching KEY=VALUE, and updates os.environ without modifying any existing click source files.
