# Add JsonParamType for parsing JSON command line option values

Implement a new ParamType subclass that decodes JSON strings passed via options or arguments into Python dictionaries or lists.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_json_param.py`
- `JsonParamType(ParamType)`
- `json_type`
- `class JsonParamType(ParamType) — methods: convert(self, value, param=None, ctx=None)`

## Functional Requirements
- Create a JsonParamType class inheriting from click.ParamType.
- Handle JSON decoding errors gracefully by raising click.BadParameter.
- Expose an instance of JsonParamType named json_type.

## Acceptance Criteria
- Valid JSON strings passed to an option with JsonParamType are successfully converted to Python dict or list objects.
- Invalid JSON strings raise a descriptive click.BadParameter exception.
- Unit tests cover successful parsing and error handling using CliRunner.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement JsonParamType in the new module src/click/forge_json_param.py inheriting from click.ParamType. Override convert() to use json.loads() and raise click.BadParameter on json.JSONDecodeError.
