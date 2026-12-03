"""Contract tests for scripts/maildir-raw-read.

Run: python3 -B scripts/test_maildir_raw_read.py

macOS /usr/bin/grep has no -P, so behavioral grep checks point GREP_BIN at a
small shim that implements the GNU grep flags this helper sends. list-dirs is
compared with the system find. reads are compared with the system head -c.
The helper source still calls /usr/bin/grep. Production (Ubuntu) has GNU grep
there. The shim is test-only.
"""
import atexit
import datetime as dt
import io
import os
from pathlib import Path
import runpy
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

SCRIPT = Path(__file__).with_name("maildir-raw-read").resolve()
HELPER = runpy.run_path(str(SCRIPT))
HARD_MAX = HELPER["HARD_MAX_READ_BYTES"]
NAME_LINE_PCRE = HELPER["NAME_LINE_PCRE"]

WORK = Path(tempfile.mkdtemp(prefix="maildir-raw-read-test-"))
atexit.register(shutil.rmtree, str(WORK), True)
SHIM = WORK / "grep-shim"
SHIM_LOG = WORK / "grep-shim.log"
DRIVER = WORK / "driver.py"
SLEEP_READY = WORK / "sleep.ready"

def script_text(text):
    """Dedent a script and drop the leading newline so the shebang is byte 0."""
    return textwrap.dedent(text).lstrip("\n")


SHIM.write_text(script_text(r'''
    #!/usr/bin/env python3
    import os
    import re
    import sys
    import time

    LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "grep-shim.log")
    READY = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sleep.ready")

    def emit(path, payload, nul):
        name = os.fsencode(path)
        if nul:
            sys.stdout.buffer.write(name + b"\0" + payload + b"\n")
        else:
            sys.stdout.buffer.write(name + b":" + payload + b"\n")

    def main(argv):
        with open(LOG, "a") as handle:
            handle.write(repr(argv) + "\n")
        pattern = None
        files = []
        only = False
        list_names = False
        nul = False
        ignore = False
        max_count = None
        before = 0
        i = 0
        while i < len(argv):
            arg = argv[i]
            if arg == "--":
                files.extend(argv[i + 1:])
                break
            if arg == "-e":
                i += 1
                if i >= len(argv):
                    sys.stderr.buffer.write(b"grep-shim: missing pattern\n")
                    return 2
                pattern = argv[i]
            elif arg == "--no-group-separator":
                pass
            elif arg in ("-a", "-P", "-H"):
                pass
            elif arg == "-i":
                ignore = True
            elif arg == "-o":
                only = True
            elif arg == "-l":
                list_names = True
            elif arg == "-Z":
                nul = True
            elif arg == "-m":
                i += 1
                max_count = int(argv[i])
            elif arg == "-B":
                i += 1
                before = int(argv[i])
            else:
                sys.stderr.buffer.write(("grep-shim: unexpected %s\n" % arg).encode())
                return 2
            i += 1
        if pattern is None:
            sys.stderr.buffer.write(b"grep-shim: no pattern\n")
            return 2
        if pattern == "SLEEP":
            with open(READY, "w") as handle:
                handle.write(str(os.getpid()))
            time.sleep(30)
            return 0
        flags = re.IGNORECASE if ignore else 0
        try:
            cre = re.compile(pattern.encode("utf-8"), flags)
        except re.error:
            sys.stderr.buffer.write(b"grep-shim: bad pattern\n")
            return 2
        any_match = False
        for path in files:
            try:
                data = open(path, "rb").read()
            except OSError as exc:
                sys.stderr.buffer.write(("/usr/bin/grep: %s: %s\n" % (path, exc.strerror)).encode())
                return 2
            lines = data.split(b"\n")
            if data.endswith(b"\n"):
                lines = lines[:-1]
            prev = []
            matches = 0
            for line in lines:
                found = list(cre.finditer(line))
                if not found:
                    prev.append(line)
                    if before and len(prev) > before:
                        prev = prev[-before:]
                    continue
                any_match = True
                matches += 1
                if list_names:
                    sys.stdout.buffer.write(os.fsencode(path) + (b"\0" if nul else b"\n"))
                    break
                if before:
                    for ctx in prev[-before:]:
                        emit(path, ctx, nul)
                if only:
                    for match in found:
                        if match.group(0):
                            emit(path, match.group(0), nul)
                else:
                    emit(path, line, nul)
                prev.append(line)
                if before and len(prev) > before:
                    prev = prev[-before:]
                if max_count is not None and matches >= max_count:
                    break
        return 0 if any_match else 1

    if __name__ == "__main__":
        try:
            sys.exit(main(sys.argv[1:]))
        except BrokenPipeError:
            try:
                sys.stdout.buffer.close()
            except Exception:
                pass
            sys.exit(0)
'''))
SHIM.chmod(0o755)
DRIVER.write_text(textwrap.dedent('''
    import os
    from pathlib import Path
    import runpy
    import sys

    mod = runpy.run_path(sys.argv[1])
    # runpy returns a copy of the module dict. Patch the function globals
    # so main() still passes the hardcoded name, but the value is the fixture.
    globs = mod["main"].__globals__
    globs["ROOT"] = Path(sys.argv[2])
    globs["GREP_BIN"] = sys.argv[3]
    if os.environ.get("TEST_MAX_BATCH_FILES"):
        globs["MAX_BATCH_FILES"] = int(os.environ["TEST_MAX_BATCH_FILES"])
    if os.environ.get("TEST_MAX_BATCH_BYTES"):
        globs["MAX_BATCH_BYTES"] = int(os.environ["TEST_MAX_BATCH_BYTES"])
    sys.argv = [sys.argv[1], *sys.argv[4:]]
    raise SystemExit(mod["main"]())
'''))


