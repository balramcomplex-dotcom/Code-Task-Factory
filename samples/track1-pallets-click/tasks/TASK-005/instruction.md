# Enhanced Progress Bar with Speed and ETA Formatting

Extend the progressbar utility to support automatic calculation and display of transfer speed, throughput, and estimated time of arrival (ETA).

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `medium`

## Public Interface

- **Target file to create/update:** `src/click/forge_progressbar_eta.py`
- `class ForgeProgressBar(ProgressBar): def __init__(self, iterable=None, length=None, fill="#", empty_char="-", bar_template="%(bar)s | %(info)s", show_eta=True, show_percent=True, show_pos=False, item_show_func=None): ...`
- `def forge_progressbar(iterable=None, length=None, **kwargs): ...`
- `class ForgeProgressBar(ProgressBar) — methods: __init__(self, iterable: t.Optional[t.Iterable]=None, length: t.Optional[int]=None, fill: str='#', empty_char: str='-', bar_template: str='%(bar)s | %(info)s', show_eta: bool=True, show_percent: t.Optional[bool]=True, show_pos: bool=False, item_show_func: t.Optional[t.Callable[[t.Any], t.Optional[str]]]=None, show_speed: bool=True, **kwargs: t.Any), format_speed(self), format_eta(self), format_progress_line(self)`
- `def forge_progressbar(iterable: t.Optional[t.Iterable]=None, length: t.Optional[int]=None, **kwargs: t.Any) -> ForgeProgressBar`

## Functional Requirements
- Create a new module src/click/forge_progressbar_eta.py containing a ForgeProgressBar class and forge_progressbar helper function.
- ForgeProgressBar must extend or wrap click.termui.ProgressBar to track elapsed time, compute item or byte transfer speed, and format estimated time of arrival (ETA).
- Support customizable format strings or parameters showing speed (e.g., items/sec or MB/sec) and remaining ETA.
- Ensure complete backward compatibility with standard progress bar usage.

## Acceptance Criteria
- ForgeProgressBar correctly calculates and renders throughput speed and ETA in its output string.
- Unit tests in tests/test_forge_progressbar_eta.py verify speed calculation, ETA formatting, and edge cases such as zero elapsed time.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Implement ForgeProgressBar in src/click/forge_progressbar_eta.py entirely as a new module to avoid modifying existing files in src/click/termui.py.
