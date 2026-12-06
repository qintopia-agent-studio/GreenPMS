"""Root-local, recoverable installation of the PMS reconciliation socket mount."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile

from ai_config import atomic_bytes
from common import require, sha256_file
from server import atomic_json, command, root_owned, runtime_image_id

DIRECTORY = "/run/greenpms-reconciliation"
SOCKET = DIRECTORY + "/pms.sock"
KIND = "reconciliation-mount"
ENTRY = (f"      - type: bind\n        source: {DIRECTORY}\n        target: {DIRECTORY}\n"
         "        read_only: true\n        bind: {create_host_path: false}\n").encode()


def candidate(contents):
    matches = list(re.finditer(rb"^  app:\n", contents, re.M))
    require(len(matches) == 1, "unsupported app service declaration")
    start = matches[0].end()
    end = re.search(rb"^[^ #\n]|^  [^ #\n]", contents[start:], re.M)
    section = contents[start:start + end.start()] if end else contents[start:]
    fields = re.findall(rb"^    volumes:.*$", section, re.M)
    require(not fields or fields == [b"    volumes:"], "unsupported app volumes declaration")
    if fields:
        pos = start + section.index(b"    volumes:\n") + len(b"    volumes:\n")
        return contents[:pos] + ENTRY + contents[pos:]
    return contents[:start] + b"    volumes:\n" + ENTRY + contents[start:]


def compose(deployer, release, file, args):
    image = release["manifest"]["imageTag"]
    return command(["docker", "compose", "--project-name", "green-pms",
                    "--project-directory", str(Path(deployer.config["composeFile"]).parent),
                    "--file", str(file), "--env-file", deployer.config["envFile"], *args],
                   env={"PATH": os.environ["PATH"], "GREENPMS_IMAGE": image})


def model(deployer, release, path):
    return json.loads(compose(deployer, release, path, ["config", "--format", "json"]))


def remove_mount(model):
    volumes = model["services"]["app"].get("volumes", [])
    found = [v for v in volumes if v["target"] == DIRECTORY]
    if found:
        v = found[0]
        require(len(found) == 1 and v["type"] == "bind" and v.get("source") == DIRECTORY
                and v.get("read_only") is True, "conflicting reconciliation mount")
        volumes.remove(v)
        if not volumes:
            del model["services"]["app"]["volumes"]
    return bool(found)


def switch_app(deployer, release):
    tag = release["manifest"]["imageTag"]
    require(deployer.docker.inspect_image(tag)["Id"] == runtime_image_id(release), "current release image drift")
    compose(deployer, release, deployer.config["composeFile"],
            ["up", "--detach", "--no-deps", "--no-build", "--pull", "never", "--force-recreate", "app"])
    deployer.health(release)


def check_host_socket():
    root_owned(Path(DIRECTORY))
    socket = Path(SOCKET).lstat()
    require(stat.S_ISSOCK(socket.st_mode) and socket.st_uid == 0 and socket.st_gid == 0
            and not socket.st_mode & 0o007, "reconciliation socket unavailable")


def check_socket():
    mounts = json.loads(command(["docker", "inspect", "--format", "{{json .Mounts}}", "qintopia-pms-app"]))
    actual = [m for m in mounts if m["Destination"] == DIRECTORY]
    require(len(actual) == 1 and actual[0]["Type"] == "bind" and actual[0]["Source"] == DIRECTORY
            and actual[0]["RW"] is False, "app socket directory is not mounted read-only")
    command(["docker", "exec", "qintopia-pms-app", "node", "-e",
             """const http=require('node:http');
const r=http.get({socketPath:'/run/greenpms-reconciliation/pms.sock',path:'/ready'},s=>{
  let b=''; s.on('data',d=>b+=d); s.on('end',()=>{
    try {process.exitCode=s.statusCode===200 && JSON.parse(b).ready===true ? 0:1} catch {process.exitCode=1}
  });
});r.on('error',()=>process.exit(1));r.setTimeout(5000,()=>r.destroy());"""], timeout=10)


def config_hash(data, env_hash):
    return hashlib.sha256((hashlib.sha256(data).hexdigest() + env_hash).encode()).hexdigest()


def recover(deployer, tx):
    require(tx["kind"] == KIND and re.fullmatch(r"reconciliation-mount-[\w-]+", tx["backup"]),
            "invalid reconciliation mount journal")
    backup = deployer.directory / tx["backup"]
    root_owned(backup, secret=True)
    root_owned(backup / "compose.before", secret=True)
    before = tx["before"]
    old = (backup / "compose.before").read_bytes()
    new = candidate(old)
    env_hash = sha256_file(deployer.config["envFile"])
    require(config_hash(old, env_hash) == before["configurationSha256"], "configuration backup or environment drift")
    after = {**before, "configurationSha256": config_hash(new, env_hash)}
    state = json.loads(deployer.state_file.read_bytes())
    path = Path(deployer.config["composeFile"])
    require(state in (before, after) and path.read_bytes() in (old, new), "unexpected configuration during recovery")
    committed = state == after
    atomic_bytes(path, new if committed else old)
    require(deployer.state() == state, "restored configuration checksum mismatch")
    switch_app(deployer, state["current"])
    if committed:
        check_socket()
    deployer.audit("reconciliation-mount-recovered", committed=committed, backup=backup.name)
    deployer.journal.unlink()


def configure(deployer):
    require(not any(p.exists() for p in (deployer.journal, deployer.directory / "database-preparing.json",
                                         deployer.directory / "database-prepared.json")), "release work in progress")
    before = deployer.state()
    release = before["current"]
    deployer.observe(before)
    deployer.health(release)
    check_host_socket()
    path = Path(deployer.config["composeFile"])
    original = model(deployer, release, path)
    if remove_mount(original):
        check_socket()
        return {"changed": False, "ready": True}
    old = path.read_bytes()
    new = candidate(old)
    backup = Path(tempfile.mkdtemp(prefix=KIND + "-", dir=deployer.directory))
    atomic_bytes(backup / "compose.before", old)
    atomic_bytes(backup / "compose.after", new)
    revised = model(deployer, release, backup / "compose.after")
    require(remove_mount(revised) and revised == original, "candidate changes more than the app socket mount")
    env_hash = sha256_file(deployer.config["envFile"])
    require(config_hash(old, env_hash) == before["configurationSha256"] and deployer.state() == before,
            "configuration changed during validation")
    after = {**before, "configurationSha256": config_hash(new, env_hash)}
    tx = {"kind": KIND, "before": before, "backup": backup.name}
    atomic_json(deployer.journal, tx)
    try:
        deployer.audit("reconciliation-mount-started", backup=backup.name)
        atomic_bytes(path, new)
        require(deployer.config_hash() == after["configurationSha256"], "candidate checksum mismatch")
        switch_app(deployer, release)
        check_socket()
        require(deployer.config_hash() == after["configurationSha256"], "configuration changed during health check")
        atomic_json(deployer.state_file, after)
        deployer.audit("reconciliation-mount-healthy", backup=backup.name)
        deployer.journal.unlink()
    except BaseException:
        recover(deployer, tx)
        raise
    return {"changed": True, "ready": True}