def run_cli(root, args, timeout=30, env=None):
    proc = subprocess.run(
        [sys.executable, "-I", str(DRIVER), str(SCRIPT), str(root), str(SHIM), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=False,
        env=env,
    )
    return proc.returncode, proc.stdout, proc.stderr.decode("utf-8", "replace")


def run_real(args, timeout=15):
    proc = subprocess.run(
        [sys.executable, "-I", str(SCRIPT), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=False,
    )
    return proc.returncode, proc.stdout, proc.stderr.decode("utf-8", "replace")


def nul_paths(blob):
    return [p.decode("utf-8") for p in blob.split(b"\0") if p]


def clear_log():
    SHIM_LOG.write_bytes(b"")
    if SLEEP_READY.exists():
        SLEEP_READY.unlink()


def logged_argvs():
    if not SHIM_LOG.exists() or SHIM_LOG.stat().st_size == 0:
        return []
    return [eval(line) for line in SHIM_LOG.read_text().splitlines() if line]


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        clear_log()

    def write_msg(self, rel_dir, name, text, mtime_ns=None):
        directory = self.root / rel_dir
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / name
        data = text if isinstance(text, bytes) else text.encode("utf-8")
        path.write_bytes(data)
        if mtime_ns is not None:
            os.utime(path, ns=(mtime_ns, mtime_ns))
        return path

    def cli(self, args, timeout=30, env=None):
        return run_cli(self.root, args, timeout=timeout, env=env)

    def assert_usage(self, args):
        rc, _out, err = self.cli(args)
        self.assertEqual(rc, 64, err)
        self.assertTrue(err.startswith("maildir-raw-read:"), err)
        self.assertNotIn("Traceback", err)
        return err


class SourceTest(unittest.TestCase):
    def test_source_locks_the_interpreter_and_grep(self):
        text = SCRIPT.read_text()
        self.assertTrue(text.startswith("#!/usr/bin/python3 -I\n"))
        self.assertIn('GREP_BIN = "/usr/bin/grep"', text)
        self.assertIn('ROOT = Path("/var/vmail")', text)
        self.assertIn("EX_SOFTWARE = 70", text)
        self.assertIn(
            'os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)',
            text,
        )
        self.assertNotIn("argparse", text)
        self.assertNotIn("shell=True", text)
        self.assertNotIn("/usr/bin/find", text)
        self.assertNotIn("/bin/sh", text)
        self.assertTrue(os.access(SCRIPT, os.X_OK))


class ListDirsTest(Fixture):
    def test_lists_inbox_and_folders_and_skips_the_rest(self):
        self.write_msg("wgsusa.com/justin/Maildir/cur", "a:2,S", "From: a\n\nbody\n")
        self.write_msg("wgsusa.com/justin/Maildir/new", "b", "From: b\n\nbody\n")
        self.write_msg("wgsusa.com/justin/Maildir/.Archive/cur", "c:2,S", "From: c\n\nbody\n")
        self.write_msg("wgsusa.com/justin/Maildir/.Archive/new", "d", "From: d\n\nbody\n")
        self.write_msg("wgsusa.com/lisa/Maildir/cur", "e:2,S", "From: e\n\nbody\n")
        self.write_msg("wgsusa.com/jesse/Maildir/jesse/cur", "odd", "From: x\n\nnope\n")
        self.write_msg("wgsusa.com/justin/Maildir/tmp", "x", "nope\n")
        (self.root / "wgsusa.com/justin/Maildir/xapian-indexes").mkdir(parents=True)
        (self.root / "lost+found").mkdir()
        outside = self.root / "outside"
        outside.mkdir()
        os.symlink(outside, self.root / "linked.example")
        os.symlink(outside, self.root / "wgsusa.com/linkeduser")
        os.symlink(outside, self.root / "wgsusa.com/justin/Maildir/.Linked")
        os.symlink(outside, self.root / "wgsusa.com/lisa/Maildir/cur-link")
        os.symlink(self.root / "wgsusa.com/justin/Maildir/cur", self.root / "wgsusa.com/lisa/Maildir/new")
        rc, out, err = self.cli(["list-dirs"])
        self.assertEqual(rc, 0, err)
        self.assertEqual(err, "")
        got = set(nul_paths(out))
        expect = {
            str(self.root / "wgsusa.com/justin/Maildir/cur"),
            str(self.root / "wgsusa.com/justin/Maildir/new"),
            str(self.root / "wgsusa.com/justin/Maildir/.Archive/cur"),
            str(self.root / "wgsusa.com/justin/Maildir/.Archive/new"),
            str(self.root / "wgsusa.com/lisa/Maildir/cur"),
        }
        self.assertEqual(got, expect)
        joined = out.decode()
        self.assertNotIn("jesse/cur", joined)
        self.assertNotIn("lost+found", joined)
        self.assertNotIn("xapian-indexes", joined)
        self.assertNotIn("linked", joined)

    def test_matches_find_print0_on_a_clean_tree(self):
        self.write_msg("wgsusa.com/justin/Maildir/cur", "a:2,S", "a\n")
        self.write_msg("wgsusa.com/justin/Maildir/.Sent/new", "b", "b\n")
        self.write_msg("example.test/reports/Maildir/cur", "c:2,", "c\n")
        rc, out, err = self.cli(["list-dirs"])
        self.assertEqual(rc, 0, err)
        found = subprocess.check_output(
            [
                "find",
                str(self.root),
                "-mindepth",
                "4",
                "-maxdepth",
                "5",
                "-type",
                "d",
                "(",
                "-name",
                "cur",
                "-o",
                "-name",
                "new",
                ")",
                "-prune",
                "-print0",
            ]
        )
        self.assertEqual(sorted(nul_paths(out)), sorted(nul_paths(found)))

    def test_refuses_extra_args_on_the_real_script(self):
        rc, _out, err = run_real(["list-dirs", "extra"])
        self.assertEqual(rc, 64)
        self.assertTrue(err.startswith("maildir-raw-read:"))
        rc, _out, err = run_real(["find"])
        self.assertEqual(rc, 64)
        self.assertIn("unknown command", err)


class SearchTest(Fixture):
    def tree(self):
        self.write_msg(
            "wgsusa.com/justin/Maildir/cur",
            "100.msg:2,S",
            "From: Rita <sales@example.com>\nSubject: hello PO208780\n\nBODYTOKEN only\n",
        )
        self.write_msg(
            "wgsusa.com/justin/Maildir/.Archive/cur",
            "200.msg:2,S",
            "From: x@y.com\nSubject: a long subject that is folded\n\tonto PO208780 here\n\nnope\n",
        )
        self.write_msg(
            "wgsusa.com/lisa/Maildir/cur",
            "300.msg:2,S",
            "From: lisa@wgsusa.com\nSubject: other\n\nPO208780 in the body\n",
        )
        raw = (
            "From: a@b.com\nSubject: =?UTF-8?Q?=E5=A4=96?=\n"
            "Content-Disposition: attachment; filename*=utf-8''%E5%A4%96.pdf\n\n"
        ).encode() + "see \xe5\xa4\x96 here\n".encode("latin1")
        self.write_msg("wgsusa.com/justin/Maildir/new", "400.msg", raw)
        self.write_msg(
            "wgsusa.com/justin/Maildir/cur",
            "500.msg:2,S",
            'Content-Type: application/pdf; name="drawing.pdf"\n'
            'Content-Disposition: attachment;\n filename="drawing.pdf"\n\n%PDF\n',
        )

    def test_headers_stop_at_the_blank_line_and_see_folded_lines(self):
        self.tree()
        pattern = r"^(?=\r?$)|^(?:subject)[ \t]*:.*?PO208780|^[ \t].*?PO208780"
        rc, out, err = self.cli(
            [
                "search",
                "justin@wgsusa.com",
                "headers",
                "",
                "",
                pattern,
                "--",
                "wgsusa.com/justin/Maildir/cur",
                "wgsusa.com/justin/Maildir/.Archive/cur",
                "wgsusa.com/justin/Maildir/new",
            ]
        )
        self.assertEqual(rc, 0, err)
        text = out.decode()
        self.assertIn("Subject: hello PO208780", text)
        self.assertIn("\tonto PO208780", text)
        self.assertNotIn("here", text)
        self.assertNotIn("BODYTOKEN", text)
        self.assertNotIn("PO208780 in the body", text)
        self.assertIn("\0", text)
        argv = logged_argvs()[0]
        self.assertEqual(argv[:8], ["-a", "-P", "-i", "-o", "-H", "-Z", "-m", "1"])
        self.assertEqual(argv[8:11], ["-e", pattern, "--"])

    def test_full_text_and_attachment_modes(self):
        self.tree()
        rc, out, err = self.cli(
            [
                "search",
                "lisa@wgsusa.com",
                "full_text",
                "",
                "",
                "BODYTOKEN|PO208780",
                "--",
                "wgsusa.com/lisa/Maildir/cur",
            ]
        )
        self.assertEqual(rc, 0, err)
        paths = nul_paths(out)
        self.assertEqual(len(paths), 1)
        self.assertTrue(paths[0].endswith("/lisa/Maildir/cur/300.msg:2,S"))
        self.assertEqual(logged_argvs()[0][:6], ["-a", "-P", "-i", "-l", "-Z", "-e"])
        rc, out, err = self.cli(
            [
                "search",
                "justin@wgsusa.com",
                "attachment",
                "",
                "",
                NAME_LINE_PCRE + ".*?drawing",
                "--",
                "wgsusa.com/justin/Maildir/cur",
            ]
        )
        self.assertEqual(rc, 0, err)
        self.assertTrue(nul_paths(out)[0].endswith("500.msg:2,S"))

    def test_date_window_matches_find_newermt_and_the_nanosecond_bounds(self):
        lo = int(dt.datetime(2025, 3, 1, 12, 30).timestamp()) * 10**9
        hi = int(dt.datetime(2025, 3, 1, 12, 30, 45).timestamp()) * 10**9
        rel = "wgsusa.com/justin/Maildir/cur"
        names = {
            "before": lo,
            "inside": lo + 1_000_000_000,
            "at-before": hi,
            "after": hi + 1_000_000_000,
        }
        for name, moment in names.items():
            self.write_msg(rel, name, "From: a\n\nPO208780\n", mtime_ns=moment)
        # One nanosecond inside each edge. find on this Mac is second-resolution,
        # so this pair is checked against the helper's own bound, not find.
        self.write_msg(rel, "just-after-since", "From: a\n\nPO208780\n", mtime_ns=lo + 1)
        self.write_msg(rel, "just-after-before", "From: a\n\nPO208780\n", mtime_ns=hi + 1)
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "full_text", "2025-03-01 12:30", "2025-03-01T12:30:45", "PO208780", "--", rel]
        )
        self.assertEqual(rc, 0, err)
        got = {Path(p).name for p in nul_paths(out)}
        self.assertEqual(got, {"inside", "at-before", "just-after-since"})
        found = subprocess.check_output(
            [
                "find",
                str(self.root / rel),
                "-maxdepth",
                "1",
                "-type",
                "f",
                "-newermt",
                "2025-03-01 12:30",
                "!",
                "-newermt",
                "2025-03-01 12:30:45",
                "-print0",
            ]
        )
        find_names = {Path(p.decode()).name for p in found.split(b"\0") if p}
        self.assertTrue({"inside", "at-before"}.issubset(find_names))
        self.assertNotIn("before", find_names)
        self.assertNotIn("after", find_names)

    def test_non_ascii_bytes_q_encoding_and_percent_encoding(self):
        self.tree()
        rel = "wgsusa.com/justin/Maildir/new"
        for pattern in (r"\xe5\xa4\x96", "=E5=A4=96", "%E5%A4%96"):
            clear_log()
            rc, out, err = self.cli(
                ["search", "justin@wgsusa.com", "full_text", "", "", pattern, "--", rel]
            )
            self.assertEqual(rc, 0, err)
            self.assertTrue(nul_paths(out)[0].endswith("400.msg"), pattern)

    def test_option_injection_is_a_literal_pattern(self):
        text = "\n".join(
            [
                "-delete",
                "--help",
                "-f /etc/passwd",
                "--file=/etc/passwd",
                "-e",
                "--",
                "-",
                "; + {}",
                ";  {}",
            ]
        ) + "\n"
        self.write_msg("wgsusa.com/justin/Maildir/cur", "inject:2,S", "From: a\n\n" + text)
        sentinel = self.root / "pwned"
        for pattern in ("-delete", "--help", "-f /etc/passwd", "--file=/etc/passwd", "-e", "--", "-", "; + {}"):
            clear_log()
            rc, out, err = self.cli(
                [
                    "search",
                    "justin@wgsusa.com",
                    "full_text",
                    "",
                    "",
                    pattern,
                    "--",
                    "wgsusa.com/justin/Maildir/cur",
                ]
            )
            self.assertEqual(rc, 0, pattern + err)
            self.assertTrue(nul_paths(out), pattern)
            argv = logged_argvs()[0]
            e_at = argv.index("-e")
            self.assertEqual(argv[e_at + 1], pattern)
            self.assertEqual(argv[e_at + 2], "--")
            self.assertFalse(sentinel.exists())

    def test_skips_symlinks_inside_cur_and_new(self):
        self.write_msg("wgsusa.com/justin/Maildir/cur", "real:2,S", "From: a\n\nunique-real\n")
        cur = self.root / "wgsusa.com/justin/Maildir/cur"
        os.symlink("/etc/passwd", cur / "linked-passwd")
        os.symlink(self.root / "wgsusa.com/lisa/Maildir/cur/nope", cur / "dangling")
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "full_text", "", "", "root:", "--", "wgsusa.com/justin/Maildir/cur"]
        )
        self.assertEqual(rc, 1, err)
        self.assertEqual(out, b"")
        self.assertNotIn("root:", out.decode("utf-8", "replace") + err)
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "full_text", "", "", "unique-real", "--", "wgsusa.com/justin/Maildir/cur"]
        )
        self.assertEqual(rc, 0, err)
        self.assertEqual(len(nul_paths(out)), 1)

    def test_rejects_bad_search_arguments(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel, "a:2,S", "From: a\n\nhit\n")
        other = "wgsusa.com/lisa/Maildir/cur"
        self.write_msg(other, "b:2,S", "From: b\n\nhit\n")
        os.symlink(self.root / other, self.root / "wgsusa.com/justin/Maildir/.Escape")
        cases = [
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", "wgsusa.com/justin/Maildir/../lisa/Maildir/cur"],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", "wgsusa.com/justin/Maildir/./cur"],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", "../../etc"],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", "/etc/passwd"],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", "/var/vmail/wgsusa.com/justin/Maildir/cur"],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", "/tmp"],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", other],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", "--", "wgsusa.com/justin/Maildir/.Escape/cur"],
            ["search", "justin@wgsusa.com", "nope", "", "", "hit", "--", rel],
            ["search", "justin@wgsusa.com", "headers", "yesterday", "", "hit", "--", rel],
            ["search", "justin@wgsusa.com", "headers", "", "", "", "--", rel],
            ["search", "justin@wgsusa.com", "headers", "", "", "bad\nbad", "--", rel],
            ["search", "justin@wgsusa.com", "headers", "", "", "hit", rel],
            ["search", "not a mailbox", "headers", "", "", "hit", "--", rel],
            ["search"],
        ]
        for args in cases:
            rc, _out, err = self.cli(args)
            self.assertEqual(rc, 64, args)
            self.assertTrue(err.startswith("maildir-raw-read:"), args)
            self.assertNotIn("Traceback", err)
        err_buf = io.StringIO()
        old = sys.stderr
        sys.stderr = err_buf
        try:
            rc = HELPER["execute"](
                self.root,
                ["maildir-raw-read", "search", "justin@wgsusa.com", "headers", "", "", "a\x00b", "--", rel],
            )
        finally:
            sys.stderr = old
        self.assertEqual(rc, 64)
        self.assertIn("invalid pattern", err_buf.getvalue())

    def test_symlink_directory_escape_is_rejected(self):
        self.write_msg("wgsusa.com/lisa/Maildir/cur", "secret:2,S", "From: l\n\nSECRET\n")
        justin = self.root / "wgsusa.com/justin"
        justin.mkdir(parents=True)
        os.symlink(self.root / "wgsusa.com/lisa", justin / "Maildir")
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "full_text", "", "", "SECRET", "--", "wgsusa.com/justin/Maildir/cur"]
        )
        self.assertEqual(rc, 64, err)
        self.assertEqual(out, b"")
        self.assertNotIn("SECRET", err)

    def test_batches_and_empty_directory_exits_zero(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        for i in range(5):
            self.write_msg(rel, "m%d:2,S" % i, "From: a\n\nhit\n")
        env = os.environ.copy()
        env["TEST_MAX_BATCH_FILES"] = "2"
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "full_text", "", "", "hit", "--", rel],
            env=env,
        )
        self.assertEqual(rc, 0, err)
        self.assertEqual(len(nul_paths(out)), 5)
        self.assertEqual(len(logged_argvs()), 3)
        empty = "wgsusa.com/justin/Maildir/new"
        (self.root / empty).mkdir(parents=True)
        clear_log()
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "full_text", "", "", "hit", "--", empty]
        )
        self.assertEqual(rc, 0, err)
        self.assertEqual(out, b"")
        self.assertEqual(logged_argvs(), [])


