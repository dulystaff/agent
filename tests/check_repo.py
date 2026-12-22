#!/usr/bin/env python3
"""Repo checks. Run: python3 -I tests/check_repo.py

Stdlib only. PyYAML is optional: without it the YAML check is skipped with a notice (CI installs it).
Every check has a self-test that feeds it a bad fixture first. A check that cannot fail is not a check.
Exits 1 and prints file:line for every failure.
"""
import html
import re
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
TEXT_EXT = {".md", ".html", ".css", ".yaml", ".yml", ".svg", ".txt", ".ts", ".tsx", ".py"}

# Owner rule, 2026-12-10: the landing page shows the end game, not work in progress.
# Any version string (v0.1, v0.2, v1) also counts; see VERSION below.
WIP_PHRASES = (
    "design stage", "no code yet", "mock-up", "mockup", "demo data", "sample data", "test numbers",
    "names and numbers are invented", "feedback wanted", "every sentence on this page describes the plan",
    "work in progress", "coming soon", "not built yet",
)
VERSION = r"v\d+(?:\.\d+)*"
WIP = re.compile(
    r"\b(?:" + "|".join(r"\s+".join(map(re.escape, p.split())) for p in WIP_PHRASES) + "|" + VERSION + r")\b",
    re.I,
)

OFF_SITE = r"(?:https?:)?//"
SITE_BANS = (
    (r"<script", "a <script> tag; the site runs no scripts"),
    (r"""\b(?:src|srcset|poster)\s*=\s*["']?[^"'>]*""" + OFF_SITE, "src points off-site"),
    (r"""url\(\s*["']?\s*""" + OFF_SITE, "url( points off-site"),
    (r"""@import\s+["']\s*""" + OFF_SITE, "@import points off-site"),  # @import url(...) is caught by url(
    (r"document\.cookie|set-cookie|google-analytics|googletagmanager|gtag\(|plausible\.io|matomo|hotjar"
     r"|clarity\.ms|cdn\.segment|usefathom|umami|cloudflareinsights", "cookies or analytics"),
)
CSP = re.compile(r"""<meta[^>]+http-equiv\s*=\s*["']?content-security-policy""", re.I)

COMMENT = re.compile(r"<!--.*?-->", re.S)
MD_CODE = re.compile(r"^(```|~~~).*?^\1|`[^`\n]*`", re.S | re.M)
MD_LINK = re.compile(r"""\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)|^\s*\[[^\]]+\]:\s*(\S+)""", re.M)
HTML_LINK = re.compile(r"""\b(href|src|srcset)\s*=\s*["']([^"']+)["']""", re.I)
REPO_URL = re.compile(r"https://github\.com/dulystaff/agent/(?:blob|tree)/main/")
SCHEME = re.compile(r"[a-z][a-z0-9+.-]*:|//", re.I)


def line_of(text, pos):
    return text.count("\n", 0, pos) + 1


def blank(match):
    """Replace a match with spaces but keep its newlines, so line numbers stay right."""
    return re.sub(r"[^\n]", " ", match.group(0))


# a. No em dash in any text file.
def check_em_dash(rel, text):
    return [f"{rel}:{line_of(text, m.start())}: em dash (U+2014); use a comma, colon or full stop"
            for m in re.finditer("\u2014", text)]


# b. Relative links and #anchors resolve.
def github_slug(heading):
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading)  # a link counts as its text
    text = re.sub(r"<[^>]+>|[*`]", "", text)
    return re.sub(r"[^\w\- ]", "", text.strip().lower()).replace(" ", "-")


@lru_cache(maxsize=None)
def anchors(path):
    text = path.read_text(encoding="utf-8")
    ids = set(re.findall(r"""\b(?:id|name)\s*=\s*["']([^"']+)["']""", COMMENT.sub("", text)))
    if path.suffix == ".md":
        seen = {}
        for heading in re.findall(r"^#{1,6}\s+(.+?)\s*#*\s*$", MD_CODE.sub(blank, text), re.M):
            slug = github_slug(heading)
            n = seen.get(slug, 0)
            seen[slug] = n + 1
            ids.add(f"{slug}-{n}" if n else slug)
    return frozenset(ids)


