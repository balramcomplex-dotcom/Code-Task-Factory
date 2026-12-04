import io
import time
import pytest

from click.forge_spinner import Spinner


def test_spinner_basic():
    stream = io.StringIO()
    with Spinner(text="Loading", file=stream, interval=0.01):
        time.sleep(0.05)
    
    output = stream.getvalue()
    assert len(output) > 0
    assert "Loading" in output


def test_spinner_update():
    stream = io.StringIO()
    with Spinner(text="Initial", file=stream, interval=0.01) as spinner:
        time.sleep(0.03)
        spinner.update("Updated")
        time.sleep(0.03)

    output = stream.getvalue()
    assert "Initial" in output
    assert "Updated" in output