class GrepFilesTest(Fixture):
    def test_mailbox_scope_and_literal_dash_patterns(self):
        justin = "wgsusa.com/justin/Maildir/cur/a:2,S"
        lisa = "wgsusa.com/lisa/Maildir/cur/b:2,S"
        self.write_msg("wgsusa.com/justin/Maildir/cur", "a:2,S", "From: a\n\n-f /etc/passwd\n")
        self.write_msg("wgsusa.com/lisa/Maildir/cur", "b:2,S", "From: b\n\n--version\n")
        rc, out, err = self.cli(
            ["grep-files", "--mailbox", "justin@wgsusa.com", "full_text", "-f /etc/passwd", "--", justin, lisa]
        )
        self.assertEqual(rc, 64, err)
        self.assertEqual(out, b"")
        rc, out, err = self.cli(["grep-files", "full_text", "--version", "--", justin, lisa])
        self.assertEqual(rc, 0, err)
        self.assertEqual(len(nul_paths(out)), 1)
        self.assertTrue(nul_paths(out)[0].endswith("/b:2,S"))
        argv = logged_argvs()[0]
        self.assertEqual(argv[argv.index("-e") + 1], "--version")

    def test_symlink_fifo_and_directory_are_rejected(self):
        rel_dir = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel_dir, "real:2,S", "From: a\n\nhit\n")
        cur = self.root / rel_dir
        os.symlink("/etc/passwd", cur / "to-passwd")
        os.symlink(cur / "real:2,S", cur / "to-mail")
        os.symlink(cur / "missing-target", cur / "dangling")
        os.mkfifo(cur / "a-fifo")
        (cur / "a-dir").mkdir()
        for name in ("to-passwd", "to-mail", "dangling", "a-fifo", "a-dir"):
            rc, out, err = self.cli(
                ["grep-files", "--mailbox", "justin@wgsusa.com", "full_text", "root", "--", rel_dir + "/" + name],
                timeout=5,
            )
            self.assertEqual(rc, 64, name + err)
            self.assertEqual(out, b"")
            self.assertNotIn("root:", err)

    def test_vanished_leaf_warns_and_still_reads_the_rest(self):
        rel = "wgsusa.com/justin/Maildir/cur/real:2,S"
        missing = "wgsusa.com/justin/Maildir/cur/gone:2,S"
        self.write_msg("wgsusa.com/justin/Maildir/cur", "real:2,S", "From: a\n\nhit\n")
        rc, out, err = self.cli(
            ["grep-files", "--mailbox", "justin@wgsusa.com", "full_text", "hit", "--", missing, rel]
        )
        self.assertEqual(rc, 2, err)
        self.assertIn("/usr/bin/grep: ", err)
        self.assertIn("No such file or directory", err)
        self.assertTrue(err.strip().endswith(": No such file or directory"))
        self.assertTrue(nul_paths(out)[0].endswith("real:2,S"))


