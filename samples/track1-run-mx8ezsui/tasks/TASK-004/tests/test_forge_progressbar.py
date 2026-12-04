import time
import pytest
from click.forge_progressbar import ThrottledProgressBar

def test_throttled_progress_bar_min_iters():
    with ThrottledProgressBar(length=10, min_iters=5) as bar:
        bar.update(2)
        assert bar.pos == 2
        bar.update(3)
        assert bar.pos == 5

def test_throttled_progress_bar_min_interval(monkeypatch):
    current_time = 100.0
    monkeypatch.setattr(time, "time", lambda: current_time)

    with ThrottledProgressBar(length=10, min_interval=2.0) as bar:
        bar.update(1)
        current_time = 101.0
        bar.update(1)
        current_time = 102.5
        bar.update(1)
        assert bar.pos == 3
