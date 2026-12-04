# Add Spinner terminal UI utility

Implement a terminal progress spinner utility for long-running CLI operations where total steps are unknown.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_spinner.py`
- `class Spinner(text: str = "", file: typing.Optional[typing.IO[str]] = None, interval: float = 0.1)`
- `class Spinner — methods: __init__(self, text: str='', file: typing.Optional[typing.IO[str]]=None, interval: float=0.1), update(self, text: str)`

## Functional Requirements
- Create a Spinner class that acts as a context manager for terminal progress indication.
- Render animated frames to the specified output stream (defaulting to stderr).
- Support updating the spinner message dynamically during execution.

## Acceptance Criteria
- Context manager successfully starts the spinner on entry and stops on exit.
- Output stream receives rendered animation frames during the context block.
- Unit tests verify that the spinner writes expected frames and handles completion correctly.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement entirely within src/click/forge_spinner.py to avoid touching existing Click source files.
