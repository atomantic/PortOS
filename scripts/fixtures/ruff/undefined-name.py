"""Known-bad fixture: undefined name triggers F821.

CI proves ruff still rejects this file; it is never executed.
"""


def broken_fixture():
    return undefined_symbol_for_ci_proof
