# Add Command Execution Hooks (Before/After Call)

Implement extensible lifecycle hooks on Command and Group classes to allow running setup and teardown logic automatically before and after command execution.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_hooks.py`
- `class HookCommand(Command)`
- `class HookGroup(Group)`
- `class HookCommand(Command) — methods: __init__(self, *args: t.Any, **kwargs: t.Any), invoke(self, ctx: Context)`
- `class HookGroup(Group) — methods: __init__(self, *args: t.Any, **kwargs: t.Any), invoke(self, ctx: Context)`

## Functional Requirements
- Implement HookCommand and HookGroup subclasses that support before_invoke and after_invoke callback registration.
- Ensure before_invoke callbacks are executed with (ctx,) signature right before the command callback runs.
- Ensure after_invoke callbacks are executed with (ctx,) signature even if the command callback raises an exception.
- Ensure exceptions raised inside hooks are properly propagated.

## Acceptance Criteria
- Registered before_invoke hooks run prior to the main command callback in HookCommand.
- Registered after_invoke hooks run after the main command callback, guaranteeing execution even on failure.
- Tests verify correct execution order across nested HookGroup and HookCommand instances.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement HookCommand and HookGroup in src/click/forge_hooks.py by overriding invoke to wrap the execution with before_invoke and after_invoke callback handling without modifying existing core files.
