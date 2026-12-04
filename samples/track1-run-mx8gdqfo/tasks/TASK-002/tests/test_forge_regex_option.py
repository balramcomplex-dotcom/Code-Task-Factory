import pytest
import click
from click.forge_regex_option import RegexParamType, regex_option


def test_regex_param_type_matching():
    param_type = RegexParamType(r"^\d{3}-\d{2}-\d{4}$")
    assert param_type.convert("123-45-6789") == "123-45-6789"


def test_regex_param_type_failure():
    param_type = RegexParamType(r"^\d{3}$")
    with pytest.raises(click.BadParameter):
        param_type.convert("abcd")


def test_regex_option_decorator(runner):
    @click.command()
    @regex_option(r"^[a-z]+$", param_decls=["--word"])
    def cli(word):
        click.echo(word)

    result = runner.invoke(cli, ["--word", "hello"])
    assert not result.exception
    assert result.output == "hello\n"

    result_fail = runner.invoke(cli, ["--word", "123"])
    assert result_fail.exit_code != 0
    assert "does not match the regex pattern" in result_fail.output
