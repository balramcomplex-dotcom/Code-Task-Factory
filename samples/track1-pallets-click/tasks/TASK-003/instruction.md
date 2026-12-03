# Interactive Menu Group

Create an interactive group subclass that presents an interactive terminal menu using arrow keys or number prompts to select subcommands when invoked without arguments.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `hard`

## Public Interface

- **Target file to create/update:** `src/click/forge_menu_group.py`
- `class InteractiveMenuGroup(click.Group)`
- `def select_subcommand(ctx: click.Context, commands: list[str]) -> str`
- `def select_subcommand(ctx: click.Context, commands: t.List[str]) -> str`
- `class InteractiveMenuGroup(click.Group) — methods: __init__(self, *args: t.Any, **kwargs: t.Any), invoke(self, ctx: click.Context), parse_args(self, ctx: click.Context, args: t.List[str])`

## Functional Requirements
- Implement InteractiveMenuGroup subclassing click.Group in src/click/forge_menu_group.py.
- Override the group's invoke or main method to detect when no subcommand is provided and interactive mode should be triggered.
- Use click.prompt or termui utilities to present an interactive list of subcommands to the user.
- Map user selection to the corresponding subcommand and continue execution with supplied arguments.

## Acceptance Criteria
- Invoking the InteractiveMenuGroup without arguments renders an interactive prompt listing available subcommands.
- Selecting a subcommand from the menu successfully executes the chosen subcommand with its expected parameters.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement the feature entirely within src/click/forge_menu_group.py by importing click and subclassing click.Group. Override the invoke method to intercept empty subcommand invocations, present a prompt using click.prompt or termui, and forward execution to the chosen command without modifying any existing click source files.
