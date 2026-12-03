import os
import pytest
import click
from click.forge_env_file import env_file_option


def test_env_file_option_basic(runner, tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text("FOO=bar\n# comment\nBAZ='qux'\n")

    @click.command()
    @env_file_option()
    @click.option("--check", default=None)
    def cli(check):
        click.echo(f"FOO={os.environ.get('FOO')}")
        click.echo(f"BAZ={os.environ.get('BAZ')}")

    result = runner.invoke(cli, ["--env-file", str(env_file)])
    assert not result.exception
    assert "FOO=bar" in result.output
    assert "BAZ=qux" in result.output


def test_env_file_option_missing(runner):
    @click.command()
    @env_file_option()
    def cli():
        pass

    result = runner.invoke(cli, ["--env-file", "nonexistent_file.env"])
    assert result.exit_code != 0
    assert "does not exist" in result.output


def test_env_file_option_malformed(runner, tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text("MALFORMED_LINE_WITHOUT_EQUALS\n")

    @click.command()
    @env_file_option()
    def cli():
        pass

    result = runner.invoke(cli, ["--env-file", str(env_file)])
    assert result.exit_code != 0
    assert "Malformed line" in result.output
