import sys
import pytest
import click
from click.forge_interactive_choice import InteractiveChoice

def test_interactive_choice_direct_value():
    choice_type = InteractiveChoice(["foo", "bar", "baz"])
    assert choice_type.convert("foo", None, None) == "foo"

def test_interactive_choice_case_insensitive():
    choice_type = InteractiveChoice(["Foo", "Bar"], case_sensitive=False)
    assert choice_type.convert("foo", None, None) == "Foo"

def test_interactive_choice_invalid_direct_value_non_interactive(monkeypatch):
    choice_type = InteractiveChoice(["foo", "bar", "baz"])
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)
    with pytest.raises(click.BadParameter) as exc_info:
        choice_type.convert("invalid", None, None)
    assert "invalid is not one of" in str(exc_info.value)

def test_interactive_choice_fallback_cli(runner, monkeypatch):
    monkeypatch.setattr(sys.stdin, "isatty", lambda: False)

    @click.command()
    @click.option("--choice", type=InteractiveChoice(["apple", "banana"]))
    def cli(choice):
        click.echo(f"Selected: {choice}")

    result = runner.invoke(cli, ["--choice", "apple"])
    assert not result.exception
    assert "Selected: apple" in result.output

    result_invalid = runner.invoke(cli, ["--choice", "orange"])
    assert result_invalid.exit_code != 0
    assert "is not one of" in result_invalid.output
