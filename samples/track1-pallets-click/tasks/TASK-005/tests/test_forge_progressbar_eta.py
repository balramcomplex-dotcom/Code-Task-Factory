import time
import pytest
from click.forge_progressbar_eta import ForgeProgressBar, forge_progressbar


def test_forge_progressbar_init():
    bar = ForgeProgressBar(iterable=range(10), length=10)
    assert bar.length == 10
    assert bar.show_speed is True


def test_forge_progressbar_helper():
    bar = forge_progressbar(iterable=range(5), length=5)
    assert isinstance(bar, ForgeProgressBar)
    assert bar.length == 5


def test_format_speed_initial_state():
    bar = ForgeProgressBar(iterable=range(5), length=5)
    bar.start = None
    bar.pos = 0
    assert bar.format_speed() == "0.00 it/s"


def test_format_speed_calculation(monkeypatch):
    bar = ForgeProgressBar(iterable=range(100), length=100)
    
    start_time = 1000.0
    monkeypatch.setattr(time, "time", lambda: start_time + 2.0)
    
    bar.start = start_time
    
    bar.pos = 10
    assert bar.format_speed() == "5.00 it/s"
    
    bar.pos = 4096
    assert bar.format_speed() == "2.00 kB/s"
    
    bar.pos = 4 * 1024 * 1024
    assert bar.format_speed() == "2.00 MB/s"


def test_format_eta(monkeypatch):
    bar = ForgeProgressBar(iterable=range(100), length=100)
    start_time = 1000.0
    monkeypatch.setattr(time, "time", lambda: start_time + 10.0)
    bar.start = start_time
    bar.pos = 50
    
    # speed = 50 / 10 = 5 it/s
    # remaining = 50
    # eta = 50 / 5 = 10s
    assert bar.format_eta() == "10s"
