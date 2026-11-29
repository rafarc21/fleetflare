import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  decideDesktopChange, extractCopySources, hashContent, isPinned, recordedDesktopSha, repin,
  type DesktopImageEntry,
} from "../../scripts/gate-desktop-image";

/**
 * Issue #1314: a digest-pinned `desktop` named image on GateRunnerDO is
 * invisible to `wrangler deploy` (wrangler treats a `{ "image": ... }` entry
 * as already-built). The probe detects a Dockerfile.gate-desktop change with
 * NO docker: it hashes the Dockerfile + its COPY sources and compares against
 * a `dockerfile-sha:` marker the operator records next to the pin.
 */
describe("isPinned", () => {
  test("a dockerfile entry is not pinned — wrangler builds it", () => {
    const entry: DesktopImageEntry = { dockerfile: "./container/Dockerfile.gate-desktop", build_context: "./container" };
    expect(isPinned(entry)).toBe(false);
  });

  test("an absent desktop entry is not pinned", () => {
    expect(isPinned(undefined)).toBe(false);
  });

  test("a digest-pinned image ref is pinned", () => {
    const entry: DesktopImageEntry = { image: "registry.example.com/acct/repo@sha256:" + "a".repeat(64) };
    expect(isPinned(entry)).toBe(true);
  });
});

