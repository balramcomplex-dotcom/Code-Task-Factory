# Add Rate-Limited and Debounced Progress Bar Wrapper

Enhance the existing progressbar utility with rate-limiting and smoothing options to prevent terminal flickering during high-frequency iterations.

## Repository Context
- **Repository:** `pallets/click`
- **Base Commit:** `08b803cf32ceb2ae6a772c62d5da42757a897d44`
- **Language:** `python`
- **Difficulty:** `easy`

## Public Interface

- **Target file to create/update:** `src/click/forge_progressbar.py`
- `class ThrottledProgressBar(bar)`
- `class ThrottledProgressBar — methods: __init__(self, *args, min_iters=None, min_interval=None, **kwargs), pos(self), length(self), is_hidden(self), file(self), update(self, n_steps, **kwargs)`

## Functional Requirements
- Implement a ThrottledProgressBar wrapper that accepts min_iters and min_interval parameters.
- Ensure visual updates are throttled based on elapsed time or iteration counts to prevent terminal flickering.
- Maintain complete compatibility with Click's existing progressbar API.

## Acceptance Criteria
- ThrottledProgressBar updates respect min_interval and do not redraw faster than the specified seconds.
- Unit tests verify proper throttling behavior with mock time progression using pytest.

## Constraints
- Preserve all existing repository behavior and ensure the existing regression test suite continues to pass.
- Do not rely on external network access or credentials at runtime or during test execution.

## Implementation Notes

Create a standalone wrapper class in src/click/forge_progressbar.py that wraps or inherits from click.progressbar, overriding update behavior based on time and iteration thresholds.
