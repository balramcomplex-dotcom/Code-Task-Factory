import pytest
import click
from click.forge_menu_group import InteractiveMenuGroup, select_subcommand

def test_select_subcommand_index(runner):
    @click.command()
    @click.pass_context
    def cli(ctx):
        res = select_subcommand(ctx, ["foo", "bar"])
        click.echo(f"Chosen: {res}")

    result = runner.invoke(cli, [], input="2\n")
    assert not result.exception
    assert "Available commands:" in result.output
    assert "1. foo" in result.output
    assert "2. bar" in result.output
    assert "Chosen: bar" in result.output

def test_select_subcommand_name(runner):
    @click.command()
    @click.pass_context
    def cli(ctx):
        res = select_subcommand(ctx, ["foo", "bar"])
        click.echo(f"Chosen: {res}")

    result = runner.invoke(cli, [], input="bar\n")
    assert not result.exception
    assert "Chosen: bar" in result.output

def test_select_subcommand_invalid_retry(runner):
    @click.command()
    @click.pass_context
    def cli(ctx):
        res = select_subcommand(ctx, ["foo", "bar"])
        click.echo(f"Chosen: {res}")

    result = runner.invoke(cli, [], input="invalid\n2\n")
    assert not result.exception
    assert "Error: 'invalid' is not a valid command or index." in result.output
    assert "Chosen: bar" in result.output

def test_interactive_menu_group_prompt(runner):
    @click.group(cls=InteractiveMenuGroup)
    def cli():
        pass

    @cli.command()
    def foo():
        click.echo("foo executed")

    @cli.command()
    def bar():
        click.echo("bar executed")

    result = runner.invoke(cli, [], input="1\n")
    assert not result.exception
    assert "foo executed" in result.output
