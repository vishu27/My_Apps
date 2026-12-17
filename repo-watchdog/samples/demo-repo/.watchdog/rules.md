# House rules for the watchdog agent

- Docstrings: Google style ("Args:", "Returns:", "Raises:"), one-line summary in the imperative mood.
- Type hints: built-in generics (`list[str]`, `dict[str, float]`), `X | None` instead of Optional.
  Import from `typing` only when there is no built-in alternative.
- Money values are `float` in this codebase (rounded to 2 decimals).
- Never add third-party dependencies.
- Tests describe agreed product behaviour: if a TODO contradicts a test, the test wins - leave it for a human.
