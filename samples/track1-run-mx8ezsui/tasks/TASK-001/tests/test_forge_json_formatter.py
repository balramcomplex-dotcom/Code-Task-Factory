import json
import pytest
import click

from click.forge_json_formatter import (
    JsonHelpFormatter,
    format_error_as_json,
    json_output_option,
)


def test_json_help_formatter():
    formatter = JsonHelpFormatter()
    formatter.write_usage("test_prog", args="[OPTIONS]")
    formatter.write_heading("Options")
    formatter.write_text("Some help text")
    formatter.write_dl([("--help", "Show this message and exit.")])
    
    output = formatter.getvalue()
    data = json.loads(output)
    assert isinstance(data, list)
    assert data[0]["type"] == "usage"
    assert data[0]["prog"] == "test_prog"


def test_format_error_as_json():
    err = click.UsageError("Invalid usage")
    res_str = format_error_as_json(err)
    data = json.loads(res_str)
    assert data["error"] is True
    assert data["message"] == "UsageError: Invalid usage"


def test_json_output_option(runner):
    @click.command()
    @json_output_option
    @click.pass_context
    def cli(ctx):
        click.echo(f"json_output: {ctx.meta.get('json_output', False)}")

    result = runner.invoke(cli, ["--json"])
    assert not result.exception
    assert "json_output: True" in result.output