describe("hashContent", () => {
  test("deterministic for the same parts", () => {
    expect(hashContent(["a", "b"])).toBe(hashContent(["a", "b"]));
  });

  test("different content -> different hash", () => {
    expect(hashContent(["a", "b"])).not.toBe(hashContent(["a", "c"]));
  });

  test("order-sensitive (no 'ab'+'c' == 'a'+'bc' collision)", () => {
    expect(hashContent(["ab", "c"])).not.toBe(hashContent(["a", "bc"]));
  });

  test("64-char lowercase hex", () => {
    expect(hashContent(["x"])).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("extractCopySources", () => {
  test("extracts COPY/ADD sources, skipping flags and --from= stage copies", () => {
    const src = [
      "FROM x",
      "COPY --from=src /a /",
      "COPY foo bar baz /dest/",
      "ADD --chown=root qux /",
      "RUN true",
    ].join("\n");
    expect(extractCopySources(src)).toEqual(["foo", "bar", "baz", "qux"]);
  });

  test("joins line continuations", () => {
    const src = "COPY \\\n  one \\\n  two /dest/";
    expect(extractCopySources(src)).toEqual(["one", "two"]);
  });
});

describe("recordedDesktopSha", () => {
  test("finds a dockerfile-sha marker", () => {
    const text = `"desktop": { "image": "repo@sha256:aa" /* dockerfile-sha: ${"a".repeat(64)} */ }`;
    expect(recordedDesktopSha(text)).toBe("a".repeat(64));
  });

  test("null when the marker is absent", () => {
    expect(recordedDesktopSha(`"desktop": { "image": "repo@sha256:aa" }`)).toBe(null);
  });

  test("null when the marker value is not 64 hex", () => {
    expect(recordedDesktopSha(`/* dockerfile-sha: not-a-sha */`)).toBe(null);
  });
});

describe("decideDesktopChange", () => {
  test("a missing recorded sha is changed (fail closed)", () => {
    expect(decideDesktopChange(null, "a".repeat(64))).toBe("changed");
  });

  test("recorded matches current -> no-change", () => {
    expect(decideDesktopChange("a".repeat(64), "a".repeat(64))).toBe("no-change");
  });

  test("recorded differs from current -> changed", () => {
    expect(decideDesktopChange("a".repeat(64), "b".repeat(64))).toBe("changed");
  });
});

describe("repin", () => {
  test("swaps the digest, keeps the repo path", () => {
    expect(repin("registry.example.com/acct/repo@sha256:" + "a".repeat(64), "sha256:" + "b".repeat(64)))
      .toBe("registry.example.com/acct/repo@sha256:" + "b".repeat(64));
  });

  test("a ref with no digest returns null", () => {
    expect(repin("registry.example.com/acct/repo", "sha256:" + "b".repeat(64))).toBe(null);
  });
});

// Issue #1490: a downstream repo's desktop gate leg runs an env check plus
// pytest and a Python OCR leak-eval over a tools/ folder, and its env check
// fails unless Pillow==10.4.0, numpy==1.26.4 and pytest==7.4.4 are EXACTLY
// those versions. Trixie's Debian packages give 9.4/1.24/7.2, and numpy
// 1.26.4 has no cp313 wheel for trixie's python3.13, so the image pins a
// CPython 3.12 (python-build-standalone) whose venv on PATH carries the
// three pins pip-installed --require-hashes.
//
// The Dockerfile proves every version inside the repro-sealed layer, so a
// wrong pin fails the image build, not the downstream leg. Static only: a
// real build needs a docker daemon, which the gate lacks;
// scripts/image-repro-check.sh gate-desktop is the live proof. Lives in THIS
// file, not a new test/bun file: a new lane file repacks the bun shards and
// trips the known #1496 latent bug in local-spawn-cli.test.ts (#1490 gate
// evidence, operator gate-log read).
const DESKTOP_DOCKERFILE = join(import.meta.dir, "..", "..", "container", "Dockerfile.gate-desktop");

/** Dockerfile text with comment lines dropped, so a commented-out install never passes. */
const desktopDockerfileCode = readFileSync(DESKTOP_DOCKERFILE, "utf8")
  .split("\n")
  .filter((l) => !l.trimStart().startsWith("#"))
  .join("\n");

describe("Dockerfile.gate-desktop ships the OCR eval leg's tools (#1490)", () => {
  test("installs tesseract and English traineddata from the apt snapshot", () => {
    for (const pkg of ["tesseract-ocr", "tesseract-ocr-eng"]) {
      expect(desktopDockerfileCode).toMatch(new RegExp(`apt-get install -y --no-install-recommends[^&]*\\b${pkg}(?!\\w)`));
    }
  });

  test("installs CPython 3.12 from a sha256-verified python-build-standalone tarball", () => {
    // numpy 1.26.4 has no cp313 wheel, so the pins cannot ride trixie's own
    // python3.13: a pinned 3.12 interpreter is what the venv is built from.
    expect(desktopDockerfileCode).toMatch(
      /python-build-standalone\/releases\/download\/[^ ]+\/cpython-3\.12\.\d+(?:\+|%2B)[^ ]*x86_64-unknown-linux-gnu-install_only\.tar\.gz/,
    );
    expect(desktopDockerfileCode).toMatch(/[0-9a-f]{64}\s+\/tmp\/cpython\.tar\.gz/);
    expect(desktopDockerfileCode).toMatch(/\/opt\/py312\/bin\/python3\.12 -m venv \/opt\/ocr-eval/);
  });

  test("pins exactly Pillow 10.4.0, numpy 1.26.4, pytest 7.4.4, each hash-locked", () => {
    for (const pin of [
      "Pillow==10\\.4\\.0",
      "numpy==1\\.26\\.4",
      "pytest==7\\.4\\.4",
    ]) {
      expect(desktopDockerfileCode).toMatch(new RegExp(`${pin} --hash=sha256:[0-9a-f]{64}`));
    }
    // pytest 7.4.4's own dependency floor: iniconfig, packaging and pluggy ride
    // the same hashed install, or --require-hashes refuses them.
    for (const dep of ["iniconfig", "packaging", "pluggy"]) {
      expect(desktopDockerfileCode).toMatch(new RegExp(`${dep}==[\\d.]+ --hash=sha256:[0-9a-f]{64}`));
    }
    expect(desktopDockerfileCode).toMatch(/pip install --no-cache-dir --no-compile --require-hashes/);
  });

  test("exposes a python3 and pytest that resolve INSIDE the venv, not the system python", () => {
    // Issue #1499: a plain `ln -sf <venv>/bin/python /usr/local/bin/python3`
    // does NOT keep sys.prefix in the venv. CPython resolves argv[0] through
    // the symlink to the real interpreter and looks for pyvenv.cfg next to
    // THAT, so `python3 -c 'import sys; print(sys.prefix)'` prints the system
    // prefix (/usr or /usr/local) and `import PIL` misses the venv's site-
    // packages: ModuleNotFoundError, the build failed here.
    //
    // Static text cannot prove this, so the test runs it: build a real venv in
    // a temp dir, run the Dockerfile's OWN exposure commands against it with
    // the two container paths substituted, then execute the exposed names.
    // The venv is hand-built (symlink + pyvenv.cfg) rather than `python3 -m
    // venv`, which needs python3-venv: the gate image ships python3 but not
    // that package.
    const tmp = mkdtempSync(join(tmpdir(), "gate-desktop-ocr-"));
    try {
      const venv = join(tmp, "ocr-eval");
      const binDir = join(tmp, "usr-local-bin"); // stands in for /usr/local/bin
      mkdirSync(join(venv, "bin"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const realPython = realpathSync(execFileSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim());
      symlinkSync(realPython, join(venv, "bin", "python"));
      writeFileSync(
        join(venv, "pyvenv.cfg"),
        `home = ${dirname(realPython)}\ninclude-system-site-packages = false\n`,
      );
      // pip installs pytest as a script whose shebang points into the venv; a
      // stub that reports its own sys.prefix is enough to prove exposure.
      writeFileSync(join(venv, "bin", "pytest"), `#!${join(venv, "bin", "python")}\nimport sys\nprint(sys.prefix)\n`);
      chmodSync(join(venv, "bin", "pytest"), 0o755);

      // Every Dockerfile command that puts a name in /usr/local/bin, in order,
      // with the container paths swapped for the temp dirs. Continuation
      // backslashes are flattened first so each fragment is one shell command.
      const exposure = desktopDockerfileCode
        .replace(/\\\s*\n/g, " ")
        .split(/\s*&&\s*/)
        .filter((c) => c.includes("/usr/local/bin/python3") || c.includes("/usr/local/bin/pytest"))
        .map((c) => c.replaceAll("/opt/ocr-eval", venv).replaceAll("/usr/local/bin", binDir));
      expect(exposure.length).toBeGreaterThan(0);
      for (const cmd of exposure) execFileSync("/bin/sh", ["-c", cmd]);

      const prefix = (name: string) =>
        execFileSync(join(binDir, name), ["-c", "import sys; print(sys.prefix)"], { encoding: "utf8" }).trim();
      expect(prefix("python3")).toBe(venv);
      // pytest's exposed name must land in the same venv.
      const pytestPrefix = execFileSync(join(binDir, "pytest"), [], { encoding: "utf8" }).trim();
      expect(pytestPrefix).toBe(venv);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("leaves no bytecode or pip cache churn", () => {
    // `venv` itself compiles ensurepip's pip into __pycache__, and its .pyc
    // files embed the source mtime: two builds then differ, so repro-seal
    // alone cannot save the image id. The step drops every __pycache__.
    expect(desktopDockerfileCode).toMatch(/^ENV PYTHONDONTWRITEBYTECODE=1$/m);
    expect(desktopDockerfileCode).toMatch(/--no-cache-dir/);
    expect(desktopDockerfileCode).toMatch(/--no-compile/);
    expect(desktopDockerfileCode).toMatch(/find \/opt\/ocr-eval -name __pycache__ -type d -prune -exec rm -rf \{\} \+/);
  });

  test("proves tesseract, the interpreter and all three exact versions at build time", () => {
    expect(desktopDockerfileCode).toMatch(/tesseract --version/);
    expect(desktopDockerfileCode).toMatch(/tesseract --list-langs \| grep -qx eng/);
    expect(desktopDockerfileCode).toMatch(/python3 --version/);
    expect(desktopDockerfileCode).toMatch(
      /python3 -c 'import PIL, numpy, pytest; assert \(PIL\.__version__, numpy\.__version__, pytest\.__version__\) == \("10\.4\.0", "1\.26\.4", "7\.4\.4"\)/,
    );
  });
});