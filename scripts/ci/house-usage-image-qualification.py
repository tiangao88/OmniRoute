"""Rehearse the additive usage migration on a disposable GitHub runner only."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


if (os.environ.get("GITHUB_ACTIONS") != "true"
        or os.environ.get("RUNNER_OS") != "Linux"
        or os.environ.get("QUALIFICATION_RUNNER_ENVIRONMENT") != "github-hosted"
        or not re.fullmatch(r"[0-9]+", os.environ.get("GITHUB_RUN_ID", ""))):
    raise SystemExit("Qualification requires a GitHub-hosted Linux runner. No image was used.")

run_id = os.environ["GITHUB_RUN_ID"]
image = os.environ["CI_IMAGE"]
baseline = os.environ["BASE_IMAGE"]
baseline_source = os.environ["BASE_COMMIT"]
source = os.environ["CANDIDATE_COMMIT"]
published = os.environ["PUBLISHED_IMAGE"]
assert image == "house-usage-qualification:" + run_id
assert re.fullmatch(r"ghcr\.io/tiangao88/omniroute@sha256:[a-f0-9]{64}", baseline)
assert re.fullmatch(r"[a-f0-9]{40}", source)
assert re.fullmatch(r"[a-f0-9]{40}", baseline_source)
assert re.fullmatch(r"ghcr\.io/tiangao88/omniroute@sha256:[a-f0-9]{64}", published)

owned = []
fixture_source = Path(__file__).with_name("house-usage-image-fixture.cjs").read_text()
report_file = Path("house-usage-image-report.json")
report = {
    "source": source, "baselineSource": baseline_source, "baseline": baseline,
    "candidateRegistryImage": published,
    "network": "none", "imagePublished": False, "deployment": False,
    "paidModelCalls": 0, "checks": [],
}
keys = [f"00000000-0000-4000-8000-{index:012x}" for index in range(1, 6)]
reporting_env = [
    "-e", "OPENWEBUI_USAGE_SIGNING_SECRET=synthetic-usage-assertion-qualification-only-0001",
    "-e", "OPENWEBUI_USAGE_API_KEY_IDS=" + ",".join(keys),
    "-e", "OPENWEBUI_USAGE_REPORTING_TOKEN_ID=tok_00000000-0000-4000-8000-00000000000f",
]


def docker(*args, stdin=None, permit_failure=False, timeout=160):
    result = subprocess.run(
        ["docker", *args], input=stdin, text=True, capture_output=True, timeout=timeout
    )
    if result.returncode and not permit_failure:
        # None of the synthetic database or authentication data belongs in CI logs.
        raise RuntimeError(f"Docker {args[0]} failed with status {result.returncode}")
    return result


def record(name, details):
    report["checks"].append({"name": name, "result": "pass", "details": details})
    report_file.write_text(json.dumps(report, indent=2))
    print(json.dumps(report["checks"][-1]), flush=True)


def image_id(ref, revision):
    metadata = json.loads(docker("image", "inspect", ref).stdout)[0]
    config = metadata["Config"]
    assert metadata["Architecture"] == "amd64" and metadata["Os"] == "linux"
    assert config["Labels"]["org.opencontainers.image.revision"] == revision
    assert config["User"] == "node" and not config.get("Volumes")
    assert config["Entrypoint"] == ["/app/check-permissions.sh"]
    assert config["Cmd"] == ["node", "dev/run-standalone.mjs"]
    return metadata["Id"]


def wait_ready(name):
    health = ("const r=await fetch('http://127.0.0.1:20128/healthz',"
              "{signal:AbortSignal.timeout(3500)});if(r.status!==200||"
              "(await r.text()).trim()!=='ok')process.exit(1);")
    for _ in range(60):
        response = docker("exec", name, "node", "-e", health, permit_failure=True, timeout=10)
        if response.returncode == 0:
            return
        state = json.loads(docker("inspect", name).stdout)[0]["State"]
        if not state["Running"]:
            raise RuntimeError(f"{name} exited before readiness")
        time.sleep(2)
    raise RuntimeError(f"{name} did not become ready")


def boot(stage, ref, *, snapshot=None, meta=None, reporting=False):
    name = f"house-usage-{run_id}-{stage}"
    args = [
        "create", "--name", name, "--network", "none", "--memory", "1536m", "--cpus", "2",
        "--pids-limit", "512", "--tmpfs", "/app/data:rw,nosuid,nodev,size=192m,uid=1000,gid=1000",
        "-e", "NEXT_TELEMETRY_DISABLED=1", "-e", "OMNIROUTE_SKIP_SYSTEM_TRUST=1",
        "-e", "OMNIROUTE_DISABLE_BACKGROUND_SERVICES=true",
        "-e", "STORAGE_ENCRYPTION_KEY=synthetic-house-usage-storage-qualification-only",
        "-e", "JWT_SECRET=synthetic-house-usage-session-qualification-only-0001",
        "-e", "API_KEY_SECRET=synthetic-house-usage-keys-qualification-only-0001",
    ]
    if reporting:
        args.extend(reporting_env)
    if snapshot:
        args.extend([
            "--entrypoint", "/bin/sh", ref, "-c",
            "cp /tmp/house-usage.sqlite /app/data/storage.sqlite; "
            "exec /app/check-permissions.sh node dev/run-standalone.mjs",
        ])
    else:
        args.append(ref)
    docker(*args)
    owned.append(name)
    if snapshot:
        snapshot.chmod(0o644)
        docker("cp", str(snapshot), name + ":/tmp/house-usage.sqlite")
    if meta:
        meta.chmod(0o644)
        docker("cp", str(meta), name + ":/tmp/house-usage-meta.json")
    docker("start", name)
    wait_ready(name)
    state = json.loads(docker("inspect", name).stdout)[0]
    assert state["HostConfig"]["NetworkMode"] == "none"
    assert not any(mount["Type"] == "volume" for mount in state["Mounts"])
    return name


def execute_fixture(container, mode):
    result = docker("exec", "-i", "-e", f"FIXTURE_MODE={mode}", container, "node",
                    stdin=fixture_source, permit_failure=True, timeout=50)
    if result.returncode:
        raise RuntimeError(f"Synthetic fixture {mode} failed")
    return json.loads(result.stdout.strip().splitlines()[-1])


try:
    report["candidateImageId"] = image_id(image, source)
    docker("pull", baseline, timeout=600)
    report["baselineImageId"] = image_id(baseline, baseline_source)
    record("reviewed image provenance", {"linuxAmd64": True})

    with tempfile.TemporaryDirectory(prefix="house-usage-qualification-") as directory:
        folder = Path(directory)
        snapshot, meta = folder / "pre-upgrade.sqlite", folder / "metadata.json"
        old = boot("old", baseline)
        record("baseline with synthetic shared keys and historical costs", execute_fixture(old, "seed"))
        docker("cp", old + ":/tmp/house-usage-export.sqlite", str(snapshot))
        docker("cp", old + ":/tmp/house-usage-meta.json", str(meta))
        docker("stop", old)

        fresh = boot("fresh", image)
        record("new image boots with reporting disabled", execute_fixture(fresh, "off"))
        docker("stop", fresh)

        upgraded = boot("upgrade", image, snapshot=snapshot, meta=meta, reporting=True)
        record("migration preserves shared keys and existing costs", execute_fixture(upgraded, "upgrade"))
        record("compiled report reconciles synthetic usage", execute_fixture(upgraded, "report-export"))
        migrated = folder / "migrated.sqlite"
        docker("cp", upgraded + ":/tmp/house-usage-export.sqlite", str(migrated))
        docker("stop", upgraded)

        # tmpfs is intentionally discarded on stop. Boot a fresh process with
        # a WAL-safe export of the migrated database to test migration replay.
        reopened = boot("reopen", image, snapshot=migrated, meta=meta, reporting=True)
        record("reopening migrated state keeps one migration and reconciles again",
               execute_fixture(reopened, "report"))
        docker("stop", reopened)

        restored = boot("restore", baseline, snapshot=snapshot, meta=meta)
        record("previous image recovers from the synthetic pre-upgrade snapshot",
               execute_fixture(restored, "restore"))
    report["result"] = "pass"
except Exception as error:
    report["result"] = "fail"
    report["error"] = str(error)
    raise
finally:
    report_file.write_text(json.dumps(report, indent=2))
    for container in reversed(owned):
        docker("rm", "--force", container, permit_failure=True, timeout=30)
