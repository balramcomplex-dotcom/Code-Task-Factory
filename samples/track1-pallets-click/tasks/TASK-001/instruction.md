# Fuzzy Choice Parameter Type

Introduce a FuzzyChoice parameter type extending Choice that supports approximate/fuzzy matching using standard library utilities when a user provides a slightly misspelled option value.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_fuzzy_choice.py`
- `class FuzzyChoice(Choice)`
- `class FuzzyChoice(Choice) — methods: __init__(self, choices: t.Sequence[str] | t.Iterable[str], case_sensitive: bool=True, cutoff: float=0.6), convert(self, value: t.Any, param: Parameter | None, ctx: Context | None)`

## Functional Requirements
- Implement FuzzyChoice in src/click/forge_fuzzy_choice.py inheriting from click.Choice.
- Accept an optional cutoff threshold parameter in __init__ for similarity matching using standard library utilities like difflib.
- Automatically match and return the closest valid choice if a mistyped input exceeds the specified cutoff threshold.
- Include helpful suggestions or close matches in error messages when validation or conversion fails completely.

## Acceptance Criteria
- Passing a slightly mistyped choice correctly matches and returns the intended valid choice when within the cutoff threshold.
- Standard Choice behavior, including case-sensitivity flags, is fully preserved when exact or normal matches are provided.
- When a value cannot be matched, the raised BadParameter error message lists available options and suggestions.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement the FuzzyChoice class entirely within the new standalone module src/click/forge_fuzzy_choice.py. Import Choice from click and utilize Python's standard library difflib module to perform fuzzy matching, ensuring zero modifications to existing repository source files.
