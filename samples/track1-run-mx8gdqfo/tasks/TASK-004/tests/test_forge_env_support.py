import pytest
import click
from click.forge_env_support import load_env_file, EnvContextMixin


def test_load_env_file(tmp_path):
    env_file = tmp_path / ".env"
    env_file.write_text(
        """
        # Comment line
        KEY1=value1
        KEY2="value2"
        KEY3='value3'
        
        INVALID_LINE
        # Another comment
        KEY4 = value4 with spaces 
        """
    )
    result = load_env_file(str(env_file))
    assert result == {
        "KEY1": "value1",
        "KEY2": "value2",
        "KEY3": "value3",
        "KEY4": "value4 with spaces",
    }


def test_load_env_file_missing():
    assert load_env_file("nonexistent_file.env") == {}


def test_env_context_mixin(tmp_path, runner):
    env_file = tmp_path / ".env"
    env_file.write_text("FOO=env_val\nBAR=env_bar\n")

    class CustomContext(EnvContextMixin, click.Context):
        pass

    class CustomCommand(click.Command):
        context_class = CustomContext

    @click.command(cls=CustomCommand)
    @click.option("--foo", default="default_foo")
    @click.option("--bar", default="default_bar")
    @click.pass_context
    def cli(ctx, foo, bar):
        click.echo(f"foo={foo}, bar={bar}")

    # Test with env_file passed via context_settings
    result = runner.invoke(cli, [], obj=None, env_file=str(env_file))
    # Wait, Context takes context_settings. Let's make sure our mixin handles context initialization correctly.
    # Actually EnvContextMixin extracts env_file from kwargs.
    # Let's test standard invocation if context_class accepts env_file via context_settings:
    
    @click.command(cls=CustomCommand)
    @click.option("--foo", default="default_foo")
    @click.pass_context
    def cli2(ctx, foo):
        click.echo(f"foo={foo}")

    # If we pass env_file in context_settings or directly:
    ctx = CustomContext(cli2, env_file=str(env_file))
    assert ctx.lookup_default("FOO") == "env_val"
