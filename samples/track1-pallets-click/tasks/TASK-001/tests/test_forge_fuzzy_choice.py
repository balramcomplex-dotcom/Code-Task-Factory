import pytest

import click
from click.forge_fuzzy_choice import FuzzyChoice
from click.exceptions import BadParameter


def test_fuzzy_choice_exact_match():
    fc = FuzzyChoice(["apple", "banana", "cherry"])
    assert fc.convert("apple", None, None) == "apple"


def test_fuzzy_choice_fuzzy_match():
    fc = FuzzyChoice(["apple", "banana", "cherry"], cutoff=0.5)
    assert fc.convert("appl", None, None) == "apple"
    assert fc.convert("banan", None, None) == "banana"


def test_fuzzy_choice_case_insensitive():
    fc = FuzzyChoice(["Apple", "Banana"], case_sensitive=False, cutoff=0.5)
    assert fc.convert("apple", None, None) == "Apple"


def test_fuzzy_choice_bad_parameter():
    fc = FuzzyChoice(["apple", "banana", "cherry"], cutoff=0.9)
    with pytest.raises(BadParameter) as exc_info:
        fc.convert("xyz", None, None)
    assert "xyz" in str(exc_info.value)


def test_fuzzy_choice_cli_integration(runner):
    @click.command()
    @click.option("--fruit", type=FuzzyChoice(["apple", "banana", "cherry"], cutoff=0.5))
    def cli(fruit):
        click.echo(f"Fruit: {fruit}")

    result = runner.invoke(cli, ["--fruit", "appl"])
    assert not result.exception
    assert result.output == "Fruit: apple\n"
