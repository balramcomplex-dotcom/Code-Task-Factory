import pytest
import click
from click.forge_markdown_formatter import MarkdownHelpFormatter


def test_markdown_help_formatter_direct():
    formatter = MarkdownHelpFormatter()
    formatter.write_usage("my-prog", "[OPTIONS]")
    formatter.write_heading("Options")
    formatter.write_text("Some description here.")
    formatter.write_dl([("--help", "Show this message and exit.")])
    
    output = formatter.getvalue()
    assert "Usage: **my-prog** [OPTIONS]" in output
    assert "### Options" in output
    assert "Some description here." in output
    assert "- **`--help`**: Show this message and exit." in output


def test_markdown_help_formatter_command(runner):
    @click.command(help="A test command.")
    @click.option("--name", help="Name to greet.")
    def cli(name):
        pass

    class MarkdownCommand(click.Command):
        def get_help(self, ctx):
            formatter = MarkdownHelpFormatter()
            self.format_help(ctx, formatter)
            return formatter.getvalue()

    cmd = MarkdownCommand(name=cli.name, callback=cli.callback, params=cli.params, help=cli.help)
    result = runner.invoke(cmd, ["--help"])
    assert not result.exception
    assert "### Usage" in result.output or "Usage:" in result.output
    assert "### Options" in result.output
    assert "- **`--name TEXT`**: Name to greet." in result.output
