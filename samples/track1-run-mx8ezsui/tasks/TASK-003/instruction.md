# Add Interactive Menu Prompt Type for Choices

Create a new interactive menu selection parameter type or modifier that renders an arrow-key navigable list in the terminal for Choice parameters.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `hard`

## Public Interface

- **Target file to create/update:** `src/click/forge_interactive_choice.py`
- `InteractiveChoice(Choice)`
- `class InteractiveChoice(Choice) — methods: __init__(self, choices: t.Sequence[str], case_sensitive: bool=True), convert(self, value: t.Any, param: t.Any | None, ctx: t.Any | None)`

## Functional Requirements
- Create an InteractiveChoice class inheriting from click.ParamType or wrapping Choice behavior for arrow-key terminal navigation.
- Support terminal input handling using click.termui primitives to capture up/down arrows and enter keys.
- Fallback gracefully to standard choice prompting if the stream is non-interactive.

## Acceptance Criteria
- InteractiveChoice correctly renders choices and captures navigation keystrokes in interactive mode.
- Non-interactive environments automatically fall back to standard text prompts.
- Comprehensive unit tests validate both interactive simulation and fallback mechanisms using CliRunner.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement entirely within src/click/forge_interactive_choice.py without modifying existing click files to maintain regression safety.
