"""The scripts and stylesheets as they are sent (app/erp/minified.py).

That every file of ours comes out as the same program is
static/erp/tests/minified.test.js, which has the parsers for it. Here: what
the reader has to tell apart, and that a copy is only used for the source it
was made from.
"""

from __future__ import annotations

import re
import shutil
from pathlib import Path

import pytest

from app import create_app
from app.erp import minified

STATIC = Path(__file__).resolve().parents[2] / "static"


@pytest.mark.parametrize(
    "source, expected",
    [
        ("a; // gone\nb;", "a;\nb;"),
        ("a /* gone */ + b", "a + b"),
        ("return /* two\nlines */ a", "return\na"),
        ("  if (a) {\n\n    b();\n  }\n", "if (a) {\nb();\n}"),
        ("u = 'http://x'; v = \"/* kept */\";", "u = 'http://x'; v = \"/* kept */\";"),
        (r"s = 'it\'s // kept';", r"s = 'it\'s // kept';"),
        # A regular expression, and a division that only looks like one.
        ("t.replace(/['\"/*]/g, '') // gone", "t.replace(/['\"/*]/g, '')"),
        ("return /[/]\\/ /.test(s)", "return /[/]\\/ /.test(s)"),
        ("n = (a + b) / 2; // half /", "n = (a + b) / 2;"),
        # The words of a template are kept to the space, however deep.
        ("`  // kept\n  ${ a /* gone */ } b`", "`  // kept\n  ${ a } b`"),
        (
            "`<td${x ? ` title=\"${ y }\" ` : ''} class='a'>`",
            "`<td${x ? ` title=\"${ y }\" ` : ''} class='a'>`",
        ),
        ("`${ {a: {b: 1}}.a.b /* gone */ } /* kept */`", None),
        (r"`\`${a}\${ // kept`", r"`\`${a}\${ // kept`"),
    ],
)
def test_only_what_is_not_code_goes(source, expected):
    if expected is None:
        expected = "`${ {a: {b: 1}}.a.b } /* kept */`"
    assert minified.strip(source) == expected + "\n"


def test_a_stylesheet():
    source = """/* gone */
    .a::after { content: "/* kept */ // kept"; /* gone */
      width: calc(100% - 2px); background: url(//x/y.png) }
    """
    assert minified.strip(source, css=True) == (
        '.a::after { content: "/* kept */ // kept";\n'
        "width: calc(100% - 2px); background: url(//x/y.png) }\n"
    )


@pytest.fixture
def static(tmp_path):
    """A copy of our scripts and stylesheets to build beside."""
    (tmp_path / "erp").mkdir()
    for path in (STATIC / "erp").iterdir():
        if path.is_file():
            shutil.copy(path, tmp_path / "erp" / path.name)
    return tmp_path


def test_a_copy_is_used_only_for_the_source_it_was_made_from(static):
    assert minified.fresh(static) == frozenset()

    minified.build(static)
    everything = minified.fresh(static)
    assert {"mobile.js", "core.js", "styles.css"} <= everything
    assert not everything & {"sw.js", "mobile-sw.js"}

    # Code that arrived without a build.
    with (static / "erp" / "core.js").open("a") as source:
        source.write("\nconst added = 1;\n")
    assert minified.fresh(static) == everything - {"core.js"}

    minified.build(static)
    assert minified.fresh(static) == everything
    assert "const added = 1;" in (static / "erp" / "min" / "core.js").read_text()

    # A file we no longer have leaves no copy behind.
    (static / "erp" / "core.js").unlink()
    assert minified.fresh(static) == frozenset()  # and a gap is no error
    minified.build(static)
    assert not (static / "erp" / "min" / "core.js").exists()
    assert minified.fresh(static) == everything - {"core.js"}


@pytest.mark.parametrize("damage", ["", "{", "[]", '{"core.js": 5}'])
def test_a_damaged_list_means_the_sources(static, damage):
    minified.build(static)
    (static / "erp" / "min" / minified.MADE_FROM).write_text(damage)
    assert minified.fresh(static) == frozenset()


@pytest.fixture
def signed_in(erp_app, erp_test_user, monkeypatch):
    """A signed-in browser, with and without the copies."""

    def _browser(copies):
        monkeypatch.setattr(minified, "fresh", lambda _folder: frozenset(copies))
        app = create_app("testing")
        app.config.update(TESTING=True, WTF_CSRF_ENABLED=False)
        client = app.test_client()
        with client.session_transaction() as session:
            session["_user_id"] = str(erp_test_user)
            session["_fresh"] = True
        return client

    return _browser


_ASSET = re.compile(r"/static/erp/[\w./-]+\.(?:js|css)\b(?:\?v=\d+)?")


@pytest.mark.parametrize(
    "page, worker",
    [("/erp", "/erp/sw.js"), ("/erp/mobile", "/erp/mobile/sw.js")],
)
def test_the_page_and_its_worker_name_the_same_files(signed_in, page, worker):
    names = {
        p.name
        for p in (STATIC / "erp").iterdir()
        if p.suffix in (".js", ".css") and "sw.js" not in p.name
    }

    def ours(client, address):
        reply = client.get(address)
        assert reply.status_code == 200
        text = re.sub(r"^\s*//.*$", "", reply.get_data(as_text=True), flags=re.M)
        found = {a.split("?")[0] for a in _ASSET.findall(text) if "/vendor/" not in a}
        return found, reply

    sources, _ = ours(signed_in(()), page)
    copies, _ = ours(signed_in(names), page)
    assert not any("/min/" in address for address in sources)
    assert copies == {a.replace("/erp/", "/erp/min/") for a in sources}

    client = signed_in(names)
    kept, reply = ours(client, worker)
    assert kept
    assert all(a.startswith("/static/erp/min/") for a in kept)
    assert reply.headers["Service-Worker-Allowed"] == page
    assert reply.headers["Cache-Control"] == "no-cache"
    again = client.get(worker, headers={"If-None-Match": reply.headers["ETag"]})
    assert again.status_code == 304