class HeadersAttachmentsTest(Fixture):
    def test_headers_and_attachment_lines(self):
        body = "\n".join(
            [
                "From: Rita <a@b.com>",
                "Subject: drawing",
                "Content-Type: application/pdf; name=\"drawing.pdf\"",
                "Content-Disposition: attachment;",
                " filename=\"drawing.pdf\"",
                "",
                "not a header filename=secret.pdf",
                "",
            ]
        )
        rel = "wgsusa.com/justin/Maildir/cur/a:2,S"
        self.write_msg("wgsusa.com/justin/Maildir/cur", "a:2,S", body)
        rc, out, err = self.cli(["headers", "--mailbox", "justin@wgsusa.com", "--", rel])
        self.assertEqual(rc, 0, err)
        lines = [chunk.split(b"\0", 1)[1].decode() for chunk in out.split(b"\n") if b"\0" in chunk]
        self.assertIn("From: Rita <a@b.com>\n", [ln if ln.endswith("\n") else ln + "\n" for ln in lines])
        self.assertNotIn("not a header filename=secret.pdf", out.decode())
        self.assertLessEqual(len(lines), 1001)
        rc, out, err = self.cli(["attachments", "--mailbox", "justin@wgsusa.com", "--", rel])
        self.assertEqual(rc, 0, err)
        text = out.decode()
        self.assertIn('name="drawing.pdf"', text)
        self.assertIn('filename="drawing.pdf"', text)
        self.assertNotIn("secret.pdf", text)
        argv = logged_argvs()[-1]
        self.assertIn(NAME_LINE_PCRE, argv)
        self.assertIn("400", argv)

    def test_rejects_symlink_traversal_and_other_mailbox(self):
        rel_dir = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel_dir, "a:2,S", "From: a\n\n\n")
        os.symlink("/etc/passwd", self.root / rel_dir / "link")
        for args in (
            ["headers", "--mailbox", "justin@wgsusa.com", "--", rel_dir + "/link"],
            ["attachments", "--", "wgsusa.com/justin/Maildir/../lisa/Maildir/cur/a"],
            ["headers", "--mailbox", "lisa@wgsusa.com", "--", rel_dir + "/a:2,S"],
        ):
            rc, out, err = self.cli(args)
            self.assertEqual(rc, 64, args)
            self.assertEqual(out, b"")

    def test_vanished_leaf_on_headers(self):
        self.write_msg("wgsusa.com/justin/Maildir/cur", "a:2,S", "From: a\n\n\n")
        missing = "wgsusa.com/justin/Maildir/cur/gone:2,S"
        rc, out, err = self.cli(
            ["headers", "--", "wgsusa.com/justin/Maildir/cur/a:2,S", missing]
        )
        self.assertEqual(rc, 2, err)
        self.assertIn("No such file or directory", err)
        self.assertIn("From: a", out.decode())