def check_links(rel, text, root=ROOT):
    src = root / rel
    text = COMMENT.sub(blank, text)
    found = []
    if rel.endswith(".md"):
        text = MD_CODE.sub(blank, text)
        found += [(m.start(), m.group(1) or m.group(2)) for m in MD_LINK.finditer(text)]
    for m in HTML_LINK.finditer(text):
        values = [c.split()[0] for c in m.group(2).split(",") if c.strip()] if m.group(1) == "srcset" else [m.group(2)]
        found += [(m.start(), v) for v in values]
    # A leading / means the repo root in Markdown, and the site root (site/) in a page.
    site_root = root if rel.endswith(".md") else root / Path(rel).parts[0]
    fails = []
    for pos, shown in found:
        target, base = shown, site_root
        if REPO_URL.match(target):  # a link into this repo on GitHub is checked locally, not fetched
            target, base = "/" + REPO_URL.sub("", target, count=1), root
        elif SCHEME.match(target):
            continue
        path_part, _, anchor = target.partition("#")
        path_part = unquote(path_part.split("?")[0])
        if path_part.startswith("/"):
            dest = base / path_part.lstrip("/")
        else:
            dest = src.parent / path_part if path_part else src
        where = f"{rel}:{line_of(text, pos)}"
        if root.resolve() not in [dest.resolve(), *dest.resolve().parents]:
            fails.append(f"{where}: link leaves the repo: {shown}")
        elif not dest.exists():
            fails.append(f"{where}: broken link, no such file: {shown}")
        elif anchor and dest.is_file() and dest.suffix in (".md", ".html") and anchor not in anchors(dest):
            fails.append(f"{where}: broken anchor #{anchor} in {shown}")
    return fails


# c. Site rules: a CSP meta tag, no scripts, nothing loaded from other sites, no cookies or analytics.
# Stylesheets get the same bans; only pages need the CSP tag.
def check_site(rel, text):
    fails = [] if rel.endswith(".css") or CSP.search(text) else [f"{rel}:1: no Content-Security-Policy meta tag"]
    for pattern, message in SITE_BANS:
        fails += [f"{rel}:{line_of(text, m.start())}: {message}" for m in re.finditer(pattern, text, re.I)]
    return fails


# The machine-down page is served on its own, away from the app, so the site rules cover it too.
def check_down_page(rel, text):
    return check_site(rel, text) if rel.startswith("packages/site/down/") and rel.endswith(".html") else []


# d. The landing page shows the end game: no work-in-progress wording in visible text.
def visible_text(page):
    """Text a visitor can see or hear, at its original line: text nodes plus alt, aria-label, title and meta content."""
    page = re.sub(r"<!--.*?-->|<(style|script)\b.*?</\1\s*>", blank, page, flags=re.S | re.I)

    def tag(m):
        values = re.findall(r"""\b(?:alt|aria-label|title|content|placeholder)\s*=\s*(?:"([^"]*)"|'([^']*)')""", m.group(0), re.I)
        return " " + " ".join(a or b for a, b in values) + " " + "\n" * m.group(0).count("\n")

    return html.unescape(re.sub(r"<[^>]*>", tag, page))


def check_end_game(rel, page):
    text = visible_text(page)
    return [f"{rel}:{line_of(text, m.start())}: work-in-progress wording on the landing page: \"{m.group(0)}\""
            for m in WIP.finditer(text)]


# e. YAML parses.
def check_yaml(rel, text, yaml):
    try:
        yaml.safe_load(text)
        return []
    except yaml.YAMLError as e:
        mark = getattr(e, "problem_mark", None)
        return [f"{rel}:{mark.line + 1 if mark else 1}: YAML does not parse: {getattr(e, 'problem', e)}"]


# f. No work branch of a wave (wave/<name>) in public text: those branches never reach GitHub, so a name of one points nowhere.
WAVE_BRANCH = re.compile(r"\bwave/[\w.-]+")


def check_wave_branch(rel, text):
    return [f"{rel}:{line_of(text, m.start())}: a wave's work branch, {m.group(0)}, which never reaches GitHub; name the PR or nothing"
            for m in WAVE_BRANCH.finditer(text)]


# g. Each spike spec in spikes/ has a linked row in the roadmap and in spikes/README.md, so no row says its spec is still to come.
def check_spike_rows(specs, roadmap, readme):
    return [f"{doc}:1: no row links {spec}" for spec in specs
            for doc, text, link in (("ROADMAP.md", roadmap, f"(spikes/{spec})"), ("spikes/README.md", readme, f"({spec})"))
            if link not in text]


# h. No spike step hands sudo a password: agents never type or pipe one. Scripted root steps use `sudo -n` (spikes/README.md).
SUDO_PASSWORD = re.compile(r"\bsudo\s+(?:-[A-Za-z]+\s+)*(?:-[A-Za-z]*S[A-Za-z]*|--stdin)\b|\|\s*sudo\b")


def check_sudo_password(rel, text):
    return [f"{rel}:{line_of(text, m.start())}: {m.group(0)!r} hands sudo a password; use `sudo -n` under the sudo rule"
            for m in SUDO_PASSWORD.finditer(text)]


def load_yaml():
    try:
        import yaml
        return yaml
    except ImportError:
        print("notice: PyYAML not installed, YAML check skipped (CI installs it)")
        return None


