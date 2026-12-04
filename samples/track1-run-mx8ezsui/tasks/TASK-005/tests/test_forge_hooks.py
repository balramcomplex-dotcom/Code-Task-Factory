import pytest
import click
from click.forge_hooks import HookCommand, HookGroup


def test_hook_command_execution_order(runner):
    order = []

    @click.command(cls=HookCommand)
    def cli():
        order.append("main")

    def before(ctx):
        order.append("before")

    def after(ctx):
        order.append("after")

    cli.before_invoke = before
    cli.after_invoke = after

    result = runner.invoke(cli, [])
    assert not result.exception
    assert order == ["before", "main", "after"]


def test_hook_command_after_on_exception(runner):
    order = []

    @click.command(cls=HookCommand)
    def cli():
        order.append("main")
        raise ValueError("fail")

    cli.before_invoke = lambda ctx: order.append("before")
    cli.after_invoke = lambda ctx: order.append("after")

    result = runner.invoke(cli, [])
    assert result.exit_code != 0
    assert order == ["before", "main", "after"]


def test_hook_group_and_command_nesting(runner):
    order = []

    @click.group(cls=HookGroup)
    def group():
        order.append("group_main")

    group.before_invoke = lambda ctx: order.append("group_before")
    group.after_invoke = lambda ctx: order.append("group_after")

    @group.command(cls=HookCommand)
    def sub():
        order.append("sub_main")

    sub.before_invoke = lambda ctx: order.append("sub_before")
    sub.after_invoke = lambda ctx: order.append("sub_after")

    result = runner.invoke(group, ["sub"])
    assert not result.exception
    assert order == [
        "group_before",
        "group_main",
        "sub_before",
        "sub_main",
        "sub_after",
        "group_after",
    ]