class ResolveReadTest(Fixture):
    def test_resolve_finds_flag_renames_and_ignores_globs(self):
        cur = "wgsusa.com/justin/Maildir/cur"
        new = "wgsusa.com/justin/Maildir/new"
        self.write_msg(cur, "abc:2,RS", "one\n")
        self.write_msg(new, "plain", "two\n")
        self.write_msg(cur, "a[b]", "bracket\n")
        self.write_msg(cur, "a[b]:2,S", "bracket-flag\n")
        self.write_msg(cur, "axb", "not-a-glob-hit\n")
        os.symlink("/etc/passwd", self.root / cur / "abc:2,XX")
        rc, out, err = self.cli(["resolve", "justin@wgsusa.com", cur + "/abc:2,S"])
        self.assertEqual(rc, 0, err)
        names = {Path(p).name for p in nul_paths(out)}
        self.assertEqual(names, {"abc:2,RS"})
        rc, out, err = self.cli(["resolve", "justin@wgsusa.com", new + "/plain"])
        self.assertEqual({Path(p).name for p in nul_paths(out)}, {"plain"})
        rc, out, err = self.cli(["resolve", "justin@wgsusa.com", cur + "/a[b]"])
        names = {Path(p).name for p in nul_paths(out)}
        self.assertEqual(names, {"a[b]", "a[b]:2,S"})
        self.assertNotIn("axb", names)

    def test_resolve_skips_names_with_control_characters(self):
        cur = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(cur, "abc:2,S", "ok\n")
        self.write_msg(cur, "abc:\x01bad", "bad\n")
        rc, out, err = self.cli(["resolve", "justin@wgsusa.com", cur + "/abc:2,S"])
        self.assertEqual(rc, 0, err)
        self.assertEqual({Path(p).name for p in nul_paths(out)}, {"abc:2,S"})

    def test_resolve_rejects_symlink_dirs_and_traversal(self):
        cur = self.root / "wgsusa.com/justin/Maildir/cur"
        cur.mkdir(parents=True)
        (cur / "abc:2,S").write_text("x\n")
        os.symlink(cur, self.root / "wgsusa.com/justin/Maildir/new")
        rc, out, err = self.cli(
            ["resolve", "justin@wgsusa.com", "wgsusa.com/justin/Maildir/cur/abc:2,S"]
        )
        self.assertEqual(rc, 64, err)
        self.assertEqual(out, b"")
        self.assert_usage(["resolve", "justin@wgsusa.com", "wgsusa.com/lisa/Maildir/cur/abc:2,S"])
        self.assert_usage(["resolve", "justin@wgsusa.com", "wgsusa.com/justin/Maildir/cur/../../etc/passwd"])
        self.assert_usage(["resolve", "justin@wgsusa.com"])

    def test_read_matches_head_and_stops_at_max_bytes(self):
        rel = "wgsusa.com/justin/Maildir/cur/abc:2,S"
        payload = b"0123456789abcdefghijklmnopqrstuvwxyz"
        path = self.write_msg("wgsusa.com/justin/Maildir/cur", "abc:2,S", payload)
        rc, out, err = self.cli(["read", "justin@wgsusa.com", "10", rel])
        self.assertEqual(rc, 0, err)
        self.assertEqual(out, payload[:10])
        head = subprocess.check_output(["/usr/bin/head", "-c", "10", str(path)])
        self.assertEqual(out, head)
        rc, out, err = self.cli(["read", "justin@wgsusa.com", str(len(payload) + 5), rel])
        self.assertEqual(out, payload)
        rc, out, err = self.cli(["read", "justin@wgsusa.com", str(HARD_MAX), rel])
        self.assertEqual(rc, 0, err)
        self.assertEqual(out, payload)

    def test_read_refuses_bad_sizes_symlinks_and_special_files(self):
        rel_dir = "wgsusa.com/justin/Maildir/cur"
        rel = rel_dir + "/abc:2,S"
        self.write_msg(rel_dir, "abc:2,S", b"hello")
        cur = self.root / rel_dir
        os.symlink("/etc/passwd", cur / "link")
        os.mkfifo(cur / "fifo")
        (cur / "subdir").mkdir()
        for args in (
            ["read", "justin@wgsusa.com", "0", rel],
            ["read", "justin@wgsusa.com", "-1", rel],
            ["read", "justin@wgsusa.com", "1.5", rel],
            ["read", "justin@wgsusa.com", "01", rel],
            ["read", "justin@wgsusa.com", str(HARD_MAX + 1), rel],
            ["read", "lisa@wgsusa.com", "10", rel],
            ["read", "justin@wgsusa.com", "10", "/etc/passwd"],
            ["read", "justin@wgsusa.com", "10", rel_dir + "/../../lisa/Maildir/cur/x"],
            ["read", "justin@wgsusa.com", "10", rel_dir + "/link"],
            ["read", "justin@wgsusa.com", "10", rel_dir + "/fifo"],
            ["read", "justin@wgsusa.com", "10", rel_dir + "/subdir"],
        ):
            rc, out, err = self.cli(args, timeout=5)
            self.assertEqual(rc, 64, args)
            self.assertEqual(out, b"")
            self.assertNotIn("root:", err)
        rc, out, err = self.cli(["read", "justin@wgsusa.com", "10", rel_dir + "/missing:2,S"])
        self.assertEqual(rc, 66, err)
        self.assertTrue(err.startswith("maildir-raw-read:"))
        self.assertIn("No such file or directory", err)


