import json
import pytest
import click
from click.forge_json_output import json_output
from click.exceptions import ClickException, UsageError


def test_json_output_success(runner):
    @json_output
    @click.command()
    def cli():
        return {"status": "ok", "items": [1, 2]}

    result = runner.invoke(cli, ["--json"])
    assert not result.exception
    data = json.loads(result.output)
    assert data == {"status": "ok", "items": [1, 2]}


def test_json_output_omitted(runner):
    @json_output
    @click.command()
    def cli():
        return {"status": "ok"}

    result = runner.invoke(cli, [])
    assert not result.exception
    assert result.output == ""


def test_json_output_exception(runner):
    @json_output
    @click.command()
    def cli():
        raise ClickException("Failed task")

    result = runner.invoke(cli, ["--json"])
    assert result.exit_code == 1
    data = json.loads(result.output)
    assert data["error"] is True
    assert "Failed task" in data["message"]
    assert data["exit_code"] == 1


def test_json_output_normal_exception(runner):
    @json_output
    @click.command()
    def cli():
        raise ClickException("Plain error")

    result = runner.invoke(cli, [])
    assert result.exit_code == 1
    assert "Plain error" in result.output
