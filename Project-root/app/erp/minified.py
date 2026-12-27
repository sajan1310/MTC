"""The ERP's own JavaScript and CSS without comments and indentation.

Half of what a browser downloads after a deploy is comments: 935 KB of the two
shells' code compressed, 499 without them. deploy.sh runs this file, which
writes a copy of each script and stylesheet into static/erp/min/, and the
pages and service workers name the copies instead of the sources.

Comments, blank lines and the spaces around a line go. Nothing else does: no
renaming, no joining of lines, so a line of a stack trace still reads like the
source. The packages that do more were tried in December 2026. rjsmin drops
the spaces at the edges of a nested template string -- 434 of them in this
code, most between two HTML attributes -- and the ones that parse properly
need Node on the server. static/erp/tests/minified.test.js holds this to it:
source and copy must parse to the same program, file by file, on every change.

A copy is only ever used for the exact source it was made from (fresh()), so
code that arrives without a build -- a hand-run `git pull`, a rollback, a
developer's machine -- is served as the source it is.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path

FOLDER = "min"
MADE_FROM = "made_from.json"

# The workers are served by pages.py, which reads the sources, and are not
# waited for by anybody.
_WORKERS = {"sw.js", "mobile-sw.js"}

_STRING = r"""'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*\""""
_JS = re.compile(
    rf"(?P<comment>//[^\n]*|/\*.*?\*/)|(?P<space>\s+)|(?P<code>{_STRING}|[\w$]+|.)",
    re.S,
)
_CSS = re.compile(
    rf"(?P<comment>/\*.*?\*/)|(?P<space>\s+)|(?P<code>{_STRING}|[^\s'\"/]+|.)", re.S
)
_REGEX = re.compile(r"/(?:[^/\\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+/\w*")
_TEMPLATE_TEXT = re.compile(r"(?:[^`\\$]|\\.|\$(?!\{))*(?:`|\$\{|$)", re.S)

# A "/" after one of these starts a regular expression; after any other word,
# or a closing bracket, it divides.
_BEFORE_A_REGEX = set("return typeof case in of delete void throw new else do".split())


def _starts_a_regex(previous: str) -> bool:
    if re.fullmatch(r"[\w$]+", previous):
        return previous in _BEFORE_A_REGEX
    return not previous or previous[-1] not in ")]'\"`"


def strip(source: str, css: bool = False) -> str:
    """`source` without comments, blank lines and the spaces around lines."""
    tokens = _CSS if css else _JS
    out: list[str] = []
    gap = ""  # what stands between the last thing written and the next
    # One entry per `${` that is open: how many braces are open inside it.
    in_templates: list[int] = []
    at = 0
    while at < len(source):
        found = tokens.match(source, at)
        text = found.group()
        if found.lastgroup != "code":
            # A line break stays one: JavaScript can end a statement on it.
            gap = "\n" if "\n" in text or gap == "\n" else " "
            at = found.end()
            continue

        if not css:
            if text == "/" and _starts_a_regex(out[-1] if out else ""):
                regex = _REGEX.match(source, at)
                text = regex.group() if regex else text
            elif text == "{" and in_templates:
                in_templates[-1] += 1
            elif text == "}" and in_templates and in_templates[-1]:
                in_templates[-1] -= 1
            elif text == "`" or (text == "}" and in_templates):
                # The words of a template string, to its end or its next `${`.
                if text == "}":
                    in_templates.pop()
                text += _TEMPLATE_TEXT.match(source, at + 1).group()
                if text.endswith("${"):
                    in_templates.append(0)

        if gap and out:
            out.append(gap)
        gap = ""
        out.append(text)
        at += len(text)
    return "".join(out) + "\n"


def _digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build(static_folder) -> list[Path]:
    """Write the copies. Each is replaced whole, and the list of what they were
    made from goes last, so no request meets a half-written one."""
    sources = sorted(
        path
        for path in Path(static_folder, "erp").iterdir()
        if path.suffix in (".js", ".css") and path.name not in _WORKERS
    )
    folder = Path(static_folder, "erp", FOLDER)
    folder.mkdir(exist_ok=True)

    def write(name: str, text: str) -> None:
        part = folder / f"{name}.part"
        part.write_text(text, encoding="utf-8", newline="\n")
        os.replace(part, folder / name)

    made_from = {}
    for path in sources:
        made_from[path.name] = _digest(path)
        write(path.name, strip(path.read_text(encoding="utf-8"), path.suffix == ".css"))
    write(MADE_FROM, json.dumps(made_from, indent=1))
    for path in folder.iterdir():
        if path.name not in made_from and path.name != MADE_FROM:
            path.unlink()
    return sources


def fresh(static_folder) -> frozenset[str]:
    """The files that have a copy made from exactly the source beside it."""
    erp = Path(static_folder, "erp")
    try:
        made_from = json.loads((erp / FOLDER / MADE_FROM).read_text(encoding="utf-8"))
        return frozenset(
            name
            for name, digest in made_from.items()
            if (erp / FOLDER / name).is_file() and _digest(erp / name) == digest
        )
    except (OSError, ValueError, AttributeError):
        return frozenset()


if __name__ == "__main__":
    static = Path(__file__).resolve().parents[2] / "static"
    built = build(static)
    before = sum(path.stat().st_size for path in built)
    after = sum((path.parent / FOLDER / path.name).stat().st_size for path in built)
    print(f"  {len(built)} files, {before / 1e6:.1f} MB -> {after / 1e6:.1f} MB")