def self_test(yaml):
    """Feed every check a bad fixture with a known number of failures, and a good one with none."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "b.md").write_text("## Real heading\n", encoding="utf-8")
        md = ("# A heading\n[a](missing.md) [b](#nope) [c](b.md#nope)\n"
              "[ok](b.md#real-heading) [ok](#a-heading) `[code](missing.md)`\n")
        (root / "a.md").write_text(md, encoding="utf-8")
        links_bad = check_links("a.md", md, root) + check_links("x.html", '<a href="#gone">', root)
    site_bad = ('<script></script><img src="https://x.test/a.png"><style>a{background:url(//x.test/b.png)}</style>'
                "<p>document.cookie</p>")
    site_good = ('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">'
                 '<a href="https://x.test/">a link to another site is fine</a><img src="a.png">')
    css_bad = ('@import "https://x.test/a.css";\n@import url(//x.test/b.css);\n'
               "@font-face{src:url(https://x.test/f.woff2)}\na{background:url( '//x.test/c.png')}\n")
    css_good = '@import "local.css";\n@font-face{src:url(fonts/a.woff2)}\na{background:url(/assets/b.png)}\n'
    wip_bad ='<p>Status: design\n stage</p><div aria-label="A mock-up"></div><p>Out in V0.2.</p>'
    wip_good = "<p>For example, it plans the work.</p><!-- design stage, v0.1 -->"
    cases = [
        ("a. em dash", check_em_dash("x.md", "a \u2014 b"), 1),
        ("a. em dash, clean", check_em_dash("x.md", "a, b"), 0),
        ("a. code is a text file", [e for e in (".ts", ".tsx") if e not in TEXT_EXT], 0),  # copy in components needs the em dash check
        ("b. links", links_bad, 4),
        ("c. site rules", check_site("x.html", site_bad), 5),
        ("c. site rules, clean", check_site("x.html", site_good), 0),
        ("c. site rules, css", check_site("x.css", css_bad), 4),
        ("c. site rules, css clean", check_site("x.css", css_good), 0),
        ("c. site rules, the down page", check_down_page("packages/site/down/index.html", site_bad), 5),
        ("c. site rules, the down page clean", check_down_page("packages/site/down/index.html", site_good), 0),
        ("c. site rules, the app keeps its script", check_down_page("packages/site/index.html", site_bad), 0),
        ("d. end game", check_end_game("x.html", wip_bad), 3),
        ("d. end game, clean", check_end_game("x.html", wip_good), 0),
        # Made-up names, joined at run time, since check f reads this file too.
        ("f. wave branch", check_wave_branch("x.md", "Branch `{0}/example`, then {0}/x-y.".format("wave")), 2),
        ("f. wave branch, clean", check_wave_branch("x.md", "A microwave/oven, a wave of work, PR #39."), 0),
        ("f. wave branch, a .py file is scanned", [e for e in (".py",) if e not in TEXT_EXT], 0),
        ("g. spike rows", check_spike_rows(["S9.md"], "| S9 (spec to come) |", "| S9 | spec to come |"), 2),
        ("g. spike rows, clean", check_spike_rows(["S9.md"], "| [S9](spikes/S9.md) |", "| S9 | [x](S9.md) |"), 0),
        ("h. password to sudo", check_sudo_password("spikes/x.md", "`sudo -S ls`, `sudo -k -S ls`, `echo pw | sudo ls`, `sudo --stdin ls`"), 4),
        ("h. password to sudo, clean", check_sudo_password(
            "spikes/x.md", "`sudo -n ls`, `sudo -u _dulystaff ls`, `sudo -H -u dulywork ls`, after `sudo -k`, `sudo ls -lS`"), 0),
    ]
    if yaml:
        cases += [("e. yaml", check_yaml("x.yaml", "a: [1, 2", yaml), 1),
                  ("e. yaml, clean", check_yaml("x.yaml", "a: [1, 2]", yaml), 0)]
    return [f"self-test {name}: expected {want} failure(s), got {len(got)}: {got}"
            for name, got, want in cases if len(got) != want]


def main():
    yaml = load_yaml()
    fails = self_test(yaml)
    out = subprocess.run(["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, text=True, check=True).stdout
    files = sorted(p for p in out.split("\0") if p)
    fails += check_spike_rows([Path(p).name for p in files if re.fullmatch(r"spikes/S\d+\.md", p)],
                              (ROOT / "ROADMAP.md").read_text(encoding="utf-8"), (ROOT / "spikes/README.md").read_text(encoding="utf-8"))
    for rel in files:
        path = ROOT / rel
        if path.suffix not in TEXT_EXT or not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        fails += check_em_dash(rel, text) + check_wave_branch(rel, text)
        if path.suffix in (".md", ".html"):
            fails += check_links(rel, text)
        if rel.startswith("site/") and path.suffix == ".html":
            fails += check_site(rel, text) + check_end_game(rel, text)
        if rel.startswith("site/") and path.suffix == ".css":
            fails += check_site(rel, text)
        fails += check_down_page(rel, text)
        if rel.startswith("spikes/"):
            fails += check_sudo_password(rel, text)
        if yaml and path.suffix in (".yaml", ".yml"):
            fails += check_yaml(rel, text, yaml)
    print("\n".join(fails) if fails else "All checks pass.")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