class ParityTest(Fixture):
    def test_byte_parity_with_find_grep_and_head(self):
        lo = int(dt.datetime(2025, 3, 1).timestamp()) * 10**9
        hi = int(dt.datetime(2025, 4, 1).timestamp()) * 10**9
        samples = [
            ("wgsusa.com/justin/Maildir/cur", "100.host,S=4:2,S", "From: Rita <a@b.com>\nSubject: PO208780\n\nbody\n", lo + 5 * 10**9),
            ("wgsusa.com/justin/Maildir/.Archive/cur", "200.host,S=4:2,S", "Subject: folded\n\tPO208780 tail\n\nbody\n", lo + 6 * 10**9),
            ("wgsusa.com/lisa/Maildir/cur", "300.host:2,RS", "From: lisa\nSubject: no\n\nPO208780\n", lo + 7 * 10**9),
            ("wgsusa.com/justin/Maildir/new", "400.host", b"From: a\nSubject: \xe5\xa4\x96\n\n\xe5\xa4\x96\n".decode("latin1"), hi),
            ("wgsusa.com/justin/Maildir/cur", "500.host:2,S", 'Content-Disposition: attachment; filename="note.pdf"\n\n%PDF\n', lo - 10**9),
        ]
        for rel, name, text, moment in samples:
            self.write_msg(rel, name, text, mtime_ns=moment)
        renamed = self.root / "wgsusa.com/lisa/Maildir/cur/300.host:2,RS"
        self.assertTrue(renamed.is_file())

        rc, listed, err = self.cli(["list-dirs"])
        self.assertEqual(rc, 0, err)
        found = subprocess.check_output(
            ["find", str(self.root), "-mindepth", "4", "-maxdepth", "5", "-type", "d", "(", "-name", "cur", "-o", "-name", "new", ")", "-prune", "-print0"]
        )
        self.assertEqual(sorted(listed.split(b"\0")), sorted(found.split(b"\0")))

        pattern = r"^(?=\r?$)|^(?:subject)[ \t]*:.*?PO208780|^[ \t].*?PO208780"
        dirs = [
            "wgsusa.com/justin/Maildir/cur",
            "wgsusa.com/justin/Maildir/.Archive/cur",
            "wgsusa.com/justin/Maildir/new",
        ]
        rc, out, err = self.cli(["search", "justin@wgsusa.com", "headers", "2025-03-01", "2025-04-01", pattern, "--", *dirs])
        self.assertEqual(rc, 0, err)
        find_files = subprocess.check_output(
            ["find", *[str(self.root / d) for d in dirs], "-maxdepth", "1", "-type", "f", "-newermt", "2025-03-01", "!", "-newermt", "2025-04-01", "-print0"]
        )
        files = [p.decode() for p in find_files.split(b"\0") if p]
        shim = subprocess.run(
            [str(SHIM), "-a", "-P", "-i", "-o", "-H", "-Z", "-m", "1", "-e", pattern, "--", *files],
            check=False,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.assertEqual(shim.returncode, 0, shim.stderr)

        def records(blob):
            return sorted(part for part in blob.split(b"\n") if part)

        self.assertEqual(records(out), records(shim.stdout))
        self.assertNotIn("note.pdf", out.decode())

        rel = "wgsusa.com/lisa/Maildir/cur/300.host:2,S"
        rc, resolved, err = self.cli(["resolve", "lisa@wgsusa.com", rel])
        self.assertEqual(rc, 0, err)
        self.assertEqual(nul_paths(resolved), [str(renamed)])
        rc, data, err = self.cli(["read", "lisa@wgsusa.com", "8", "wgsusa.com/lisa/Maildir/cur/300.host:2,RS"])
        self.assertEqual(rc, 0, err)
        head = subprocess.check_output(["/usr/bin/head", "-c", "8", str(renamed)])
        self.assertEqual(data, head)
        self.assertEqual(data, b"From: li")


class ProcessTest(Fixture):
    def test_sigterm_kills_the_grep_child(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel, "a:2,S", "From: a\n\nhit\n")
        if SLEEP_READY.exists():
            SLEEP_READY.unlink()
        proc = subprocess.Popen(
            [
                sys.executable,
                "-I",
                str(DRIVER),
                str(SCRIPT),
                str(self.root),
                str(SHIM),
                "search",
                "justin@wgsusa.com",
                "full_text",
                "",
                "",
                "SLEEP",
                "--",
                rel,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        deadline = time.time() + 5
        while time.time() < deadline and not SLEEP_READY.exists():
            time.sleep(0.05)
        self.assertTrue(SLEEP_READY.exists(), "grep shim did not start")
        shim_pid = int(SLEEP_READY.read_text())
        proc.send_signal(signal.SIGTERM)
        try:
            rc = proc.wait(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
        _out, err = proc.stdout.read(), proc.stderr.read()
        proc.stdout.close()
        proc.stderr.close()
        self.assertEqual(rc, 128 + signal.SIGTERM, err)
        self.assertNotIn(b"Traceback", err)
        with self.assertRaises(OSError):
            os.kill(shim_pid, 0)

    def test_broken_pipe_does_not_traceback(self):
        for i in range(40):
            user = "u%02d" % i
            self.write_msg("wgsusa.com/%s/Maildir/cur" % user, "a:2,S", "From: a\n\n\n")
        proc = subprocess.Popen(
            [sys.executable, "-I", str(DRIVER), str(SCRIPT), str(self.root), str(SHIM), "list-dirs"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        proc.stdout.read(1)
        proc.stdout.close()
        rc = proc.wait(timeout=5)
        err = proc.stderr.read()
        proc.stderr.close()
        self.assertNotIn(b"Traceback", err)
        self.assertIn(rc, (0, 141))

    def test_real_entrypoint_rejects_injection_before_using_var_vmail(self):
        rc, _out, err = run_real(
            ["search", "justin@wgsusa.com", "full_text", "", "", "-delete", "wgsusa.com/justin/Maildir/cur"]
        )
        self.assertEqual(rc, 64)
        self.assertIn("maildir-raw-read:", err)
        rc, _out, err = run_real(["read", "justin@wgsusa.com", "0", "wgsusa.com/justin/Maildir/cur/a"])
        self.assertEqual(rc, 64)
        self.assertIn("invalid max_bytes", err)
        mode = stat.S_IMODE(SCRIPT.stat().st_mode)
        self.assertTrue(mode & stat.S_IXUSR)


def capture_execute(root, args):
    err_buf = io.StringIO()
    old = sys.stderr
    sys.stderr = err_buf
    try:
        rc = HELPER["execute"](root, ["maildir-raw-read", *args])
    finally:
        sys.stderr = old
    return rc, err_buf.getvalue()


class ErrorPathTest(Fixture):
    def test_extreme_date_is_usage_without_traceback(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel, "a:2,S", "From: a\n\nhit\n")
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "headers", "0001-01-01", "", "hit", "--", rel]
        )
        self.assertEqual(rc, 64, err)
        self.assertEqual(out, b"")
        self.assertTrue(err.startswith("maildir-raw-read:"), err)
        self.assertIn("invalid date", err)
        self.assertNotIn("Traceback", err)

    def test_unreadable_directory_is_prefixed_and_not_exit_1(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel, "a:2,S", "From: a\n\nhit\n")
        directory = self.root / rel
        os.chmod(directory, 0)
        try:
            rc, out, err = self.cli(
                ["search", "justin@wgsusa.com", "full_text", "", "", "hit", "--", rel]
            )
        finally:
            os.chmod(directory, 0o755)
        self.assertNotEqual(rc, 1)
        self.assertEqual(rc, 64, err)
        self.assertEqual(out, b"")
        self.assertTrue(err.startswith("maildir-raw-read:"), err)
        self.assertIn("Permission denied", err)
        self.assertNotIn("Traceback", err)

    def test_stat_oserror_continues_and_does_not_exit_1(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel, "a:2,S", "From: a\n\nhit\n")
        target = os.path.normpath(os.fspath(self.root / rel))
        globs = HELPER["execute"].__globals__
        real_scandir = globs["os"].scandir

        class Boom:
            def __init__(self, name):
                self.name = name

            def is_file(self, follow_symlinks=False):
                return True

            def stat(self, follow_symlinks=False):
                raise PermissionError(13, "Permission denied")

        def scanning(path):
            if os.path.normpath(os.fspath(path)) == target:
                return iter([Boom("a:2,S"), Boom("b:2,S")])
            return real_scandir(path)

        globs["os"].scandir = scanning
        try:
            rc, err = capture_execute(
                self.root,
                ["search", "justin@wgsusa.com", "headers", "2020-01-01", "2030-01-01", "hit", "--", rel],
            )
        finally:
            globs["os"].scandir = real_scandir
        self.assertEqual(rc, 2, err)
        self.assertNotEqual(rc, 1)
        self.assertEqual(err.count("maildir-raw-read: cannot stat"), 2)
        self.assertIn("Permission denied", err)
        self.assertNotIn("Traceback", err)

    def test_popen_oserror_is_software_error(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        self.write_msg(rel, "a:2,S", "From: a\n\nhit\n")
        missing = self.root / "missing-grep-bin"
        proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(DRIVER),
                str(SCRIPT),
                str(self.root),
                str(missing),
                "search",
                "justin@wgsusa.com",
                "full_text",
                "",
                "",
                "hit",
                "--",
                rel,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
            check=False,
        )
        err = proc.stderr.decode("utf-8", "replace")
        self.assertEqual(proc.returncode, 70, err)
        self.assertNotEqual(proc.returncode, 1)
        self.assertEqual(proc.stdout, b"")
        self.assertTrue(err.startswith("maildir-raw-read:"), err)
        self.assertIn("cannot run", err)
        self.assertNotIn("Traceback", err)

    def test_execute_catchall_is_software_error(self):
        globs = HELPER["execute"].__globals__
        real_dispatch = globs["dispatch"]

        def boom(_root, _argv):
            raise RuntimeError("boom")

        globs["dispatch"] = boom
        try:
            rc, err = capture_execute(self.root, ["list-dirs"])
        finally:
            globs["dispatch"] = real_dispatch
        self.assertEqual(rc, 70, err)
        self.assertIn("maildir-raw-read: internal error:", err)
        self.assertIn("boom", err)
        self.assertNotIn("Traceback", err)

    def test_execute_does_not_swallow_systemexit(self):
        globs = HELPER["execute"].__globals__
        real_dispatch = globs["dispatch"]

        def bail(_root, _argv):
            raise SystemExit(0)

        globs["dispatch"] = bail
        try:
            with self.assertRaises(SystemExit):
                HELPER["execute"](self.root, ["maildir-raw-read", "list-dirs"])
        finally:
            globs["dispatch"] = real_dispatch


class VanishedFolderTest(Fixture):
    def test_vanished_folder_still_searches_the_rest(self):
        rel = "wgsusa.com/justin/Maildir/cur"
        missing = "wgsusa.com/justin/Maildir/.Gone/cur"
        self.write_msg(rel, "a:2,S", "From: a\n\nhit\n")
        rc, out, err = self.cli(
            ["search", "justin@wgsusa.com", "full_text", "", "", "hit", "--", missing, rel]
        )
        self.assertEqual(rc, 2, err)
        self.assertIn("maildir-raw-read:", err)
        self.assertIn("No such file or directory", err)
        self.assertNotIn("Traceback", err)
        self.assertTrue(nul_paths(out)[0].endswith("/a:2,S"))

    def test_vanished_parent_still_reads_headers_and_grep_files(self):
        rel_dir = "wgsusa.com/justin/Maildir/cur"
        rel = rel_dir + "/a:2,S"
        missing = "wgsusa.com/justin/Maildir/.Gone/cur/nope:2,S"
        self.write_msg(rel_dir, "a:2,S", "From: a\n\nhit\n")
        cases = (
            ["headers", "--mailbox", "justin@wgsusa.com", "--", missing, rel],
            ["grep-files", "--mailbox", "justin@wgsusa.com", "full_text", "hit", "--", missing, rel],
        )
        for args in cases:
            rc, out, err = self.cli(args)
            self.assertEqual(rc, 2, args)
            self.assertIn("/usr/bin/grep:", err)
            self.assertIn("No such file or directory", err)
            self.assertNotIn("Traceback", err)
            self.assertIn(b"a:2,S", out)

    def test_resolve_missing_folder_is_empty_success(self):
        self.write_msg("wgsusa.com/justin/Maildir/cur", "abc:2,S", "one\n")
        rc, out, err = self.cli(
            ["resolve", "justin@wgsusa.com", "wgsusa.com/justin/Maildir/.Gone/cur/abc:2,S"]
        )
        self.assertEqual(rc, 0, err)
        self.assertEqual(out, b"")
        self.assertEqual(err, "")

    def test_symlink_ancestor_with_missing_child_is_rejected(self):
        justin = self.root / "wgsusa.com/justin/Maildir"
        lisa = self.root / "wgsusa.com/lisa/Maildir"
        justin.mkdir(parents=True)
        lisa.mkdir(parents=True)
        os.symlink(lisa, justin / ".EscapeLink")
        missing_dir = "wgsusa.com/justin/Maildir/.EscapeLink/cur"
        missing_file = missing_dir + "/secret:2,S"
        cases = [
            ["search", "justin@wgsusa.com", "full_text", "", "", "hit", "--", missing_dir],
            ["headers", "--mailbox", "justin@wgsusa.com", "--", missing_file],
            ["grep-files", "--mailbox", "justin@wgsusa.com", "full_text", "hit", "--", missing_file],
            ["resolve", "justin@wgsusa.com", missing_file],
        ]
        for args in cases:
            rc, out, err = self.cli(args)
            self.assertEqual(rc, 64, "%s\n%s" % (args, err))
            self.assertEqual(out, b"", args)
            self.assertIn("symlink not allowed", err)
            self.assertTrue(err.startswith("maildir-raw-read:"), err)
            self.assertNotIn("Traceback", err)


if __name__ == "__main__":
    unittest.main()
