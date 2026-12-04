import pytest
import click
from click.forge_json_param import JsonParamType, json_type


def test_json_param_type_valid(runner):
    @click.command()
    @click.option("--data", type=json_type)
    def cli(data):
        click.echo(type(data).__name__)
        click.echo(repr(data))

    result = runner.invoke(cli, ["--data", '{"a": 1, "b": [2, 3]}'])
    assert not result.exception
    assert result.output.splitlines() == ["dict", "{'a': 1, 'b': [2, 3]}"]


def test_json_param_type_list_valid(runner):
    @click.command()
    @click.option("--data", type=json_type)
    def cli(data):
        click.echo(type(data).__name__)
        click.echo(repr(data))

    result = runner.invoke(cli, ["--data", '[1, 2, "three"]'])
    assert not result.exception
    assert result.output.splitlines() == ["list", "[1, 2, 'three']"]


def test_json_param_type_invalid(runner):
    @click.command()
    @click.option("--data", type=json_type)
    def cli(data):
        click.echo(data)

    result = runner.invoke(cli, ["--data", "not-json"])
    assert result.exit_code != 0
    assert "is not a valid JSON string" in result.output
